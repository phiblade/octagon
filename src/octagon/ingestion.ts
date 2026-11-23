import { RoomHistory } from '../native/ingestion';
import { IncomingMessage } from '../native/types';
import { Log } from './runtime';
import { RoomStore } from './store';

/** One shared room reader; durable sources are staged before releasing delivery. */
export class OctagonIngestion {
  private epoch = 0;
  private online = false;
  private requested = false;
  private running?: Promise<void>;

  constructor(
    private store: RoomStore,
    private history: RoomHistory,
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

  create(message: IncomingMessage): void {
    const result = this.store.observe(message);
    if (result === 'ignored' || result === 'duplicate') return;
    this.report(result === 'edited' ? 'edited' : 'ingested');
    this.wake();
  }

  edit(message: IncomingMessage): void {
    if (this.store.room().boundary !== null) this.create(message);
  }

  delete(channelId: string, ids: string[]): void {
    const boundary = this.store.room().boundary;
    if (
      channelId !== this.store.config.room.discord_channel_id ||
      boundary === null
    )
      return;
    const eligible = [...new Set(ids)].filter(
      (id) => /^[1-9]\d{0,19}$/.test(id) && BigInt(id) >= BigInt(boundary),
    );
    for (const id of eligible) this.store.deleteMessage(id);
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
      if (this.online && this.store.room().recovering) return this.ready();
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
        room = this.store.room();
      // Fresh installations start at the first new gateway event, not old history.
      if (room.boundary === null) {
        this.store.completeRecovery(null);
        this.wake();
        return;
      }
      const lower = room.cursor ?? room.boundary;
      let upper = lower,
        before: string | undefined;
      while (this.online && epoch === this.epoch) {
        const page = await this.history.fetch(before);
        if (!this.online || epoch !== this.epoch) break;
        for (const message of page) {
          if (
            message.channelId !== this.store.config.room.discord_channel_id ||
            Boolean(message.isDM) !== Boolean(this.store.conversation) ||
            !/^[1-9]\d{0,19}$/.test(message.id)
          )
            throw new Error('Invalid Discord room history page');
          if (before && BigInt(message.id) >= BigInt(before))
            throw new Error('Discord history pagination did not advance');
        }
        page.sort((a, b) =>
          BigInt(a.id) < BigInt(b.id)
            ? -1
            : BigInt(a.id) > BigInt(b.id)
              ? 1
              : 0,
        );
        if (
          !before &&
          page.length &&
          BigInt(page[page.length - 1].id) > BigInt(upper)
        )
          upper = page[page.length - 1].id;
        for (const message of page)
          if (BigInt(message.id) >= BigInt(lower)) this.store.observe(message);
        this.report('backfill', { fetched: page.length });
        if (!page.length || BigInt(page[0].id) <= BigInt(lower)) {
          this.store.completeRecovery(upper);
          this.wake();
          return;
        }
        before = page[0].id;
      }
    }
  }
}
