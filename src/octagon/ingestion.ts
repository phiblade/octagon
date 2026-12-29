import { HubMessage, HubMessageReference } from './hub';
import { Log } from './runtime';
import { ConversationStore } from './store';

export interface HubHistory {
  fetch(before?: string): Promise<HubMessage[]>;
}

/** Durable DM sources are staged before releasing delivery. */
export class ConversationIngestion {
  private epoch = 0;
  private online = false;
  private requested = false;
  private running?: Promise<void>;

  constructor(
    private store: ConversationStore,
    private history: HubHistory,
    private wake: () => void = () => {},
    private log: Log = () => {},
  ) {
    store.beginRecovery();
  }

  private report(event: string, detail: Record<string, number> = {}): void {
    const counts = Object.keys(this.store.config.agents).map((id) =>
      this.store.counts(id),
    );
    this.log(event, {
      ...detail,
      cached: counts[0].cached,
      pending_deliveries: counts.reduce((n, c) => n + c.pending, 0),
    });
  }

  create(message: HubMessage): void {
    const result = this.store.observe(message);
    if (result === 'ignored' || result === 'duplicate') return;
    this.report(result === 'edited' ? 'edited' : 'ingested');
    this.wake();
  }

  edit(message: HubMessage): void {
    if (this.store.state().boundary !== null) this.create(message);
  }

  delete(references: HubMessageReference[]): void {
    const boundary = this.store.state().boundary;
    if (boundary === null) return;
    const eligible = [
      ...new Map(
        references.map((reference) => [reference.id, reference]),
      ).values(),
    ].filter(
      (reference) =>
        reference.conversation_id === this.store.conversation?.id &&
        /^\d+$/.test(reference.sequence) &&
        BigInt(reference.sequence) >= BigInt(boundary),
    );
    for (const reference of eligible) this.store.deleteMessage(reference);
    if (eligible.length) {
      this.report('deleted', { messages: eligible.length });
      this.wake();
    }
  }

  disconnect(): void {
    this.online = false;
    this.epoch++;
    this.store.beginRecovery();
    this.wake();
  }

  ready(): Promise<void> {
    this.online = true;
    this.requested = true;
    this.epoch++;
    this.store.beginRecovery();
    if (!this.running)
      this.running = Promise.resolve()
        .then(async () => {
          do {
            this.requested = false;
            await this.recover();
          } while (this.requested && this.online);
        })
        .finally(() => {
          this.running = undefined;
        });
    return this.running.then(() => {
      if (this.online && this.store.state().recovering) return this.ready();
    });
  }

  async stop(): Promise<void> {
    this.disconnect();
    await this.running?.catch(() => {});
  }

  private async recover(): Promise<void> {
    while (this.online) {
      this.requested = false;
      const epoch = this.epoch,
        state = this.store.state();
      // Fresh installations start at the first new gateway event, not old history.
      if (state.boundary === null) {
        this.store.completeRecovery(null);
        this.wake();
        return;
      }
      const lower = state.cursor ?? state.boundary;
      let upper = lower,
        before: string | undefined;
      while (this.online && epoch === this.epoch) {
        const page = await this.history.fetch(before);
        if (!this.online || epoch !== this.epoch) break;
        for (const message of page) {
          if (
            message.conversation_id !== this.store.conversation?.id ||
            !/^\d+$/.test(message.sequence)
          )
            throw new Error('Invalid hub history page');
          if (before && BigInt(message.sequence) >= BigInt(before))
            throw new Error('Hub history pagination did not advance');
        }
        page.sort((a, b) =>
          BigInt(a.sequence) < BigInt(b.sequence)
            ? -1
            : BigInt(a.sequence) > BigInt(b.sequence)
              ? 1
              : 0,
        );
        if (
          !before &&
          page.length &&
          BigInt(page[page.length - 1].sequence) > BigInt(upper)
        )
          upper = page[page.length - 1].sequence;
        for (const message of page)
          if (BigInt(message.sequence) >= BigInt(lower))
            this.store.observe(message);
        this.report('backfill', { fetched: page.length });
        if (!page.length || BigInt(page[0].sequence) <= BigInt(lower)) {
          this.store.completeRecovery(upper);
          this.wake();
          return;
        }
        before = page[0].sequence;
      }
    }
  }
}
