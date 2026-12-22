import { chmodSync, closeSync, mkdirSync, openSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { checkRoomBindings } from './bindings';
import { RoomIngress } from './ingress';
import { RoomOutbox } from './publications';
import type { RoomTransport } from './outer';
import { roomFailure, RoomDeleted } from './outer';
import { bounded, pageReader } from './history';
import { transaction } from './sqlite';
import type {
  Notification,
  NotificationStore,
  Participant,
  PlatformConfig,
  Role,
  SendInput,
  ToolInputs,
  ToolName,
} from './types';
import { ToolError } from './types';

const applicationId = 0x4f435438; // OCT8
const schemaVersion = 8;
const defaultLimit = 25;

interface MessageRow {
  id: number;
  from: string;
  to: string;
  at: number;
  body_json: string;
  mentions: string;
}

interface PendingReceipt {
  id: number;
  sender: string;
  destination: string;
  wake: number;
  steer: number;
}

function own<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(record, key)
    ? record[key]
    : undefined;
}

function directConversation(first: string, second: string): string {
  return [first, second]
    .sort()
    .map((id) => `@${id}`)
    .join(',');
}

function prepareDatabase(path: string) {
  mkdirSync(dirname(resolve(path)), { recursive: true, mode: 0o700 });
  // SQLite inherits the process umask when creating a file itself.
  try {
    closeSync(openSync(path, 'wx', 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

function messagePage(
  rows: MessageRow[],
  limit: number,
  cursor: 'next_after' | 'next_before',
  rooms: PlatformConfig['rooms'],
) {
  const messages = rows
    .slice(0, limit)
    .map(({ mentions, body_json, ...metadata }) => {
      const addresses = JSON.parse(mentions) as string[];
      const message = {
        ...metadata,
        ...(metadata.to.startsWith('#')
          ? { visibility: rooms[metadata.to.slice(1)].visibility }
          : {}),
        text: JSON.parse(body_json) as string | null,
      };
      return addresses.length ? { ...message, mentions: addresses } : message;
    });
  return rows.length > limit
    ? { messages, [cursor]: messages[messages.length - 1].id }
    : { messages };
}

export class CoordinationCore implements NotificationStore {
  readonly db: DatabaseSync;
  readonly ingress: RoomIngress;
  readonly outbox: RoomOutbox;
  private closed = false;

  constructor(
    private readonly config: PlatformConfig,
    private readonly now: () => number = Date.now,
  ) {
    const path = config.database_path;
    if (path !== ':memory:') prepareDatabase(path);
    this.db = new DatabaseSync(path);
    try {
      this.db.exec(`
        PRAGMA busy_timeout=100;
        PRAGMA locking_mode=EXCLUSIVE;
        PRAGMA synchronous=FULL;
        PRAGMA foreign_keys=ON;
        PRAGMA secure_delete=ON;
      `);
      transaction(this.db, () => this.initialize(), 'EXCLUSIVE');
      checkRoomBindings(this.db, config);
      this.ingress = new RoomIngress(this.db, config, this.now);
      this.outbox = new RoomOutbox(this.db, config, this.now);
      // Only tighten existing files after verifying they belong to Octagon.
      if (
        path !== ':memory:' &&
        process.platform !== 'win32' &&
        statSync(path).mode & 0o077
      )
        chmodSync(path, 0o600);
    } catch (error) {
      this.db.close();
      if (
        error instanceof Error &&
        'errcode' in error &&
        typeof error.errcode === 'number' &&
        [5, 6].includes(error.errcode & 0xff)
      )
        throw new Error('Octagon coordination database already has an owner');
      throw error;
    }
  }

  close(): void {
    if (this.closed) return;
    this.db.close();
    this.closed = true;
  }

  call<K extends ToolName>(
    actor: string,
    name: K,
    input: ToolInputs[K],
  ): Record<string, unknown> {
    const participant = own(this.config.participants, actor);
    if (!participant) throw new ToolError('Unknown participant');
    switch (name) {
      case 'get_identity':
        return this.identity(actor, participant);
      case 'list_contacts':
        return {
          contacts: Object.entries(this.config.participants)
            .filter(([id]) => this.allows(actor, id, 'message'))
            .map(([id, contact]) => this.identity(id, contact)),
        };
      case 'list_rooms':
        return {
          rooms: Object.entries(this.config.rooms)
            .filter(([, room]) => room.members.includes(actor))
            .map(([id, { name, visibility, mentions, members }]) => ({
              id,
              name,
              visibility,
              mentions,
              members: [...members],
            })),
        };
      case 'send_message':
        return this.send(actor, input as SendInput);
      case 'check_messages':
        return this.inbox(actor, input as ToolInputs['check_messages']);
      case 'acknowledge_messages':
        return transaction(this.db, () =>
          this.acknowledge(
            actor,
            (input as ToolInputs['acknowledge_messages']).ids,
          ),
        );
      case 'get_history':
        return this.history(actor, input as ToolInputs['get_history']);
      default:
        throw new ToolError('Unknown tool');
    }
  }

  /** Fetch only authorized page entries. Never let an external cursor bypass room membership. */
  async readPage(
    result: Record<string, unknown>,
    history: boolean,
    transport: RoomTransport,
    shutdown: AbortSignal,
    log?: (event: string, room: string) => void,
  ) {
    const messages = result.messages as ReturnType<
      typeof messagePage
    >['messages'];
    const entries = messages.filter(
      (message) =>
        message.to.startsWith('#') &&
        (history || message.text === null) &&
        this.config.rooms[message.to.slice(1)].transport,
    );
    if (!entries.length) return result;
    const deadline = AbortSignal.any([shutdown, AbortSignal.timeout(20000)]);
    const reader = await pageReader(
      this.db,
      this.config,
      transport,
      entries.map((m) => m.id),
      deadline,
    );
    const logged = new Set<string>();
    await bounded(entries, async (message) => {
      try {
        shutdown.throwIfAborted();
        const text = this.ingress.has(message.id)
          ? await this.ingress.read(message.id, reader)
          : await this.outbox.read(message.id, reader);
        if (text === undefined) throw new Error('Missing room message');
        message.text = text;
      } catch (error) {
        const event = roomFailure(error, 'room_read_failed');
        const key = message.to + event;
        if (!logged.has(key)) log?.(event, message.to.slice(1));
        logged.add(key);
        if (error instanceof RoomDeleted) {
          message.text = '[Message unavailable]';
          return;
        }
        message.text =
          '[Temporarily unavailable. Read again before acknowledging.]';
        Object.assign(message, { retry_required: true });
      }
    });
    return result;
  }

  pending(agent: string): Notification[] {
    if (!own(this.config.participants, agent)) return [];
    const receipts = this.db
      .prepare(
        `
      SELECT m.id, m.sender, m.destination, r.wake, r.steer
      FROM receipts AS r JOIN messages AS m ON m.id = r.message_id
      WHERE r.recipient = ? AND r.acknowledged_at IS NULL AND r.notified_at IS NULL
        AND (r.wake = 1 OR r.steer = 1)
      ORDER BY m.id
    `,
      )
      .all(agent) as unknown as PendingReceipt[];

    const pending: Notification[] = [];
    for (const receipt of receipts) {
      if (receipt.destination.startsWith('#')) {
        const room = own(this.config.rooms, receipt.destination.slice(1));
        if (room?.transport && this.ingress.has(receipt.id)) {
          const notification = this.ingress.notification(receipt.id, agent);
          if (notification) pending.push(notification);
          continue;
        }
        if (
          !room?.mentions ||
          !room.members.includes(agent) ||
          !room.members.includes(receipt.sender)
        )
          continue;
      } else if (!this.allows(receipt.sender, agent, 'message')) {
        continue;
      }
      const wake =
        receipt.wake === 1 && this.allows(receipt.sender, agent, 'wake');
      const steer =
        receipt.steer === 1 && this.allows(receipt.sender, agent, 'steer');
      if (wake || steer) pending.push({ id: receipt.id, wake, steer });
    }
    return pending;
  }

  notified(agent: string, ids: number[]): void {
    this.db
      .prepare(
        `
      UPDATE receipts SET notified_at = ? WHERE recipient = ?
      AND acknowledged_at IS NULL AND notified_at IS NULL AND (wake = 1 OR steer = 1)
      AND message_id IN (SELECT value FROM json_each(?))
    `,
      )
      .run(this.now(), agent, JSON.stringify(ids));
  }

  private initialize(): void {
    const application = this.db
      .prepare('PRAGMA application_id')
      .get()?.application_id;
    const version = this.db.prepare('PRAGMA user_version').get()?.user_version;
    if (application === applicationId && version === schemaVersion) return;
    const schema = this.db
      .prepare(
        `
      SELECT name FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT 1
    `,
      )
      .get();
    if (application !== 0 || version !== 0 || schema) {
      throw new Error(
        'Not an Octagon coordination database. Configure a separate version 8 database.',
      );
    }
    this.db.exec(`
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sender TEXT NOT NULL,
        destination TEXT NOT NULL,
        conversation TEXT NOT NULL,
        body_json TEXT NOT NULL,
        mentions TEXT NOT NULL,
        sent_at INTEGER NOT NULL,
        requested_wake INTEGER NOT NULL CHECK (requested_wake IN (0, 1)),
        retry_key TEXT,
        UNIQUE (sender, retry_key)
      ) STRICT;
      CREATE INDEX message_history ON messages (conversation, id);
      CREATE TABLE receipts (
        recipient TEXT NOT NULL,
        message_id INTEGER NOT NULL REFERENCES messages(id),
        wake INTEGER NOT NULL CHECK (wake IN (0, 1)),
        steer INTEGER NOT NULL CHECK (steer IN (0, 1)),
        acknowledged_at INTEGER,
        notified_at INTEGER,
        PRIMARY KEY (recipient, message_id)
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX receipt_inbox ON receipts (recipient, message_id)
        WHERE acknowledged_at IS NULL;
      CREATE INDEX receipt_pending ON receipts (recipient, message_id)
        WHERE acknowledged_at IS NULL AND notified_at IS NULL AND (wake = 1 OR steer = 1);
      PRAGMA application_id=${applicationId};
      PRAGMA user_version=${schemaVersion};
    `);
  }

  private identity(id: string, { name, role, kind }: Participant) {
    return { id, name, role, kind };
  }

  private allows(
    from: string,
    to: string,
    action: 'message' | 'wake' | 'steer',
  ): boolean {
    const sender = own(this.config.participants, from);
    const recipient = own(this.config.participants, to);
    if (!sender || !recipient || from === to || recipient.block.includes(from))
      return false;
    const role: Role | undefined = own(this.config.roles, sender.role);
    return (
      role?.[action].some(
        (grant) =>
          (grant.to.includes('*') || grant.to.includes(recipient.role)) &&
          (grant.scope === 'global' ||
            Object.values(this.config.teams).some(
              (members) => members.includes(from) && members.includes(to),
            )),
      ) ?? false
    );
  }

  private roomAddresses(actor: string): string {
    return JSON.stringify(
      Object.entries(this.config.rooms)
        .filter(([, room]) => room.members.includes(actor))
        .map(([id]) => `#${id}`),
    );
  }

  private send(actor: string, input: SendInput): { id: number } {
    const { to, text, wake = false, key } = input;
    if (!text.trim())
      throw new ToolError(
        'Message text must contain non-whitespace characters',
      );
    const mentions = [...new Set(input.mentions)].sort();
    const mentionAddresses = JSON.stringify(mentions);
    // Preserve every accepted JSON string exactly across SQLite's UTF-8 boundary.
    const body = JSON.stringify(text);

    return transaction(this.db, () => {
      if (key !== undefined) {
        const previous = this.db
          .prepare(
            `
          SELECT id, destination, body_json, mentions, requested_wake
          FROM messages WHERE sender = ? AND retry_key = ?
        `,
          )
          .get(actor, key);
        if (previous) {
          if (
            previous.destination !== to ||
            (previous.body_json !== body &&
              (previous.body_json !== 'null' ||
                !this.outbox.matches(Number(previous.id), body))) ||
            previous.mentions !== mentionAddresses ||
            previous.requested_wake !== Number(wake)
          )
            throw new ToolError(
              'Send key already used for a different message',
            );
          return { id: Number(previous.id) };
        }
      }

      const destination = to.slice(1);
      let conversation: string;
      let recipients: string[];
      let targeted: Set<string>;
      if (to.startsWith('#')) {
        const room = own(this.config.rooms, destination);
        if (!room?.members.includes(actor))
          throw new ToolError('Room is unavailable');
        if (
          mentions.some((mention) => !room.members.includes(mention.slice(1)))
        )
          throw new ToolError('Room mentions must name members of the room');
        conversation = to;
        recipients = [...new Set(room.members)].filter((id) => id !== actor);
        targeted = new Set(
          room.mentions ? mentions.map((mention) => mention.slice(1)) : [],
        );
      } else {
        if (!this.allows(actor, destination, 'message'))
          throw new ToolError('Contact is unavailable');
        if (mentions.length)
          throw new ToolError('Mentions require a room destination');
        conversation = directConversation(actor, destination);
        recipients = [destination];
        targeted = new Set(recipients);
      }

      const result = this.db
        .prepare(
          `
        INSERT INTO messages (sender, destination, conversation, body_json, mentions, sent_at, requested_wake, retry_key)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `,
        )
        .run(
          actor,
          to,
          conversation,
          body,
          mentionAddresses,
          this.now(),
          Number(wake),
          key ?? null,
        );
      const id = Number(result.lastInsertRowid);
      if (to.startsWith('#') && this.config.rooms[destination].transport)
        this.outbox.enqueue(id, destination, actor, body);
      const insert = this.db.prepare(`
        INSERT INTO receipts (recipient, message_id, wake, steer) VALUES (?, ?, ?, ?)
      `);
      for (const recipient of recipients) {
        insert.run(
          recipient,
          id,
          Number(
            targeted.has(recipient) &&
              wake &&
              this.allows(actor, recipient, 'wake'),
          ),
          Number(
            targeted.has(recipient) && this.allows(actor, recipient, 'steer'),
          ),
        );
      }
      return { id };
    });
  }

  private inbox(
    actor: string,
    { after = 0, limit = defaultLimit }: ToolInputs['check_messages'],
  ) {
    const rows = this.db
      .prepare(
        `
      SELECT m.id, '@' || m.sender AS "from", m.destination AS "to", m.body_json, m.sent_at AS at, m.mentions
      FROM receipts AS r JOIN messages AS m ON m.id = r.message_id
      WHERE r.recipient = ? AND r.message_id > ? AND r.acknowledged_at IS NULL
        AND (m.destination = '@' || ? OR m.destination IN (SELECT value FROM json_each(?)))
      ORDER BY r.message_id
      LIMIT ?
    `,
      )
      .all(
        actor,
        after,
        actor,
        this.roomAddresses(actor),
        limit + 1,
      ) as unknown as MessageRow[];
    return messagePage(rows, limit, 'next_after', this.config.rooms);
  }

  private acknowledge(actor: string, ids: number[]) {
    const result = this.db
      .prepare(
        `
      UPDATE receipts SET acknowledged_at = ?
      WHERE recipient = ? AND acknowledged_at IS NULL
        AND message_id IN (SELECT value FROM json_each(?))
        AND EXISTS (
          SELECT 1 FROM messages AS m WHERE m.id = receipts.message_id
            AND (m.destination = '@' || ? OR m.destination IN (SELECT value FROM json_each(?)))
        )
    `,
      )
      .run(
        this.now(),
        actor,
        JSON.stringify(ids),
        actor,
        this.roomAddresses(actor),
      );
    if (result.changes) this.ingress.redact(ids);
    return { acknowledged: Number(result.changes) };
  }

  private history(actor: string, input: ToolInputs['get_history']) {
    const { with: address, before, limit = defaultLimit } = input;
    const destination = address.slice(1);
    let conversation: string;
    if (address.startsWith('#')) {
      if (!own(this.config.rooms, destination)?.members.includes(actor))
        throw new ToolError('Room is unavailable');
      conversation = address;
    } else {
      // Scope by the caller's own conversation, without disclosing the roster.
      conversation = directConversation(actor, destination);
    }
    const rows = this.db
      .prepare(
        `
      SELECT m.id, '@' || m.sender AS "from", m.destination AS "to", m.body_json, m.sent_at AS at, m.mentions
      FROM messages AS m
      WHERE m.conversation = ? AND (? IS NULL OR m.id < ?)
        AND (m.sender = ? OR EXISTS (
          SELECT 1 FROM receipts AS r WHERE r.message_id = m.id AND r.recipient = ?
        ))
      ORDER BY m.id DESC
      LIMIT ?
    `,
      )
      .all(
        conversation,
        before ?? null,
        before ?? null,
        actor,
        actor,
        limit + 1,
      ) as unknown as MessageRow[];
    return messagePage(rows, limit, 'next_before', this.config.rooms);
  }
}
