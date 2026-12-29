import { hasRoomBinding } from './bindings';
import type { CoordinationCore } from './core';
import type { RoomTransport } from './outer';
import { roomFailure } from './outer';
import type { PlatformConfig } from './types';

/** One reader and one publisher per room. A slow publication cannot block incoming wakes. */
export class RoomDelivery {
  private readonly rooms: string[];
  private readonly work = new Map<string, Promise<void>>();
  private readonly reads = new Set<Promise<unknown>>();
  private readonly shutdown = new AbortController();
  private readonly retries = new Map<string, NodeJS.Timeout>();
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly core: CoordinationCore,
    private readonly config: PlatformConfig,
    private readonly transport: RoomTransport,
    private readonly notify: () => void,
    private readonly log?: (event: string, room: string) => void,
  ) {
    this.rooms = Object.keys(config.channels).filter(
      (room) => config.channels[room].transport,
    );
  }

  async connect() {
    for (const room of this.rooms) {
      const saved = hasRoomBinding(this.core.db, room);
      try {
        const self = await this.transport.connect(
          this.config.channels[room].transport!,
        );
        // Establish a new channel's starting cursor before accepting sends.
        if (await this.core.ingress.poll(room, self, this.transport))
          this.log?.('room_messages_received', room);
      } catch (error) {
        // New bindings must pass verification. Previously bound rooms can catch up later.
        this.log?.(roomFailure(error, 'room_poll_failed'), room);
        if (!saved) throw error;
      }
    }
  }

  start() {
    this.timer = setInterval(
      () => void this.refresh(),
      this.config.discord!.poll_seconds * 1000,
    );
    this.timer.unref();
    for (const room of this.rooms) void this.publish(room);
  }

  async refresh() {
    await Promise.all(
      this.rooms.flatMap((room) => [this.poll(room), this.publish(room)]),
    );
  }

  publish(room: string) {
    if (!this.rooms.includes(room)) return;
    return this.run(room, 'publication', async () => {
      const blocked = () =>
        this.core.outbox.review().some((part) => part.room === room);
      if (blocked()) return;
      await this.core.outbox.flush(room, this.transport, this.shutdown.signal);
      if (this.shutdown.signal.aborted) return;
      clearTimeout(this.retries.get(room));
      this.retries.delete(room);
      const deadline = this.core.outbox.retryAt(room);
      if (deadline) {
        const delay = Math.max(1, Math.min(2147483647, deadline - Date.now()));
        const timer = setTimeout(() => void this.publish(room), delay);
        this.retries.set(room, timer.unref());
      }
      if (blocked()) this.log?.('room_publication_review', room);
    });
  }

  async read(result: Record<string, unknown>, history: boolean) {
    const page = this.core.readPage(
      result,
      history,
      this.transport,
      this.shutdown.signal,
      this.log,
    );
    this.reads.add(page);
    try {
      return await page;
    } finally {
      this.reads.delete(page);
    }
  }

  async close() {
    clearInterval(this.timer);
    for (const timer of this.retries.values()) clearTimeout(timer);
    this.retries.clear();
    this.shutdown.abort();
    await Promise.allSettled([...this.work.values(), ...this.reads]);
    await this.transport.close();
  }

  private poll(room: string) {
    return this.run(room, 'poll', async () => {
      const self = await this.transport.connect(
        this.config.channels[room].transport!,
      );
      if (this.shutdown.signal.aborted) return;
      if (await this.core.ingress.poll(room, self, this.transport)) {
        this.log?.('room_messages_received', room);
        this.notify();
        if (this.config.channels[room].command_prefix) void this.publish(room);
      }
    });
  }

  private run(
    room: string,
    action: 'poll' | 'publication',
    run: () => Promise<void>,
  ) {
    if (this.shutdown.signal.aborted) return;
    const key = action + '/' + room;
    const current = this.work.get(key);
    if (current) return current;
    const job = run()
      .catch((error) =>
        this.log?.(roomFailure(error, 'room_' + action + '_failed'), room),
      )
      .finally(() => this.work.delete(key));
    this.work.set(key, job);
    return job;
  }
}
