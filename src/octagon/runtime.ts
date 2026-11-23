import {
  Clock,
  DiscordTransport,
  IncomingMessage,
  AgentReply,
  AgentTransport,
  KinTransport,
  PermanentFailure,
  RejectedRequest,
  RetryLater,
  Chunk,
} from '../native/types';
import { systemClock } from '../native/delivery';
import { Exchange, RoomStore } from './store';

export interface Transports {
  canGenerate?: () => boolean;
  reserve?: (account: string, history: boolean) => number | null;
  cooldown?: (account: string, at: number) => void;
  /** Provider-neutral live path. */
  agent?: AgentTransport;
  /** @deprecated Test/extension compatibility alias. */
  kin?: KinTransport;
  provider?: string;
  discord: DiscordTransport;
  /** Reconnect/permission checks wake the room when this Kin can operate again. */
  available?: () => boolean;
}

export type Log = (
  event: string,
  detail: Record<string, string | number>,
) => void;

/** Independent async loops in one Node process. The queue never locks another Kin. */
export class OctagonRoom {
  private workers: Worker[];
  private release: () => void;
  private stopped = false;

  constructor(
    readonly store: RoomStore,
    transports: Record<string, Transports>,
    private readonly clock: Clock = systemClock,
    log: Log = () => {},
    wakeOthers: () => void = () => {},
  ) {
    for (const id of Object.keys(store.config.agents))
      if (
        !(transports[id]?.agent ?? transports[id]?.kin) ||
        !transports[id]?.discord
      )
        throw new Error('Missing agent transports');
    this.release = store.claim();
    this.workers = Object.keys(store.config.agents).map(
      (id) =>
        new Worker(
          store,
          id,
          transports[id],
          clock,
          () => {
            this.wake();
            wakeOthers();
          },
          log,
        ),
    );
  }

  start(): void {
    this.wake();
  }

  wake(): void {
    if (!this.stopped) for (const worker of this.workers) worker.wake();
  }

  ingest(event: IncomingMessage): ReturnType<RoomStore['observe']> {
    if (this.stopped) throw new Error('Room is stopped');
    const result = this.store.observe(event);
    if (result !== 'ignored') this.wake();
    return result;
  }

  deleteMessage(id: string): void {
    this.store.deleteMessage(id);
    this.wake();
  }

  beginRecovery(): void {
    this.store.beginRecovery();
    this.wake();
  }

  completeRecovery(cursor: string | null): void {
    this.store.completeRecovery(cursor);
    this.wake();
  }

  async settled(): Promise<void> {
    do {
      await Promise.all(this.workers.map((w) => w.settled()));
    } while (this.workers.some((w) => w.busy));
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    await Promise.all(this.workers.map((w) => w.stop()));
    this.release();
  }
}

class Worker {
  private running?: Promise<void>;
  private cancel?: () => void;
  private dirty = false;
  private stopped = false;
  private fatal?: unknown;

  constructor(
    private store: RoomStore,
    private id: string,
    private api: Transports,
    private clock: Clock,
    private wakeRoom: () => void,
    private log: Log,
  ) {}

  get busy(): boolean {
    return !!this.running;
  }

  wake(): void {
    if (this.stopped || this.fatal) return;
    this.dirty = true;
    if (this.running) return;
    this.cancel?.();
    this.cancel = undefined;
    this.running = Promise.resolve()
      .then(async () => {
        do {
          this.dirty = false;
          await this.drain();
        } while (this.dirty && !this.stopped);
      })
      .catch((error) => {
        this.fatal = error;
        this.log('fatal', {
          kin: this.id,
          error:
            'Local state transition failed; inspect locally before resuming',
        });
      })
      .finally(() => {
        this.running = undefined;
        if (this.dirty && !this.stopped && !this.fatal) this.wake();
      });
  }

  async settled(): Promise<void> {
    while (this.running) await this.running;
    if (this.fatal) throw this.fatal;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.cancel?.();
    this.cancel = undefined;
    await this.running;
  }

  private wait(at: number | null): void {
    this.cancel?.();
    this.cancel = undefined;
    if (!this.stopped && at !== null)
      this.cancel = this.clock.schedule(
        Math.min(2147483647, Math.max(1, at - this.clock.now())),
        () => this.wake(),
      );
  }

  private async drain(): Promise<void> {
    while (!this.stopped) {
      if (this.api.available && !this.api.available()) return;
      const active = this.store.active(this.id);
      if (active?.state === 'confirmed') {
        const chunk = this.store.nextChunk(active.id);
        if (!chunk)
          throw new Error('Confirmed exchange has no pending publication');
        if (chunk.state === 'blocked') return;
        if (chunk.retry_at > this.clock.now()) {
          this.wait(chunk.retry_at);
          return;
        }
        if (!(await this.deliverChunk(chunk))) return;
        continue;
      }
      if (this.store.room().recovering) return;
      const due = this.store.nextDue(this.id);
      if (due === null) {
        this.store.prune();
        return;
      }
      if (due > this.clock.now()) {
        this.wait(due);
        return;
      }
      const uncertain =
        !!active &&
        (active.state === 'uncertain' || active.state === 'in_flight');
      if (this.api.canGenerate && !this.api.canGenerate()) return;
      const account = this.store.config.agents[this.id].account;
      const limited = this.api.reserve
        ? this.api.reserve(account, uncertain)
        : this.store.reserve(account, uncertain);
      if (limited !== null) {
        this.wait(limited);
        return;
      }
      // Do not freeze a stale transcript while waiting for the shared account.
      const op = active ?? this.store.prepare(this.id);
      if (!op) throw new Error('Due opportunity disappeared');
      if (!(await this.deliverAgent(op, uncertain))) return;
    }
  }

  private failure(
    kind: 'batches' | 'chunks',
    op: Exchange | Chunk,
    error: unknown,
    reconciling: boolean,
  ): void {
    // Never log raw transport errors: providers may include credentials or message bodies.
    const c = this.store.config.delivery;
    const throttled =
      error instanceof RetryLater ||
      (reconciling && error instanceof RejectedRequest);
    const count = reconciling ? op.checks + 1 : op.attempts;
    let delay = Math.min(
      c.retry_max_ms,
      c.retry_base_ms * 2 ** Math.min(30, Math.max(0, count - 1)),
    );
    if (error instanceof RejectedRequest && Number.isFinite(error.retryAfterMs))
      delay = Math.max(delay, error.retryAfterMs!);
    let state: 'prepared' | 'uncertain' | 'blocked' = 'uncertain';
    if (
      error instanceof PermanentFailure ||
      (reconciling && !throttled && count >= c.max_reconcile_checks)
    )
      state = 'blocked';
    else if (!reconciling && error instanceof RejectedRequest)
      state = 'prepared';
    const at = this.clock.now() + delay;
    if (
      kind === 'batches' &&
      error instanceof RejectedRequest &&
      !(error instanceof RetryLater) &&
      error.retryAfterMs !== undefined
    )
      (this.api.cooldown ?? this.store.cooldown.bind(this.store))(
        this.store.config.agents[this.id].account,
        at,
      );
    this.store.defer(
      kind,
      op.id,
      state,
      at,
      error instanceof PermanentFailure
        ? 'Permanent provider rejection'
        : state === 'prepared'
          ? 'Request rejected before acceptance'
          : 'Remote outcome unknown',
      reconciling && !throttled,
    );
    this.log(state, { kin: this.id, kind, id: op.id, retry_at: at });
    this.wait(state === 'blocked' ? null : at);
    this.wakeRoom();
  }

  private async deliverAgent(
    op: Exchange,
    uncertain: boolean,
  ): Promise<boolean> {
    if (!uncertain) this.store.begin('batches', op.id);
    op = this.store.exchange(op.id);
    this.log(uncertain ? 'agent_reconcile' : 'agent_send', {
      kin: this.id,
      provider: this.api.provider ?? 'test',
      batch: op.id,
      messages: op.members.length,
      characters: op.payload.length,
      opportunities: this.store.conversation ? 0 : 2 - op.stage,
      ...this.store.counts(this.id),
    });
    let reply: AgentReply;
    try {
      const agentId = this.store.config.agents[this.id].agent.id;
      const agent = this.api.agent ?? this.api.kin!;
      if (uncertain) {
        const result = await agent.reconcile(agentId, op);
        if (result.status !== 'found') throw new Error('Unknown outcome');
        reply = result.result;
      } else reply = await agent.send(agentId, op);
      if (
        typeof reply.text !== 'string' ||
        !reply.text.trim() ||
        /^\s*<<(HTTP_)?ERROR>>/.test(reply.text)
      )
        throw new Error('Invalid agent reply');
      this.store.confirmNative(op.id, reply);
    } catch (error) {
      this.failure('batches', op, error, uncertain);
      return false;
    }
    this.wakeRoom();
    const confirmed = this.store.exchange(op.id);
    this.log('agent_confirmed', {
      kin: this.id,
      provider: this.api.provider ?? 'test',
      batch: op.id,
      reply_characters: reply.text.length,
      control:
        confirmed.response_action ??
        (reply.text.trim() === 'next.' || reply.text.trim() === 'done.'
          ? reply.text.trim()
          : this.store.conversation
            ? 'private'
            : 'public'),
    });
    // Private queue rotations affect future arming, not timers already running.
    return true;
  }

  private async deliverChunk(chunk: Chunk): Promise<boolean> {
    const uncertain =
      chunk.state === 'uncertain' || chunk.state === 'in_flight';
    if (!uncertain) this.store.begin('chunks', chunk.id);
    chunk = this.store.chunk(chunk.id);
    let messageId: string;
    try {
      const channel = this.store.config.room.discord_channel_id;
      if (uncertain) {
        const result = await this.api.discord.reconcile(channel, chunk);
        if (result.status !== 'found') throw new Error('Unknown outcome');
        messageId = result.result.messageId;
      } else
        messageId = (await this.api.discord.post(channel, chunk)).messageId;
      if (!/^[1-9]\d{0,19}$/.test(messageId))
        throw new Error('Invalid Discord receipt');
    } catch (error) {
      // A gateway echo may already have confirmed an HTTP timeout.
      if (this.store.chunk(chunk.id).state === 'confirmed') return true;
      this.failure('chunks', chunk, error, uncertain);
      return false;
    }
    this.store.confirmChunk(chunk.id, messageId);
    this.log('discord_confirmed', {
      kin: this.id,
      message: messageId,
      characters: chunk.content.length,
    });
    this.wakeRoom();
    return true;
  }
}
