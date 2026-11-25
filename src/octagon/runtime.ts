import {
  Clock,
  AgentReply,
  AgentTurnTerminated,
  AgentTransport,
  PermanentFailure,
  RejectedRequest,
  RetryLater,
} from '../native/types';
import { systemClock } from '../native/delivery';
import {
  AgentStatusPhase,
  HubMessage,
  HubMessageReference,
  Publication,
  PublicationTransport,
} from './hub';
import { AgentStatusReporter } from './status';
import { Exchange, ConversationStore } from './store';

export interface Transports {
  canGenerate?: () => boolean;
  reserve?: (account: string, history: boolean) => number | null;
  cooldown?: (account: string, at: number) => void;
  /** Provider-neutral live path. */
  agent: AgentTransport;
  provider?: string;
  publication: PublicationTransport;
  /** Conversation-local reporter aggregated into the hub-wide agent status. */
  status?: AgentStatusReporter;
  /** Reconnect/permission checks wake this conversation when the agent can operate again. */
  available?: () => boolean;
}

export type Log = (
  event: string,
  detail: Record<string, string | number>,
) => void;

/** Independent durable conversation delivery loops in one Node process. */
export class ConversationRuntime {
  private workers: Worker[];
  private release: () => void;
  private stopped = false;

  constructor(
    readonly store: ConversationStore,
    transports: Record<string, Transports>,
    private readonly clock: Clock = systemClock,
    log: Log = () => {},
    wakeOthers: () => void = () => {},
  ) {
    for (const id of Object.keys(store.config.agents))
      if (!transports[id]?.agent || !transports[id]?.publication)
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
    for (const worker of this.workers) worker.start();
  }

  wake(): void {
    if (!this.stopped) for (const worker of this.workers) worker.wake();
  }

  ingest(event: HubMessage): ReturnType<ConversationStore['observe']> {
    if (this.stopped) throw new Error('Conversation is stopped');
    const result = this.store.observe(event);
    if (result !== 'ignored') this.wake();
    return result;
  }

  deleteMessage(reference: HubMessageReference): void {
    this.store.deleteMessage(reference);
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
    private store: ConversationStore,
    private id: string,
    private api: Transports,
    private clock: Clock,
    private wakeConversation: () => void,
    private log: Log,
  ) {}

  get busy(): boolean {
    return !!this.running;
  }

  start(): void {
    const active = this.store.active(this.id);
    const terminatedTurn =
      active?.error === 'Provider turn interrupted' ||
      active?.error === 'Provider turn failed';
    if (active?.state === 'in_flight' || active?.state === 'uncertain')
      this.status(
        active.error === 'Provider turn still running' ? 'working' : 'blocked',
        active.error === 'Provider turn still running'
          ? 'Awaiting provider turn'
          : 'Provider outcome unknown',
      );
    else if (active?.state === 'blocked')
      this.status(
        active.error === 'Permanent provider rejection' || terminatedTurn
          ? 'error'
          : 'blocked',
        terminatedTurn
          ? (active.error ?? 'Provider outcome unknown')
          : active.error === 'Permanent provider rejection'
            ? 'Provider request failed'
            : 'Provider outcome unknown',
      );
    else if (active?.state === 'confirmed') {
      const publication = this.store.nextPublication(active.id);
      if (
        publication?.state === 'in_flight' ||
        publication?.state === 'uncertain' ||
        publication?.state === 'blocked'
      )
        this.status(
          publication.state === 'blocked' ? 'error' : 'blocked',
          publication.state === 'blocked'
            ? 'Reply delivery failed'
            : 'Reply delivery uncertain',
        );
      else this.status('idle');
    } else this.status('idle');
    this.wake();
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
        this.status('error', 'Local coordination failure');
        this.log('fatal', {
          agent: this.id,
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
    this.api.status?.close();
  }

  private status(phase: AgentStatusPhase, detail?: string): void {
    this.api.status?.set({
      phase,
      ...(detail ? { detail } : {}),
      since: this.clock.now(),
    });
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
        const publication = this.store.nextPublication(active.id);
        if (!publication)
          throw new Error('Confirmed exchange has no pending publication');
        if (publication.state === 'blocked') return;
        if (publication.retry_at > this.clock.now()) {
          this.wait(publication.retry_at);
          return;
        }
        if (!(await this.deliverPublication(publication))) return;
        continue;
      }
      if (this.store.state().recovering) return;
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
    kind: 'batches' | 'publications',
    op: Exchange | Publication,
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
    let reason = 'Remote outcome unknown';
    if (error instanceof AgentTurnTerminated) reason = error.message;
    else if (error instanceof PermanentFailure)
      reason = 'Permanent provider rejection';
    else if (reconciling && error instanceof RetryLater)
      reason = 'Provider turn still running';
    else if (state === 'prepared')
      reason = 'Request rejected before acceptance';
    this.store.defer(kind, op.id, state, at, reason, reconciling && !throttled);
    this.log(state, { agent: this.id, kind, id: op.id, retry_at: at });
    if (error instanceof AgentTurnTerminated)
      this.status('error', error.message);
    else if (error instanceof PermanentFailure)
      this.status(
        'error',
        kind === 'batches'
          ? 'Provider request failed'
          : 'Reply delivery failed',
      );
    else if (reconciling && error instanceof RetryLater)
      this.status('working', 'Awaiting provider turn');
    else if (state === 'uncertain' || state === 'blocked')
      this.status(
        'blocked',
        kind === 'batches'
          ? 'Provider outcome unknown'
          : 'Reply delivery uncertain',
      );
    else this.status('idle');
    this.wait(state === 'blocked' ? null : at);
    this.wakeConversation();
  }

  private async deliverAgent(
    op: Exchange,
    uncertain: boolean,
  ): Promise<boolean> {
    if (!uncertain) this.store.begin('batches', op.id);
    op = this.store.exchange(op.id);
    this.status(
      'working',
      uncertain ? 'Checking previous work' : 'Processing a message',
    );
    this.log(uncertain ? 'agent_reconcile' : 'agent_send', {
      agent: this.id,
      provider: this.api.provider ?? 'test',
      batch: op.id,
      messages: op.members.length,
      characters: op.payload.length,
      ...this.store.counts(this.id),
    });
    let reply: AgentReply;
    try {
      const agentId = this.store.config.agents[this.id].agent.id;
      const agent = this.api.agent;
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
      this.store.confirmAgent(op.id, reply);
    } catch (error) {
      this.failure('batches', op, error, uncertain);
      return false;
    }
    this.status('idle');
    this.wakeConversation();
    const confirmed = this.store.exchange(op.id);
    this.log('agent_confirmed', {
      agent: this.id,
      provider: this.api.provider ?? 'test',
      batch: op.id,
      reply_characters: reply.text.length,
      action:
        confirmed.response_actions?.join(',') ??
        confirmed.response_action ??
        'unknown',
    });
    return true;
  }

  private async deliverPublication(publication: Publication): Promise<boolean> {
    const uncertain =
      publication.state === 'uncertain' || publication.state === 'in_flight';
    if (!uncertain) this.store.begin('publications', publication.id);
    publication = this.store.publication(publication.id);
    let remoteId: string;
    try {
      const conversation = this.store.conversation!.id;
      if (uncertain) {
        const result = await this.api.publication.reconcile(
          conversation,
          publication,
        );
        if (result.status !== 'found') throw new Error('Unknown outcome');
        remoteId = result.result.remoteId;
      } else
        remoteId = (
          await this.api.publication.publish(conversation, publication)
        ).remoteId;
      if (typeof remoteId !== 'string' || !remoteId)
        throw new Error('Invalid publication receipt');
    } catch (error) {
      // A hub echo may already have confirmed a transport timeout.
      if (this.store.publication(publication.id).state === 'confirmed')
        return true;
      this.failure('publications', publication, error, uncertain);
      return false;
    }
    this.store.confirmPublication(publication.id, remoteId);
    this.status('idle');
    this.log('publication_confirmed', {
      agent: this.id,
      remote_id: remoteId,
      characters: publication.content.length,
    });
    this.wakeConversation();
    return true;
  }
}
