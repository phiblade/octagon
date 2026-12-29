import { own } from './permissions';
import type { AgentRuntime, NotificationStore, TurnRef } from './types';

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
  checking?: boolean;
  stopping?: boolean;
  controller: AbortController;
  work: Promise<void>;
}

export class SteerUnavailableError extends Error {}

const inboxPrompt = 'Check your inbox on Octagon.';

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
      CREATE TABLE IF NOT EXISTS platform_pauses (
        agent TEXT PRIMARY KEY
      ) STRICT, WITHOUT ROWID;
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
      CREATE TABLE IF NOT EXISTS platform_tracked_turns (
        dispatch INTEGER PRIMARY KEY REFERENCES platform_dispatches(id) ON DELETE CASCADE,
        thread TEXT NOT NULL,
        turn TEXT NOT NULL
      ) STRICT;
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

  private paused(agent: string): boolean {
    return !!this.store.db
      .prepare('SELECT 1 FROM platform_pauses WHERE agent=?')
      .get(agent);
  }

  pause(agent: string, paused: boolean) {
    this.store.db
      .prepare(
        paused
          ? 'INSERT OR IGNORE INTO platform_pauses VALUES (?)'
          : 'DELETE FROM platform_pauses WHERE agent=?',
      )
      .run(agent);
  }

  inspect(agent: string) {
    const runtime = own(this.runtimes, agent);
    const flight = this.starts.get(agent);
    const last = this.store.db
      .prepare(
        "SELECT state FROM platform_dispatches WHERE agent=? AND state <> 'skipped' ORDER BY id DESC LIMIT 1",
      )
      .get(agent);
    return {
      managed: !!runtime,
      queued: !!runtime?.queued,
      active:
        !!flight && !runtime?.queued && !flight.stopping && !flight.checking,
      checking: !!flight?.checking,
      busy: !!flight || this.steers.has(agent),
      steer: !!runtime?.steer && !flight?.steerUnavailable,
      steerRequiresWake: !!runtime?.steerRequiresWake,
      interruptible: !!runtime?.interruptible,
      paused: this.paused(agent),
      blocked: !!this.store.db
        .prepare(
          "SELECT 1 FROM platform_dispatches WHERE agent=? AND state='review' LIMIT 1",
        )
        .get(agent),
      last: last?.state,
    };
  }

  /** Run only after committing the command and its cursor. Never interrupt a later turn. */
  interruption(agent: string) {
    const active = this.starts.get(agent);
    if (
      !active ||
      active.stopping ||
      active.checking ||
      !this.runtimes[agent]?.interruptible
    )
      return;
    return () => {
      if (this.starts.get(agent) !== active) return;
      for (const flight of [active, this.steers.get(agent)]) {
        if (!flight) continue;
        flight.stopping = true;
        flight.controller.abort();
      }
    };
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
      ((!activeStart || runtime.steerRequiresWake) && this.paused(agent)) ||
      activeStart?.stopping ||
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
    if (unresolved) {
      if (!activeStart && runtime.recover)
        this.checkTurn(agent, runtime.recover.bind(runtime));
      return;
    }

    const kind = activeStart ? 'steer' : 'start';
    const deliver = runtime[kind];
    const pending = this.store.pending(agent);
    if (!deliver || (!activeStart && !pending.some(({ wake }) => wake))) return;
    const covered = new Set(activeStart?.receiptIds);
    const canSteer = (wake: boolean, steer: boolean) =>
      steer && (!runtime.steerRequiresWake || wake);
    const ids = pending
      .filter(
        ({ id, wake, steer }) =>
          !activeStart || (canSteer(wake, steer) && !covered.has(id)),
      )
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
                selected.has(id) &&
                (activeStart ? canSteer(wake, steer) : wake),
            );
        if (
          this.closing ||
          (runtime.steerRequiresWake && this.paused(agent)) ||
          (activeStart && this.starts.get(agent) !== activeStart) ||
          !stillEligible()
        ) {
          this.setState(id, 'skipped');
          return;
        }
        if (kind === 'start' && runtime.recover)
          await runtime.start(inboxPrompt, controller.signal, (ref) =>
            this.track(id, ref),
          );
        else await deliver.call(runtime, inboxPrompt, controller.signal);
        controller.signal.throwIfAborted();
        this.consume(id, agent, ids, 'completed');
        this.log?.(
          runtime.queued ? 'dispatch_queued' : 'dispatch_completed',
          agent,
        );
      } catch (error) {
        try {
          if (flights.get(agent)?.stopping) {
            this.consume(id, agent, ids, 'resolved');
            this.log?.('dispatch_stopped', agent);
          } else if (activeStart && error instanceof SteerUnavailableError) {
            activeStart.steerUnavailable = true;
            this.setState(id, 'skipped');
          } else {
            this.setState(id, 'review');
            const tracked =
              runtime.recover &&
              this.store.db
                .prepare(
                  'SELECT 1 FROM platform_tracked_turns WHERE dispatch=?',
                )
                .get(id);
            this.log?.(
              tracked ? 'dispatch_tracking_lost' : 'dispatch_review',
              agent,
            );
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

  private track(id: number, ref?: TurnRef) {
    if (ref)
      this.store.db
        .prepare(
          'INSERT OR REPLACE INTO platform_tracked_turns(dispatch, thread, turn) VALUES (?, ?, ?)',
        )
        .run(id, ref.thread, ref.turn);
    else
      this.store.db
        .prepare('DELETE FROM platform_tracked_turns WHERE dispatch=?')
        .run(id);
  }

  /** Check only a confirmed start. A lost steer receipt has its own review and
   * cannot be inferred from the original turn's eventual success. */
  private checkTurn(
    agent: string,
    recover: NonNullable<AgentRuntime['recover']>,
  ) {
    const row = this.store.db
      .prepare(
        `
      SELECT d.id, d.receipt_ids, t.thread, t.turn
      FROM platform_dispatches d JOIN platform_tracked_turns t ON t.dispatch = d.id
      WHERE d.agent=? AND d.kind='start' AND d.state='review'
        AND NOT EXISTS (
          SELECT 1 FROM platform_dispatches other WHERE other.agent=d.agent
          AND other.id<>d.id AND other.state IN ('in_flight', 'review')
        )
    `,
      )
      .get(agent) as
      (TurnRef & Pick<DispatchRow, 'id' | 'receipt_ids'>) | undefined;
    if (!row) return;
    const { id, thread, turn } = row;
    const receiptIds = JSON.parse(row.receipt_ids) as number[];
    const controller = new AbortController();
    this.setState(id, 'in_flight');
    const work = Promise.resolve().then(async () => {
      try {
        controller.signal.throwIfAborted();
        await recover({ thread, turn }, controller.signal);
        controller.signal.throwIfAborted();
        this.consume(id, agent, receiptIds, 'completed');
        this.log?.('dispatch_recovered', agent);
      } catch {
        // Shutdown preserves the reference for startup. A rejected check must
        // not immediately re-enter this path on the next scheduler tick.
        try {
          if (!controller.signal.aborted) this.track(id);
          this.setState(id, 'review');
          if (!controller.signal.aborted) this.log?.('dispatch_review', agent);
        } catch {
          this.log?.('dispatch_storage_error', agent);
        }
      } finally {
        this.starts.delete(agent);
        this.tick();
      }
    });
    this.starts.set(agent, {
      id,
      receiptIds,
      controller,
      work,
      checking: true,
      steerUnavailable: true,
    });
    this.log?.('dispatch_checking', agent);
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
    state:
      | 'completed'
      | 'review'
      | 'resolved'
      | 'requeued'
      | 'skipped'
      | 'in_flight',
  ): void {
    this.store.db
      .prepare('UPDATE platform_dispatches SET state = ? WHERE id = ?')
      .run(state, id);
    if (state !== 'in_flight' && state !== 'review') this.track(id);
  }
}
