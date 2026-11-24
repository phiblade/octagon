import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { splitReply } from '../native/batching';
import {
  Batch,
  BatchMember,
  Chunk,
  IncomingMessage,
  NativeReply,
  PermanentFailure,
  StoredMessage,
} from '../native/types';
import { OctagonConfig } from './config';
import { assembleDMBatch, DMResponse, parseDMResponse } from './dm-protocol';

interface Message extends IncomingMessage {
  version: number;
  versions: Record<string, { content: string; speaker: string }>;
  deleted: boolean;
  activated: boolean;
  observedAt: number;
  knownTo: string | null;
  authorActivation?: {
    revision: number;
    previous: Pick<Schedule, 'revision' | 'due'>;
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
  /** Exclusive stored-history cutoff captured when joining the conversation. */
  start_after_message_id: string | null;
}

export interface Schedule {
  id: string;
  revision: number;
  due: number | null;
}

export interface Exchange extends Batch {
  revision: number;
  members: BatchMember[];
  complete: boolean;
  response_action?: 'reply' | 'note' | 'ignore';
  native_recovery?: { cursor: number | null; matched_id: string | null };
}

export interface PrivateNote {
  id: string;
  agent: string;
  text: string;
  created_at: number;
}

export interface ConversationState {
  boundary: string | null;
  cursor: string | null;
  recovering: boolean;
  identity: string;
  label?: string;
}

type Table =
  | 'meta'
  | 'agents'
  | 'messages'
  | 'receipts'
  | 'schedules'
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

export interface ConversationStoreOptions {
  channelId?: string;
  scope?: string;
  shared?: ConversationStore;
}

/** Durable state for one DM scope inside a shared Octagon database. */
export class ConversationStore {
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
    private readonly fault?: Fault,
    readonly conversation?: { kind: 'dm'; userId: string },
    options: ConversationStoreOptions = {},
  ) {
    this.channelId = options.channelId ?? (conversation ? '800' : 'ledger');
    this.scope =
      options.scope ??
      (conversation
        ? `dm:${Object.keys(config.agents)[0]}:${conversation.userId}:${this.channelId}`
        : 'ledger');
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
      if (application && version !== 5)
        throw new Error(
          'Legacy Octagon databases are not compatible with the work-coordination schema',
        );
      if (!options.shared)
        this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
      const roster = Object.entries(config.agents)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([id, agent]) => {
          const provider = config.accounts[agent.account]?.provider;
          const target =
            provider === 'kindroid'
              ? agent.agent.id
              : `${provider}:${agent.agent.id}:${agent.agent.conversation_id ?? ''}`;
          return [id, target, agent.discord_bot_id, agent.account];
        });
      const identity = JSON.stringify({
        channel: this.channelId,
        conversation: conversation ?? null,
        agents: roster,
      });
      this.tx(() => {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS meta (id TEXT PRIMARY KEY, data TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS agents (id TEXT PRIMARY KEY, data TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, data TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, data TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS schedules (id TEXT PRIMARY KEY, data TEXT NOT NULL);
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
        const existing = this.get<ConversationState>('meta', 'state');
        const previous: {
          channel: string;
          conversation: { kind: 'dm'; userId: string } | null;
          agents: string[][];
        } | null = existing ? JSON.parse(existing.identity) : null;
        if (
          previous &&
          (previous.channel !== this.channelId ||
            JSON.stringify(previous.conversation) !==
              JSON.stringify(conversation ?? null) ||
            previous.agents.some(
              (old) =>
                !roster.some(
                  (current) =>
                    current[0] === old[0] &&
                    current.every((entry, index) => entry === old[index]),
                ),
            ))
        )
          throw new Error(
            'Conversation/agent identity changed; explicit migration required',
          );
        const known = new Set(previous?.agents.map(([id]) => id));
        const joiningAfter =
          existing && Object.keys(config.agents).some((id) => !known.has(id))
            ? this.latestMessageId()
            : null;
        if (!existing)
          this.put('meta', 'state', {
            identity,
            boundary: null,
            cursor: null,
            recovering: false,
          } satisfies ConversationState);
        else {
          existing.identity = identity;
          this.put('meta', 'state', existing);
        }
        for (const id of Object.keys(config.agents)) {
          if (known.has(id)) {
            this.agent(id);
            this.schedule(id);
            continue;
          }
          this.put('agents', id, {
            id,
            start_message_id: null,
            start_after_message_id: joiningAfter,
          } satisfies AgentState);
          this.put('schedules', id, {
            id,
            revision: 0,
            due: null,
          } satisfies Schedule);
        }
        for (const table of ['batches', 'chunks'] as const)
          for (const operation of this.all<Exchange | Chunk>(table))
            if (operation.state === 'in_flight') {
              operation.state = 'uncertain';
              this.put(table, operation.id, operation);
            }
        this.db.exec(
          'PRAGMA application_id=1329812551; PRAGMA user_version=5;',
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
    return `${this.scope}|${id}`;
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

  state(): ConversationState {
    return this.get<ConversationState>('meta', 'state')!;
  }

  registerConversations(routes: string[]): void {
    this.tx(() => {
      const previous = this.get<string[]>('meta', 'conversations') ?? [];
      if (previous.some((route) => !routes.includes(route)))
        throw new Error(
          'Conversation removal requires explicit migration; retain its allowlist until pending work is resolved',
        );
      this.put('meta', 'conversations', routes);
    });
  }

  agent(id: string): AgentState {
    const value = this.get<AgentState>('agents', id);
    if (!value) throw new Error('Missing agent state');
    return value;
  }

  schedule(agent: string): Schedule {
    const value = this.get<Schedule>('schedules', agent);
    if (!value) throw new Error('Unknown agent');
    return value;
  }

  private latestMessageId(): string | null {
    const state = this.state();
    let latest: string | null = null;
    const ids = [...this.ids('messages'), ...this.ids('tombstones')];
    for (const id of [state.boundary, state.cursor, ...ids])
      if (id !== null && (latest === null || BigInt(id) > BigInt(latest)))
        latest = id;
    return latest;
  }

  privateNotes(agent: string): PrivateNote[] {
    if (!this.config.agents[agent]) throw new Error('Unknown agent');
    return this.all<PrivateNote>('notes')
      .filter((note) => note.agent === agent)
      .sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));
  }

  claim(): () => void {
    if (this.claimed) throw new Error('Conversation already has a runtime');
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

  setConversationLabel(label: string): void {
    this.tx(() => {
      const state = this.state();
      state.label = label;
      this.put('meta', 'state', state);
    });
  }

  private receiptId(agent: string, message: string): string {
    return `${agent}:${message}`;
  }

  private eligible(event: IncomingMessage): boolean {
    if (!this.conversation || !event.isDM || event.channelId !== this.channelId)
      return false;
    if (
      event.authorId !== this.conversation.userId &&
      !Object.values(this.config.agents).some(
        (agent) => agent.discord_bot_id === event.authorId,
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
    const ownAgent = Object.entries(this.config.agents).find(
      ([, agent]) => agent.discord_bot_id === event.authorId,
    )?.[0];
    let knownTo: string | null = null;
    if (ownAgent && event.nonce) {
      const chunk = this.all<Chunk>('chunks').find(
        (entry) => entry.nonce === event.nonce,
      );
      if (
        chunk &&
        this.exchange(chunk.batch_id).bridge_id === ownAgent &&
        chunk.attempts > 0 &&
        chunk.content === event.content
      ) {
        this.confirmChunkInside(chunk.id, event.id);
        knownTo = ownAgent;
      }
    }
    const state = this.state();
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
        const receipt = this.get<Receipt>(
          'receipts',
          this.receiptId(agent, event.id),
        );
        if (receipt && !receipt.attempted && !receipt.delivered) {
          receipt.version = existing.version;
          this.put('receipts', this.receiptId(agent, event.id), receipt);
        }
      }
      return 'edited';
    }
    if (state.boundary && BigInt(event.id) < BigInt(state.boundary))
      return 'ignored';
    if (!state.boundary) {
      state.boundary = event.id;
      this.put('meta', 'state', state);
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
      observedAt: state.recovering ? event.timestamp : this.now(),
      knownTo,
    };
    this.put('messages', event.id, message);
    this.ensureReceipts(message, state.recovering);
    if (!state.recovering) this.activate(message);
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
      } satisfies Receipt);
    }
  }

  private activate(message: Message): void {
    if (message.activated) return;
    for (const agent of Object.keys(this.config.agents)) {
      if (!this.get<Receipt>('receipts', this.receiptId(agent, message.id)))
        continue;
      if (message.knownTo === agent) continue;
      const schedule = this.schedule(agent);
      if (message.authorId === this.config.agents[agent].discord_bot_id)
        message.authorActivation = {
          revision: schedule.revision + 1,
          previous: { revision: schedule.revision, due: schedule.due },
        };
      schedule.revision++;
      schedule.due = message.observedAt + this.config.dm_delay_seconds * 1000;
      this.put('schedules', agent, schedule);
    }
    message.activated = true;
    this.put('messages', message.id, message);
  }

  deleteMessage(id: string): void {
    this.tx(() => {
      const message = this.get<Message>('messages', id);
      if (message) {
        message.deleted = true;
        this.put('messages', id, message);
      } else this.put('tombstones', id, true);
    });
  }

  beginRecovery(): void {
    this.tx(() => {
      const state = this.state();
      state.recovering = true;
      this.put('meta', 'state', state);
    });
  }

  /** Caller stages oldest-first when establishing a brand-new boundary. */
  completeRecovery(cursor: string | null): void {
    this.tx(() => {
      const state = this.state();
      state.recovering = false;
      state.cursor = cursor;
      this.put('meta', 'state', state);
      for (const message of this.all<Message>('messages').sort(byId)) {
        this.ensureReceipts(message, false);
        this.activate(message);
      }
    });
  }

  pending(agent: string): StoredMessage[] {
    const result: StoredMessage[] = [];
    for (const receipt of this.all<Receipt>('receipts')) {
      if (receipt.agent !== agent || receipt.delivered) continue;
      const message = this.get<Message>('messages', receipt.message)!;
      if (message.deleted && !receipt.attempted) continue;
      const version = message.versions[String(receipt.version)];
      result.push({
        bridge_id: agent,
        id: message.id,
        author_id: message.authorId,
        speaker: version.speaker,
        content: version.content,
        timestamp: message.timestamp,
        version: receipt.version,
        observed_version: message.version ?? 0,
        offset: receipt.offset,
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
      (batch) => batch.bridge_id === agent && !batch.complete,
    );
  }

  exchange(id: string): Exchange {
    return this.get<Exchange>('batches', id)!;
  }

  nativeRecovery(id: string): {
    cursor: number | null;
    matched_id: string | null;
  } {
    const operation = this.exchange(id);
    if (!operation) throw new Error('Unknown exchange');
    return operation.native_recovery ?? { cursor: null, matched_id: null };
  }

  saveNativeRecovery(
    id: string,
    cursor: number | null,
    matchedId: string | null,
  ): void {
    this.tx(() => {
      const operation = this.exchange(id);
      if (!operation) throw new Error('Unknown exchange');
      operation.native_recovery = { cursor, matched_id: matchedId };
      this.put('batches', id, operation);
    });
  }

  chunk(id: string): Chunk {
    return this.get<Chunk>('chunks', id)!;
  }

  discordReceipt(nonce: string): string | undefined {
    return (
      this.all<Chunk>('chunks').find(
        (chunk) => chunk.nonce === nonce && chunk.state === 'confirmed',
      )?.discord_id ?? undefined
    );
  }

  nextChunk(batch: string): Chunk | undefined {
    return this.all<Chunk>('chunks')
      .filter(
        (chunk) => chunk.batch_id === batch && chunk.state !== 'confirmed',
      )
      .sort((a, b) => a.position - b.position)[0];
  }

  nextDue(agent: string): number | null {
    const active = this.active(agent);
    if (active) {
      const operation =
        active.state === 'confirmed' ? this.nextChunk(active.id) : active;
      return !operation || operation.state === 'blocked'
        ? null
        : operation.retry_at;
    }
    if (this.state().recovering) return null;
    return this.schedule(agent).due;
  }

  prepare(agent: string): Exchange | undefined {
    const active = this.active(agent);
    if (active) return active;
    if (this.state().recovering) return;
    const due = this.nextDue(agent);
    if (due === null || due > this.now()) return;
    return this.tx(() => {
      const pending = this.pending(agent);
      if (!pending.length)
        throw new Error('Cannot prepare a DM exchange without messages');
      const schedule = this.schedule(agent);
      const id = randomUUID();
      const state = this.state();
      const assembled = assembleDMBatch(
        id,
        this.channelId,
        state.label ?? this.conversation!.userId,
        pending,
        this.config.delivery.max_chars,
        false,
      );
      const operation: Exchange = {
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
        revision: schedule.revision,
        complete: false,
      };
      this.put('batches', id, operation);
      return operation;
    });
  }

  begin(kind: 'batches' | 'chunks', id: string): void {
    this.tx(() => {
      const operation = this.get<Exchange | Chunk>(kind, id)!;
      if (operation.state !== 'prepared')
        throw new Error('Operation is not ready to send');
      operation.state = 'in_flight';
      operation.attempts++;
      this.put(kind, id, operation);
      if (kind === 'batches')
        for (const member of (operation as Exchange).members) {
          const key = this.receiptId(
            (operation as Exchange).bridge_id,
            member.messageId,
          );
          const receipt = this.get<Receipt>('receipts', key)!;
          receipt.version = member.version;
          receipt.attempted = true;
          this.put('receipts', key, receipt);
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
      const operation = this.get<Exchange | Chunk>(kind, id)!;
      if (operation.state === 'confirmed') return;
      operation.state = state;
      operation.retry_at = at;
      operation.error = error;
      if (check) operation.checks++;
      this.put(kind, id, operation);
    });
  }

  private parseResponse(operation: Exchange, text: string): DMResponse {
    try {
      return parseDMResponse(text);
    } catch {
      const agent = this.config.agents[operation.bridge_id];
      if (this.config.accounts[agent.account].provider === 'kindroid')
        return { action: 'reply', text };
      throw new PermanentFailure('Invalid DM response protocol');
    }
  }

  confirmNative(id: string, reply: NativeReply): void {
    const current = this.exchange(id);
    if (current.state === 'confirmed') return;
    const response = this.parseResponse(current, reply.text);
    this.tx(() => {
      const operation = this.exchange(id);
      if (operation.state === 'confirmed') return;
      operation.state = 'confirmed';
      operation.reply = reply.text;
      operation.native_id = reply.nativeId ?? null;
      operation.error = null;
      operation.response_action = response.action;
      for (const member of operation.members) {
        const key = this.receiptId(operation.bridge_id, member.messageId);
        const receipt = this.get<Receipt>('receipts', key)!;
        const source = this.get<Message>('messages', member.messageId)!
          .versions[String(member.version)].content;
        receipt.version = member.version;
        receipt.offset = member.end;
        receipt.delivered = member.end === source.length;
        this.put('receipts', key, receipt);
      }
      this.put('batches', id, operation);
      if (response.action === 'note') {
        this.put('notes', id, {
          id,
          agent: operation.bridge_id,
          text: response.text,
          created_at: this.now(),
        } satisfies PrivateNote);
        this.complete(operation);
      } else if (response.action === 'ignore') this.complete(operation);
      else this.prepareReplyChunks(operation, response.text);
    });
  }

  private prepareReplyChunks(operation: Exchange, text: string): void {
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
        batch_id: operation.id,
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

  private complete(operation: Exchange): void {
    if (operation.complete) return;
    const schedule = this.schedule(operation.bridge_id);
    if (schedule.revision === operation.revision)
      schedule.due = this.pending(operation.bridge_id).length
        ? this.now()
        : null;
    this.put('schedules', operation.bridge_id, schedule);
    operation.complete = true;
    this.put('batches', operation.id, operation);
  }

  private acknowledgeOwnMessage(messageId: string, agent: string): void {
    const message = this.get<Message>('messages', messageId);
    if (!message || message.knownTo === agent) return;
    if (message.authorId !== this.config.agents[agent].discord_bot_id)
      throw new Error('Discord receipt belongs to a different author');
    message.knownTo = agent;
    const key = this.receiptId(agent, messageId);
    const receipt = this.get<Receipt>('receipts', key);
    if (receipt) {
      receipt.delivered = true;
      receipt.attempted = true;
      receipt.offset = message.versions[String(receipt.version)].content.length;
      this.put('receipts', key, receipt);
    }
    const schedule = this.schedule(agent);
    if (message.authorActivation?.revision === schedule.revision) {
      Object.assign(schedule, message.authorActivation.previous);
      this.put('schedules', agent, schedule);
    }
    this.put('messages', messageId, message);
  }

  private confirmChunkInside(id: string, messageId: string): void {
    const chunk = this.chunk(id);
    const operation = this.exchange(chunk.batch_id);
    this.acknowledgeOwnMessage(messageId, operation.bridge_id);
    if (chunk.state === 'confirmed') {
      if (chunk.discord_id !== messageId)
        throw new Error('Conflicting Discord receipt');
      return;
    }
    chunk.state = 'confirmed';
    chunk.discord_id = messageId;
    chunk.error = null;
    this.put('chunks', id, chunk);
    if (!this.nextChunk(operation.id)) this.complete(operation);
  }

  /** Receipt, history acknowledgement and scheduling commit together. */
  confirmChunk(id: string, messageId: string): void {
    this.tx(() => {
      const chunk = this.chunk(id);
      const operation = this.exchange(chunk.batch_id);
      const agent = this.config.agents[operation.bridge_id];
      this.confirmChunkInside(id, messageId);
      this.observeInside({
        id: messageId,
        channelId: this.channelId,
        authorId: agent.discord_bot_id,
        speaker: operation.bridge_id,
        content: chunk.content,
        timestamp: this.now(),
        nonce: chunk.nonce,
        isDM: true,
      });
    });
  }

  cooldown(account: string, at: number): void {
    this.tx(() =>
      this.put(
        'meta',
        `cooldown:${account}`,
        Math.max(at, this.get<number>('meta', `cooldown:${account}`) ?? 0),
      ),
    );
  }

  cooldownUntil(account: string): number | null {
    const at = this.get<number>('meta', `cooldown:${account}`) ?? 0;
    return at > this.now() ? at : null;
  }

  /** Reservation is account-scoped and persisted before attempting HTTP. */
  reserve(account: string, history: boolean): number | null {
    return this.tx(() => {
      const now = this.now();
      const cooldown = this.get<number>('meta', `cooldown:${account}`) ?? 0;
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
          .filter((batch) => !batch.complete)
          .flatMap((batch) => batch.members.map((member) => member.messageId)),
      );
      for (const message of messages) {
        if (messages.length - removed <= limit) break;
        if (active.has(message.id)) continue;
        const receipts = Object.keys(this.config.agents)
          .map((agent) =>
            this.get<Receipt>('receipts', this.receiptId(agent, message.id)),
          )
          .filter((receipt): receipt is Receipt => receipt !== undefined);
        if (
          receipts.some(
            (receipt) =>
              !receipt.delivered && !(message.deleted && !receipt.attempted),
          )
        )
          continue;
        this.put('tombstones', message.id, true);
        this.remove('messages', message.id);
        for (const receipt of receipts)
          this.remove('receipts', this.receiptId(receipt.agent, message.id));
        removed++;
      }
      return removed;
    });
  }
}

function byId(a: { id: string }, b: { id: string }): number {
  return BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0;
}
