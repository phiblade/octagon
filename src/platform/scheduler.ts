import type { AgentRuntime, NotificationStore } from './types';

type DispatchKind = 'start' | 'steer';

export interface DispatchReview {
  id: number;
  agent: string;
  kind: DispatchKind;
  receiptIds: number[];
  startedAt: string;
}

interface DispatchRow {
  id: number;
  agent: string;
  kind: DispatchKind;
  receipt_ids: string;
  started_at: string;
}

interface Flight {
  id: number;
  receiptIds: number[];
  steerUnavailable?: boolean;
  controller: AbortController;
  work: Promise<void>;
}

export class SteerUnavailableError extends Error {}

const inboxPrompt =
  'You have new messages in Octagon. Check your inbox and respond as appropriate.';

export class Scheduler {
  private readonly starts = new Map<string, Flight>();
  private readonly steers = new Map<string, Flight>();
  private closing?: Promise<void>;

  constructor(
    private readonly store: NotificationStore,
    private readonly runtimes: Record<string, AgentRuntime>,
    private readonly log?: (event: string, agent: string) => void,
  ) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS platform_dispatches (
        id INTEGER PRIMARY KEY,
        agent TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('start', 'steer')),
        receipt_ids TEXT NOT NULL,
        started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        state TEXT NOT NULL CHECK (state IN ('in_flight', 'completed', 'review', 'resolved', 'requeued', 'skipped'))
      ) STRICT;
      CREATE INDEX IF NOT EXISTS platform_dispatches_active
        ON platform_dispatches (agent, state) WHERE state IN ('in_flight', 'review');
      UPDATE platform_dispatches SET state = 'review' WHERE state = 'in_flight';
    `);
  }

  tick(): void {
    if (this.closing) return;
    for (const [agent, runtime] of Object.entries(this.runtimes)) {
      try {
        this.tickAgent(agent, runtime);
      } catch {
        this.log?.('dispatch_storage_error', agent);
      }
    }
  }

  review(): DispatchReview[] {
    const rows = this.store.db
      .prepare(
        `
      SELECT id, agent, kind, receipt_ids, started_at FROM platform_dispatches
      WHERE state = 'review' ORDER BY id
    `,
      )
      .all() as unknown as DispatchRow[];
    return rows.map(({ id, agent, kind, receipt_ids, started_at }) => ({
      id,
      agent,
      kind,
      receiptIds: JSON.parse(receipt_ids) as number[],
      startedAt: started_at,
    }));
  }

  resolve(id: number, retry = false): boolean {
    const row = this.store.db
      .prepare(
        `
      SELECT agent, receipt_ids FROM platform_dispatches WHERE id = ? AND state = 'review'
    `,
      )
      .get(id) as Pick<DispatchRow, 'agent' | 'receipt_ids'> | undefined;
    if (!row || this.starts.has(row.agent) || this.steers.has(row.agent))
      return false;
    if (retry) {
      this.setState(id, 'requeued');
    } else {
      this.consume(
        id,
        row.agent,
        JSON.parse(row.receipt_ids) as number[],
        'resolved',
      );
    }
    this.log?.(retry ? 'dispatch_requeued' : 'dispatch_resolved', row.agent);
    this.tick();
    return true;
  }

  close(): Promise<void> {
    this.closing ??= Promise.resolve().then(async () => {
      const flights = [...this.starts.values(), ...this.steers.values()];
      for (const flight of flights) flight.controller.abort();
      const results = await Promise.allSettled([
        ...flights.map(({ work }) => work),
        ...Object.values(this.runtimes).map(async (runtime) =>
          runtime.close?.(),
        ),
      ]);
      if (results.some((result) => result.status === 'rejected')) {
        throw new Error('An Octagon runtime failed to close');
      }
    });
    return this.closing;
  }

  private tickAgent(agent: string, runtime: AgentRuntime): void {
    const activeStart = this.starts.get(agent);
    if (
      this.steers.has(agent) ||
      (activeStart && (!runtime.steer || activeStart.steerUnavailable))
    )
      return;

    const unresolved = this.store.db
      .prepare(
        `
      SELECT 1 FROM platform_dispatches WHERE agent = ? AND state IN ('in_flight', 'review')
        AND id != ? LIMIT 1
    `,
      )
      .get(agent, activeStart?.id ?? 0);
    if (unresolved) return;

    const kind = activeStart ? 'steer' : 'start';
    const deliver = runtime[kind];
    const pending = this.store.pending(agent);
    if (!deliver || (!activeStart && !pending.some(({ wake }) => wake))) return;
    const covered = new Set(activeStart?.receiptIds);
    const ids = pending
      .filter(({ id, steer }) => !activeStart || (steer && !covered.has(id)))
      .map(({ id }) => id);
    if (ids.length === 0) return;

    const result = this.store.db
      .prepare(
        `
      INSERT INTO platform_dispatches (agent, kind, receipt_ids, state) VALUES (?, ?, ?, 'in_flight')
    `,
      )
      .run(agent, kind, JSON.stringify(ids));
    const id = Number(result.lastInsertRowid);
    const flights = activeStart ? this.steers : this.starts;
    const controller = new AbortController();
    const work = Promise.resolve().then(async () => {
      try {
        const selected = new Set(ids);
        const stillEligible = () =>
          this.store
            .pending(agent)
            .some(
              ({ id, wake, steer }) =>
                selected.has(id) && (activeStart ? steer : wake),
            );
        if (
          this.closing ||
          (activeStart && this.starts.get(agent) !== activeStart) ||
          !stillEligible()
        ) {
          this.setState(id, 'skipped');
          return;
        }
        await deliver.call(runtime, inboxPrompt, controller.signal);
        controller.signal.throwIfAborted();
        this.consume(id, agent, ids, 'completed');
        this.log?.('dispatch_completed', agent);
      } catch (error) {
        try {
          if (activeStart && error instanceof SteerUnavailableError) {
            activeStart.steerUnavailable = true;
            this.setState(id, 'skipped');
          } else {
            this.setState(id, 'review');
            this.log?.('dispatch_review', agent);
          }
        } catch {
          this.log?.('dispatch_storage_error', agent);
        }
      } finally {
        flights.delete(agent);
        this.tick();
      }
    });
    flights.set(agent, { id, receiptIds: ids, controller, work });
    this.log?.(
      kind === 'start' ? 'dispatch_started' : 'dispatch_steering',
      agent,
    );
  }

  private consume(
    id: number,
    agent: string,
    ids: number[],
    state: 'completed' | 'resolved',
  ): void {
    const { db } = this.store;
    db.exec('SAVEPOINT platform_dispatch');
    try {
      this.store.notified(agent, ids);
      this.setState(id, state);
      db.exec('RELEASE platform_dispatch');
    } catch (error) {
      db.exec('ROLLBACK TO platform_dispatch; RELEASE platform_dispatch');
      throw error;
    }
  }

  private setState(
    id: number,
    state: 'completed' | 'review' | 'resolved' | 'requeued' | 'skipped',
  ): void {
    this.store.db
      .prepare('UPDATE platform_dispatches SET state = ? WHERE id = ?')
      .run(state, id);
  }
}
