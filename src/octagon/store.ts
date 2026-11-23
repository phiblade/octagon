import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { assembleBatch, splitReply } from '../native/batching';
import {
  Batch,
  BatchMember,
  Chunk,
  IncomingMessage,
  NativeReply,
  PermanentFailure,
  StoredMessage,
} from '../native/types';
import { OctagonConfig, phases } from './config';
import { assembleDMBatch, DMResponse, parseDMResponse } from './dm-protocol';
import { proactivePeriod, Random, responseDelay } from './timing';

interface Message extends IncomingMessage {
  versions: Record<string, { content: string; speaker: string }>;
  deleted: boolean;
  activated: boolean;
  activityAt: number;
  knownTo: string | null;
  authorActivation?: {
    revision: number;
    previous: Pick<Cycle, 'revision' | 'stage' | 'due'>;
  };
}

interface Receipt {
  agent: string;
  message: string;
  version: number;
  offset: number;
  attempted: boolean;
  delivered: boolean;
}

export interface AgentState {
  id: string;
  /** Inclusive first message; fixed once the agent observes eligible new context. */
  start_message_id: string | null;
  /** Exclusive stored-history cutoff captured when joining the room. */
  start_after_message_id: string | null;
}

export interface Cycle {
  id: string;
  revision: number;
  stage: number;
  due: number | null;
  proactiveDue: number | null;
  pushbacks: number;
  proactiveOnly?: boolean;
}

export interface Exchange extends Batch {
  revision: number;
  stage: number;
  members: BatchMember[];
  proactive: boolean;
  pushbacks: number;
  complete: boolean;
  rotated: boolean;
  response_action?: 'reply' | 'note' | 'ignore' | 'next' | 'done';
  native_recovery?: { cursor: number | null; matched_id: string | null };
}

export interface PrivateNote {
  id: string;
  agent: string;
  text: string;
  created_at: number;
}

interface Room {
  queue: string[];
  boundary: string | null;
  cursor: string | null;
  recovering: boolean;
  identity: string;
  roomLabel?: string;
  roomTopic?: string;
}

type Table =
  | 'meta'
  | 'agents'
  | 'messages'
  | 'receipts'
  | 'cycles'
  | 'batches'
  | 'chunks'
  | 'notes'
  | 'tombstones';

export type Fault = (point: 'before_commit' | 'after_commit') => void;

const owners = new Set<string>();
const appId = 0x4f435447;

interface SharedDatabase {
  db: DatabaseSync;
  path: string;
  references: number;
}

export interface RoomStoreOptions {
  channelId?: string;
  scope?: string;
  shared?: RoomStore;
}

/** Conversation records are scoped inside one exclusively owned SQLite database. */
export class RoomStore {
  private db: DatabaseSync;
  private path: string;
  private database: SharedDatabase;
  private scope: string;
  private claimed = false;
  private closed = false;
  readonly channelId: string;

  constructor(
    path: string,
    readonly config: OctagonConfig,
    private readonly now: () => number,
    private readonly random: Random = Math.random,
    private readonly fault?: Fault,
    readonly conversation?: { kind: 'dm'; userId: string },
    options: RoomStoreOptions = {},
  ) {
    const configuredChannel = Object.values(config.agents).flatMap(
      (agent) => agent.channels ?? [],
    )[0];
    this.channelId = options.channelId ?? configuredChannel;
    if (!this.channelId)
      throw new Error('A conversation channel ID is required');
    this.scope =
      options.scope ??
      (conversation
        ? `dm:${Object.keys(config.agents)[0]}:${conversation.userId}:${this.channelId}`
        : `room:${this.channelId}`);
    if (this.scope.includes('|')) throw new Error('Invalid conversation scope');
    if (options.shared) {
      if (options.shared.closed)
        throw new Error('Shared Octagon database is closed');
      this.database = options.shared.database;
      this.database.references++;
      this.path = this.database.path;
      this.db = this.database.db;
    } else {
      if (path !== ':memory:')
        mkdirSync(dirname(resolve(path)), { recursive: true });
      this.path =
        path === ':memory:'
          ? randomUUID()
          : resolve(
              realpathSync(dirname(resolve(path))),
              path.split('/').pop()!,
            );
      if (owners.has(this.path))
        throw new Error('Octagon database already has an owner');
      owners.add(this.path);
      let db: DatabaseSync;
      try {
        db = new DatabaseSync(path);
      } catch (error) {
        owners.delete(this.path);
        throw error;
      }
      this.database = { db, path: this.path, references: 1 };
      this.db = db;
    }
    try {
      if (!options.shared)
        this.db.exec('PRAGMA busy_timeout=100; PRAGMA locking_mode=EXCLUSIVE;');
      const application = (
        this.db.prepare('PRAGMA application_id').get() as {
          application_id: number;
        }
      ).application_id;
      const tables = this.db
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all();
      if (
        (application && application !== appId) ||
        (!application && tables.length)
      )
        throw new Error('Not an Octagon database; explicit migration required');
      const version = (
        this.db.prepare('PRAGMA user_version').get() as { user_version: number }
      ).user_version;
      if (application && version !== 4)
        throw new Error(
          'Legacy Octagon databases require explicit migration to the shared conversation schema',
        );
      if (!options.shared)
        this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
      const roster = Object.entries(config.agents)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([id, k]) => {
          const provider = config.accounts[k.account]?.provider ?? 'kindroid';
          // Kindroid targets retain their historical compact identity. Other
          // providers include their type so a provider switch cannot redirect
          // unfinished durable work to a coincidentally equal target string.
          const target =
            provider === 'kindroid'
              ? k.agent.id
              : `${provider}:${k.agent.id}:${k.agent.conversation_id ?? ''}`;
          return [id, target, k.discord_bot_id, k.account];
        });
      const identity = JSON.stringify({
        channel: this.channelId,
        agents: roster,
      });
      this.tx(() => {
        this.db.exec(`
        CREATE TABLE IF NOT EXISTS meta (id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS agents (id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS cycles (id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS batches (id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS chunks (id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS tombstones (id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS requests (account TEXT NOT NULL, at INTEGER NOT NULL, history INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS request_window ON requests(account,at);
        CREATE INDEX IF NOT EXISTS receipt_agent ON receipts(substr(id,1,instr(id,'|')-1),json_extract(data,'$.agent'));
        CREATE UNIQUE INDEX IF NOT EXISTS active_exchange ON batches(substr(id,1,instr(id,'|')-1),json_extract(data,'$.bridge_id'))
          WHERE json_extract(data,'$.complete')=0;
      `);
        const existing = this.get<Room>('meta', 'room');
        const scope = this.get<unknown>('meta', 'conversation');
        if (
          existing &&
          JSON.stringify(scope ?? null) !== JSON.stringify(conversation ?? null)
        )
          throw new Error(
            'Conversation identity changed; explicit migration required',
          );
        this.put('meta', 'conversation', conversation ?? null);
        const previous: { channel: string; agents: string[][] } | null =
          existing ? JSON.parse(existing.identity) : null;
        // Additions are safe; removing/reassigning an existing identity still
        // requires an explicit policy for its receipts and unfinished exchanges.
        if (
          previous &&
          (previous.channel !== this.channelId ||
            previous.agents.some(
              (old) =>
                !roster.some(
                  (current) =>
                    current[0] === old[0] &&
                    current.every((value, index) => value === old[index]),
                ),
            ))
        )
          throw new Error(
            'Room/roster identity changed; explicit migration required',
          );
        const known = new Set(previous?.agents.map(([id]) => id));
        const joiningAfter =
          existing && Object.keys(config.agents).some((id) => !known.has(id))
            ? this.latestMessageId()
            : null;
        if (!existing) {
          this.put('meta', 'room', {
            identity,
            queue: config.response.queue.initial_order.filter(
              (id) => config.agents[id].role !== 'narrator',
            ),
            boundary: null,
            cursor: null,
            recovering: false,
          });
        } else {
          // Role changes preserve the relative order of remaining participants.
          const participating = config.response.queue.initial_order.filter(
            (id) => config.agents[id].role !== 'narrator',
          );
          existing.queue = existing.queue.filter((id) =>
            participating.includes(id),
          );
          existing.queue.push(
            ...participating.filter((id) => !existing.queue.includes(id)),
          );
          existing.identity = identity;
          this.put('meta', 'room', existing);
        }
        for (const [id, k] of Object.entries(config.agents)) {
          if (!known.has(id)) {
            this.put('agents', id, {
              id,
              start_message_id: null,
              start_after_message_id: joiningAfter,
            });
            this.put('cycles', id, {
              id,
              revision: 0,
              stage: k.role === 'narrator' ? 2 : 0,
              due: null,
              proactiveOnly: k.role === 'narrator',
              pushbacks: 0,
              proactiveDue: k.proactive.enabled
                ? now() + proactivePeriod(k.proactive.period_seconds, random)
                : null,
            });
          } else {
            this.agent(id); // Missing persisted state must not reset a boundary.
            const c = this.cycle(id);
            const proactiveOnly = k.role === 'narrator';
            if (Boolean(c.proactiveOnly) !== proactiveOnly) {
              c.revision++;
              c.stage = proactiveOnly ? 2 : 0;
              c.due = null;
              // Never discard attempted work; it still needs acknowledgement/recovery.
              const op = this.active(id);
              if (op?.state === 'prepared' && op.attempts === 0)
                this.remove('batches', op.id);
            }
            c.proactiveOnly = proactiveOnly;
            if (!k.proactive.enabled) c.proactiveDue = null;
            else if (c.proactiveDue === null)
              c.proactiveDue =
                now() + proactivePeriod(k.proactive.period_seconds, random);
            this.put('cycles', id, c);
          }
        }
        for (const table of ['batches', 'chunks'] as const)
          for (const op of this.all<Exchange | Chunk>(table))
            if (op.state === 'in_flight') {
              op.state = 'uncertain';
              this.put(table, op.id, op);
            }
        this.db.exec(
          'PRAGMA application_id=1329812551; PRAGMA user_version=4;',
        );
      });
    } catch (error) {
      this.database.references--;
      if (!this.database.references) {
        this.db.close();
        owners.delete(this.path);
      }
      throw error;
    }
  }

  private get<T>(table: Table, id: string): T | undefined {
    const row = this.db
      .prepare(`SELECT data FROM ${table} WHERE id=?`)
      .get(this.storageId(id)) as { data: string } | undefined;
    return row ? (JSON.parse(row.data) as T) : undefined;
  }

  private all<T>(table: Table): T[] {
    const prefix = this.storageId('');
    return this.db
      .prepare(`SELECT data FROM ${table} WHERE substr(id,1,?)=?`)
      .all(prefix.length, prefix)
      .map((row) => JSON.parse(row.data as string) as T);
  }

  private ids(table: Table): string[] {
    const prefix = this.storageId('');
    return (
      this.db
        .prepare(`SELECT id FROM ${table} WHERE substr(id,1,?)=?`)
        .all(prefix.length, prefix) as { id: string }[]
    ).map(({ id }) => id.slice(prefix.length));
  }

  private storageId(id: string): string {
    return this.scope + '|' + id;
  }

  private put(table: Table, id: string, data: unknown): void {
    this.db
      .prepare(
        `INSERT INTO ${table}(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data`,
      )
      .run(this.storageId(id), JSON.stringify(data));
  }

  private remove(table: Table, id: string): void {
    this.db.prepare(`DELETE FROM ${table} WHERE id=?`).run(this.storageId(id));
  }

  private tx<T>(body: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    let committed = false;
    try {
      const result = body();
      this.fault?.('before_commit');
      this.db.exec('COMMIT');
      committed = true;
      this.fault?.('after_commit');
      return result;
    } catch (error) {
      if (!committed) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  room(): Room {
    return this.get<Room>('meta', 'room')!;
  }

  registerConversations(routes: string[]): void {
    this.tx(() => {
      const previous = this.get<string[]>('meta', 'conversations') ?? [];
      if (previous.some((route) => !routes.includes(route)))
        throw new Error(
          'Conversation removal requires explicit migration; retain its whitelist until pending work is resolved',
        );
      this.put('meta', 'conversations', routes);
    });
  }

  agent(id: string): AgentState {
    const value = this.get<AgentState>('agents', id);
    if (!value) throw new Error('Missing agent state');
    return value;
  }

  /** Include pruned/deleted IDs and the recovery cursor when joining a room. */
  private latestMessageId(): string | null {
    const room = this.room();
    let latest: string | null = null;
    const ids = [...this.ids('messages'), ...this.ids('tombstones')];
    for (const id of [room.boundary, room.cursor, ...ids])
      if (id !== null && (latest === null || BigInt(id) > BigInt(latest)))
        latest = id;
    return latest;
  }

  cycle(agent: string): Cycle {
    const value = this.get<Cycle>('cycles', agent);
    if (!value) throw new Error('Unknown agent');
    return value;
  }

  queue(): string[] {
    return this.room().queue;
  }

  privateNotes(agent: string): PrivateNote[] {
    if (!this.config.agents[agent]) throw new Error('Unknown agent');
    return this.all<PrivateNote>('notes')
      .filter((note) => note.agent === agent)
      .sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));
  }

  private delay(agent: string, stage: number): number {
    const q = this.queue();
    return responseDelay(
      this.config.response.curves[phases[stage]],
      q.indexOf(agent) + 1,
      q.length,
      this.random,
    );
  }

  claim(): () => void {
    if (this.claimed) throw new Error('Room already has a runtime');
    this.claimed = true;
    return () => {
      this.claimed = false;
    };
  }

  close(): void {
    if (this.closed) return;
    if (this.claimed)
      throw new Error('Stop the runtime before closing its database');
    this.closed = true;
    this.database.references--;
    if (!this.database.references) {
      this.db.close();
      owners.delete(this.path);
    }
  }

  setRoomLabel(label: string, topic?: string | null): void {
    this.tx(() => {
      const room = this.room();
      room.roomLabel = label;
      room.roomTopic = topic ?? undefined;
      this.put('meta', 'room', room);
    });
  }

  private receiptId(agent: string, message: string): string {
    return agent + ':' + message;
  }

  private eligible(event: IncomingMessage): boolean {
    if (
      Boolean(event.isDM) !== Boolean(this.conversation) ||
      event.channelId !== this.channelId
    )
      return false;
    if (
      this.conversation &&
      event.authorId !== this.conversation.userId &&
      !Object.values(this.config.agents).some(
        (k) => k.discord_bot_id === event.authorId,
      )
    )
      return false;
    if (
      ![event.id, event.authorId].every((id) => /^[1-9]\d{0,19}$/.test(id)) ||
      !Number.isFinite(event.timestamp) ||
      Math.abs(event.timestamp) > 8.64e15 ||
      !Number.isFinite(event.version ?? 0) ||
      (event.version ?? 0) > 8.64e15 ||
      (event.version ?? 0) < 0 ||
      typeof event.content !== 'string' ||
      typeof event.speaker !== 'string'
    )
      throw new Error('Invalid Discord message');
    return true;
  }

  /** Backfill and live observations use the same deduplication keys. */
  observe(
    event: IncomingMessage,
  ): 'ignored' | 'duplicate' | 'edited' | 'created' {
    if (!this.eligible(event)) return 'ignored';
    return this.tx(() => this.observeInside(event));
  }

  private observeInside(
    event: IncomingMessage,
  ): 'ignored' | 'duplicate' | 'edited' | 'created' {
    const ownKin = Object.entries(this.config.agents).find(
      ([, k]) => k.discord_bot_id === event.authorId,
    )?.[0];
    let knownTo: string | null = null;
    // Gateway acknowledgement can arrive before post() resolves.
    if (ownKin && event.nonce) {
      const chunk = this.all<Chunk>('chunks').find(
        (c) => c.nonce === event.nonce,
      );
      if (
        chunk &&
        this.exchange(chunk.batch_id).bridge_id === ownKin &&
        chunk.attempts > 0 &&
        chunk.content === event.content
      ) {
        this.confirmChunkInside(chunk.id, event.id);
        knownTo = ownKin;
      }
    }
    const room = this.room();
    if (this.get('tombstones', event.id)) return 'duplicate';
    const existing = this.get<Message>('messages', event.id);
    if (existing) {
      if (existing.deleted || (event.version ?? 0) <= (existing.version ?? 0))
        return 'duplicate';
      existing.version = event.version ?? 0;
      existing.content = event.content;
      existing.speaker = event.speaker;
      existing.versions[String(existing.version)] = {
        content: event.content,
        speaker: event.speaker,
      };
      this.put('messages', event.id, existing);
      for (const agent of Object.keys(this.config.agents)) {
        const key = this.receiptId(agent, event.id),
          r = this.get<Receipt>('receipts', key);
        if (r && !r.attempted && !r.delivered) {
          r.version = existing.version;
          this.put('receipts', key, r);
        }
      }
      return 'edited';
    }
    if (room.boundary && BigInt(event.id) < BigInt(room.boundary))
      return 'ignored';
    if (!room.boundary) {
      room.boundary = event.id;
      this.put('meta', 'room', room);
    }
    const message: Message = {
      ...event,
      version: event.version ?? 0,
      versions: {
        [event.version ?? 0]: {
          content: event.content,
          speaker: event.speaker,
        },
      },
      deleted: false,
      activated: false,
      activityAt: room.recovering ? event.timestamp : this.now(),
      knownTo,
    };
    this.put('messages', event.id, message);
    this.ensureReceipts(message, room.recovering);
    if (!room.recovering) this.activate(message);
    return 'created';
  }

  private ensureReceipts(message: Message, recovering: boolean): void {
    for (const agent of Object.keys(this.config.agents)) {
      const key = this.receiptId(agent, message.id);
      if (this.get<Receipt>('receipts', key)) continue;
      const state = this.agent(agent);
      if (state.start_message_id !== null) {
        if (BigInt(message.id) < BigInt(state.start_message_id)) continue;
      } else {
        // Discord pages arrive newest-first. Stage sources durably, then choose
        // a newcomer's first message oldest-first when recovery completes.
        if (recovering) continue;
        if (
          state.start_after_message_id !== null &&
          BigInt(message.id) <= BigInt(state.start_after_message_id)
        )
          continue;
        state.start_message_id = message.id;
        this.put('agents', agent, state);
      }
      this.put('receipts', key, {
        agent,
        message: message.id,
        version: message.version,
        offset: agent === message.knownTo ? message.content.length : 0,
        attempted: agent === message.knownTo,
        delivered: agent === message.knownTo,
      });
    }
  }

  private activate(message: Message): void {
    if (message.activated) return;
    for (const [agent, k] of Object.entries(this.config.agents)) {
      if (!this.get<Receipt>('receipts', this.receiptId(agent, message.id)))
        continue;
      const c = this.cycle(agent);
      if (k.role !== 'narrator' && message.knownTo !== agent) {
        if (message.authorId === k.discord_bot_id)
          message.authorActivation = {
            revision: c.revision + 1,
            previous: { revision: c.revision, stage: c.stage, due: c.due },
          };
        c.revision++;
        c.stage = 0;
        c.due = message.activityAt + this.delay(agent, 0);
      }
      if (c.proactiveDue !== null) {
        const pushed =
          Math.max(c.proactiveDue, message.activityAt) +
          k.proactive.event_pushback_seconds * 1000;
        c.pushbacks += k.proactive.event_pushback_seconds * 1000;
        c.proactiveDue = pushed;
      }
      this.put('cycles', agent, c);
    }
    message.activated = true;
    this.put('messages', message.id, message);
  }

  deleteMessage(id: string): void {
    this.tx(() => {
      const m = this.get<Message>('messages', id);
      if (m) {
        m.deleted = true;
        this.put('messages', id, m);
      } else this.put('tombstones', id, true);
    });
  }

  beginRecovery(): void {
    this.tx(() => {
      const room = this.room();
      room.recovering = true;
      this.put('meta', 'room', room);
    });
  }

  /** Caller stages oldest-first when establishing a brand-new boundary. Cursor commits only after all pages. */
  completeRecovery(cursor: string | null): void {
    this.tx(() => {
      const room = this.room();
      room.recovering = false;
      room.cursor = cursor;
      this.put('meta', 'room', room);
      for (const message of this.all<Message>('messages').sort(byId)) {
        this.ensureReceipts(message, false);
        this.activate(message);
      }
    });
  }

  pending(agent: string): StoredMessage[] {
    const result: StoredMessage[] = [];
    for (const r of this.all<Receipt>('receipts')) {
      if (r.agent !== agent || r.delivered) continue;
      const m = this.get<Message>('messages', r.message)!;
      if (m.deleted && !r.attempted) continue;
      const v = m.versions[String(r.version)];
      result.push({
        bridge_id: agent,
        id: m.id,
        author_id: m.authorId,
        speaker: v.speaker,
        content: v.content,
        timestamp: m.timestamp,
        version: r.version,
        observed_version: m.version ?? 0,
        offset: r.offset,
        state: 'pending',
      });
    }
    return result.sort(byId);
  }

  counts(agent: string): { cached: number; pending: number } {
    return {
      cached: this.all<Message>('messages').length,
      pending: this.pending(agent).length,
    };
  }

  active(agent: string): Exchange | undefined {
    return this.all<Exchange>('batches').find(
      (b) => b.bridge_id === agent && !b.complete,
    );
  }

  exchange(id: string): Exchange {
    return this.get<Exchange>('batches', id)!;
  }

  nativeRecovery(id: string): {
    cursor: number | null;
    matched_id: string | null;
  } {
    const op = this.exchange(id);
    if (!op) throw new Error('Unknown exchange');
    return op.native_recovery ?? { cursor: null, matched_id: null };
  }

  saveNativeRecovery(
    id: string,
    cursor: number | null,
    matchedId: string | null,
  ): void {
    this.tx(() => {
      const op = this.exchange(id);
      if (!op) throw new Error('Unknown exchange');
      op.native_recovery = { cursor, matched_id: matchedId };
      this.put('batches', id, op);
    });
  }

  chunk(id: string): Chunk {
    return this.get<Chunk>('chunks', id)!;
  }

  discordReceipt(nonce: string): string | undefined {
    return (
      this.all<Chunk>('chunks').find(
        (c) => c.nonce === nonce && c.state === 'confirmed',
      )?.discord_id ?? undefined
    );
  }

  nextChunk(batch: string): Chunk | undefined {
    return this.all<Chunk>('chunks')
      .filter((c) => c.batch_id === batch && c.state !== 'confirmed')
      .sort((a, b) => a.position - b.position)[0];
  }

  nextDue(agent: string): number | null {
    const active = this.active(agent);
    if (active) {
      const op =
        active.state === 'confirmed' ? this.nextChunk(active.id) : active;
      return !op || op.state === 'blocked' ? null : op.retry_at;
    }
    if (this.room().recovering) return null;
    const c = this.cycle(agent);
    // A proactive deadline cannot bypass a reactive debounce.
    return c.due ?? c.proactiveDue;
  }

  prepare(agent: string): Exchange | undefined {
    const active = this.active(agent);
    if (active) return active;
    if (this.room().recovering) return;
    const due = this.nextDue(agent);
    if (due === null || due > this.now()) return;
    return this.tx(() => {
      const c = this.cycle(agent);
      if (c.due === null) {
        c.revision++;
        c.stage = this.config.agents[agent].role === 'narrator' ? 2 : 0;
        c.due = this.now();
        this.put('cycles', agent, c);
      }
      const id = randomUUID(),
        pending = this.pending(agent),
        remaining = this.conversation ? 0 : 2 - c.stage;
      if (this.conversation) {
        if (!pending.length)
          throw new Error('Cannot prepare a DM exchange without messages');
        const room = this.room();
        const assembled = assembleDMBatch(
          id,
          this.channelId,
          room.roomLabel ?? this.conversation.userId,
          pending,
          this.config.delivery.max_chars,
          this.config.presentation.messageId,
        );
        const op: Exchange = {
          id,
          bridge_id: agent,
          payload: assembled.payload,
          members: assembled.members,
          state: 'prepared',
          attempts: 0,
          checks: 0,
          retry_at: 0,
          error: null,
          reply: null,
          native_id: null,
          created_at: this.now(),
          revision: c.revision,
          stage: c.stage,
          proactive: false,
          pushbacks: c.pushbacks,
          complete: false,
          rotated: false,
        };
        this.put('batches', id, op);
        return op;
      }
      const suffix = ' | ' + remaining;
      const room = this.room();
      const label = (room.roomLabel ?? 'unknown').replace(/[\r\n]+/g, ' ');
      const topic = room.roomTopic?.trim();
      const quotedTopic = topic
        ? ' ' + JSON.stringify(topic.replace(/[\r\n]+/g, ' '))
        : '';
      const source = `${this.channelId} #${label}${quotedTopic}\n`;
      const p = {
        ...this.config.presentation,
        roomLabel: false,
        roomId: false,
      };
      const assembled = pending.length
        ? assembleBatch(
            id,
            this.channelId,
            pending,
            this.config.delivery.max_chars - suffix.length - source.length,
            p,
            room.roomLabel,
          )
        : {
            payload: id + '\n\n0',
            members: [],
          };
      const op: Exchange = {
        id,
        bridge_id: agent,
        payload:
          assembled.payload.replace(id + '\n', id + '\n' + source) + suffix,
        members: assembled.members,
        state: 'prepared',
        attempts: 0,
        checks: 0,
        retry_at: 0,
        error: null,
        reply: null,
        native_id: null,
        created_at: this.now(),
        revision: c.revision,
        stage: c.stage,
        proactive: c.proactiveDue !== null && c.proactiveDue <= this.now(),
        pushbacks: c.pushbacks,
        complete: false,
        rotated: false,
      };
      if (op.payload.length > this.config.delivery.max_chars)
        throw new Error('Batch budget exceeded');
      this.put('batches', id, op);
      return op;
    });
  }

  begin(kind: 'batches' | 'chunks', id: string): void {
    this.tx(() => {
      const op = this.get<Exchange | Chunk>(kind, id)!;
      if (op.state !== 'prepared')
        throw new Error('Operation is not ready to send');
      op.state = 'in_flight';
      op.attempts++;
      this.put(kind, id, op);
      if (kind === 'batches')
        for (const m of (op as Exchange).members) {
          const key = this.receiptId((op as Exchange).bridge_id, m.messageId);
          const r = this.get<Receipt>('receipts', key)!;
          // A prepared payload is immutable even if an edit arrived before its first attempt.
          r.version = m.version;
          r.attempted = true;
          this.put('receipts', key, r);
        }
    });
  }

  defer(
    kind: 'batches' | 'chunks',
    id: string,
    state: 'prepared' | 'uncertain' | 'blocked',
    at: number,
    error: string,
    check = false,
  ): void {
    this.tx(() => {
      const op = this.get<Exchange | Chunk>(kind, id)!;
      if (op.state === 'confirmed') return;
      op.state = state;
      op.retry_at = at;
      op.error = error;
      if (check) op.checks++;
      this.put(kind, id, op);
    });
  }

  private dmResponse(op: Exchange, text: string): DMResponse | undefined {
    if (!this.conversation) return;
    try {
      return parseDMResponse(text);
    } catch {
      const agent = this.config.agents[op.bridge_id];
      if (this.config.accounts[agent.account].provider === 'kindroid') return;
      throw new PermanentFailure('Invalid DM response protocol');
    }
  }

  confirmNative(id: string, reply: NativeReply): void {
    const current = this.exchange(id);
    if (current.state === 'confirmed') return;
    const dm = this.dmResponse(current, reply.text);
    this.tx(() => {
      const op = this.exchange(id);
      if (op.state === 'confirmed') return;
      op.state = 'confirmed';
      op.reply = reply.text;
      op.native_id = reply.nativeId ?? null;
      op.error = null;
      for (const m of op.members) {
        const key = this.receiptId(op.bridge_id, m.messageId),
          r = this.get<Receipt>('receipts', key)!;
        const source = this.get<Message>('messages', m.messageId)!.versions[
          String(m.version)
        ].content;
        r.version = m.version;
        r.offset = m.end;
        r.delivered = m.end === source.length;
        this.put('receipts', key, r);
      }
      this.put('batches', id, op);
      if (dm) {
        op.response_action = dm.action;
        this.put('batches', id, op);
        if (dm.action === 'note') {
          this.put('notes', id, {
            id,
            agent: op.bridge_id,
            text: dm.text,
            created_at: this.now(),
          } satisfies PrivateNote);
          this.complete(op, this.pending(op.bridge_id).length > 0);
          return;
        }
        if (dm.action === 'ignore') {
          this.complete(op, this.pending(op.bridge_id).length > 0);
          return;
        }
        this.prepareReplyChunks(op, dm.text);
        return;
      }
      const control = reply.text.trim();
      if (control === 'done.' || control === 'next.') {
        op.response_action = control === 'done.' ? 'done' : 'next';
        this.put('batches', id, op);
        if (control === 'done.') this.rotate(op);
        this.complete(op, control === 'next.');
      } else {
        op.response_action = 'reply';
        this.put('batches', id, op);
        this.prepareReplyChunks(op, reply.text);
      }
    });
  }

  private prepareReplyChunks(op: Exchange, text: string): void {
    const allowed = new Set(
      this.all<Message>('messages').map((message) => message.authorId),
    );
    const users = [
      ...new Set([...text.matchAll(/<@!?(\d+)>/g)].map((match) => match[1])),
    ]
      .filter((id) => allowed.has(id))
      .slice(0, 100);
    for (const [position, content] of splitReply(text).entries()) {
      const chunk: Chunk = {
        id: randomUUID(),
        batch_id: op.id,
        position,
        content,
        nonce: randomUUID().replace(/-/g, '').slice(0, 25),
        allowed_mentions: JSON.stringify({
          parse: [],
          users,
          replied_user: false,
        }),
        state: 'prepared',
        attempts: 0,
        checks: 0,
        retry_at: 0,
        error: null,
        discord_id: null,
      };
      this.put('chunks', chunk.id, chunk);
    }
  }

  private rotate(op: Exchange): void {
    if (op.rotated) return;
    const room = this.room();
    if (!room.queue.includes(op.bridge_id)) return;
    room.queue = room.queue
      .filter((id) => id !== op.bridge_id)
      .concat(op.bridge_id);
    this.put('meta', 'room', room);
    op.rotated = true;
    this.put('batches', op.id, op);
  }

  private complete(op: Exchange, next: boolean): void {
    if (op.complete) return;
    const c = this.cycle(op.bridge_id),
      k = this.config.agents[op.bridge_id];
    if (c.revision === op.revision) {
      if (next && this.pending(op.bridge_id).length) c.due = this.now();
      else if (
        next &&
        !this.conversation &&
        k.role !== 'narrator' &&
        c.stage < 2
      ) {
        c.stage++;
        c.due = this.now() + this.delay(op.bridge_id, c.stage);
      } else c.due = null;
    }
    if (op.proactive && k.proactive.enabled)
      c.proactiveDue =
        this.now() +
        proactivePeriod(k.proactive.period_seconds, this.random) +
        (c.pushbacks - op.pushbacks);
    this.put('cycles', op.bridge_id, c);
    op.complete = true;
    this.put('batches', op.id, op);
  }

  private acknowledgeOwnMessage(messageId: string, agent: string): void {
    const message = this.get<Message>('messages', messageId);
    if (!message || message.knownTo === agent) return;
    if (message.authorId !== this.config.agents[agent].discord_bot_id)
      throw new Error('Discord receipt belongs to a different author');
    message.knownTo = agent;
    const key = this.receiptId(agent, messageId),
      receipt = this.get<Receipt>('receipts', key);
    if (receipt) {
      receipt.delivered = true;
      receipt.attempted = true;
      receipt.offset = message.versions[String(receipt.version)].content.length;
      this.put('receipts', key, receipt);
    }
    const c = this.cycle(agent);
    // An echo without a nonce may precede HTTP acknowledgement. Undo only
    // that echo's activation; never overwrite a later human/peer activation.
    if (message.authorActivation?.revision === c.revision) {
      Object.assign(c, message.authorActivation.previous);
      this.put('cycles', agent, c);
    }
    this.put('messages', messageId, message);
  }

  private confirmChunkInside(id: string, messageId: string): void {
    const chunk = this.chunk(id);
    this.acknowledgeOwnMessage(
      messageId,
      this.exchange(chunk.batch_id).bridge_id,
    );
    if (chunk.state === 'confirmed') {
      if (chunk.discord_id !== messageId)
        throw new Error('Conflicting Discord receipt');
      return;
    }
    chunk.state = 'confirmed';
    chunk.discord_id = messageId;
    chunk.error = null;
    this.put('chunks', id, chunk);
    const op = this.exchange(chunk.batch_id);
    this.rotate(op);
    if (!this.nextChunk(op.id))
      this.complete(
        op,
        Boolean(this.conversation && this.pending(op.bridge_id).length),
      );
  }

  /** Receipt, queue rotation, shared history and peer activation commit together. */
  confirmChunk(id: string, messageId: string): void {
    this.tx(() => {
      const chunk = this.chunk(id),
        op = this.exchange(chunk.batch_id),
        k = this.config.agents[op.bridge_id];
      this.confirmChunkInside(id, messageId);
      this.observeInside({
        id: messageId,
        channelId: this.channelId,
        authorId: k.discord_bot_id,
        speaker: op.bridge_id,
        content: chunk.content,
        timestamp: this.now(),
        nonce: chunk.nonce,
        isDM: Boolean(this.conversation),
      });
    });
  }

  cooldown(account: string, at: number): void {
    this.tx(() =>
      this.put(
        'meta',
        'cooldown:' + account,
        Math.max(at, this.get<number>('meta', 'cooldown:' + account) ?? 0),
      ),
    );
  }

  cooldownUntil(account: string): number | null {
    const at = this.get<number>('meta', 'cooldown:' + account) ?? 0;
    return at > this.now() ? at : null;
  }

  /** Reservation is account-scoped and persisted before attempting HTTP. */
  reserve(account: string, history: boolean): number | null {
    return this.tx(() => {
      const now = this.now();
      const cooldown = this.get<number>('meta', 'cooldown:' + account) ?? 0;
      if (cooldown > now) return cooldown;
      this.db.prepare('DELETE FROM requests WHERE at<=?').run(now - 86400000);
      const recent = this.db
        .prepare('SELECT at FROM requests WHERE account=? AND at>? ORDER BY at')
        .all(account, now - 30000) as { at: number }[];
      const daily = this.db
        .prepare(
          'SELECT at FROM requests WHERE account=? AND history=1 ORDER BY at',
        )
        .all(account) as { at: number }[];
      const wait = Math.max(
        recent.length >= 10 ? recent[recent.length - 10].at + 30000 : 0,
        history && daily.length >= 600
          ? daily[daily.length - 600].at + 86400000
          : 0,
      );
      if (wait > now) return wait;
      this.db
        .prepare('INSERT INTO requests(account,at,history) VALUES(?,?,?)')
        .run(account, now, history ? 1 : 0);
      return null;
    });
  }

  /** Keep pending/in-flight source material even when that exceeds the soft cache limit. */
  prune(limit = 1000): number {
    return this.tx(() => {
      const messages = this.all<Message>('messages').sort(byId);
      let removed = 0;
      const active = new Set(
        this.all<Exchange>('batches')
          .filter((b) => !b.complete)
          .flatMap((b) => b.members.map((m) => m.messageId)),
      );
      for (const m of messages) {
        if (messages.length - removed <= limit) break;
        if (active.has(m.id)) continue;
        const receipts = Object.keys(this.config.agents)
          .map((k) => this.get<Receipt>('receipts', this.receiptId(k, m.id)))
          .filter((r): r is Receipt => r !== undefined);
        if (receipts.some((r) => !r.delivered && !(m.deleted && !r.attempted)))
          continue;
        this.put('tombstones', m.id, true);
        this.remove('messages', m.id);
        for (const r of receipts)
          this.remove('receipts', this.receiptId(r.agent, m.id));
        removed++;
      }
      return removed;
    });
  }
}

function byId(a: { id: string }, b: { id: string }): number {
  return BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0;
}
