import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { transaction } from './sqlite';
import type { ExternalPost, RoomTransport } from './outer';
import type { DiscordRoom, PlatformConfig } from './types';

const unavailable = '[Message unavailable]';
const maxPostLength = 2000;
const whitespaceTerminator = '\u2060';

interface Publication {
  message_id: number;
  room: string;
  guild_id: string;
  channel_id: string;
  sender: string;
  body_json: string;
}

interface Part {
  id: number;
  part: number;
  starts_at: number;
  ends_at: number;
  terminated: number;
  nonce: string;
  state: 'pending' | 'sending' | 'uncertain' | 'failed' | 'confirmed';
  attempt: number;
  account_id: string | null;
  remote_id: string | null;
}

type ReviewReason =
  | 'interrupted'
  | 'send_unconfirmed'
  | 'local_confirmation_failed'
  | 'remote_id_in_use'
  | 'binding_changed'
  | 'sender_unavailable'
  | 'account_changed';

export interface Review {
  partId: number;
  messageId: number;
  room: string;
  part: number;
  state: 'uncertain' | 'failed';
  reason: ReviewReason;
}

function fingerprint(bodyJson: string): string {
  return createHash('sha256').update(bodyJson).digest('hex');
}

function prefix(sender: string): string {
  return `@${sender}: `;
}

function postText(item: Publication & Part): string {
  const body = JSON.parse(item.body_json) as string;
  const suffix = item.terminated ? whitespaceTerminator : '';
  return (
    prefix(item.sender) + body.slice(item.starts_at, item.ends_at) + suffix
  );
}

export class RoomOutbox {
  constructor(
    private readonly db: DatabaseSync,
    private readonly config: PlatformConfig,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS room_publications (
        message_id INTEGER PRIMARY KEY REFERENCES messages(id),
        room TEXT NOT NULL,
        guild_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        completed INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0, 1))
      ) STRICT;
      CREATE INDEX IF NOT EXISTS room_publication_order
        ON room_publications (room, message_id) WHERE completed = 0;
      CREATE TABLE IF NOT EXISTS room_publication_parts (
        id INTEGER PRIMARY KEY,
        message_id INTEGER NOT NULL REFERENCES room_publications(message_id),
        part INTEGER NOT NULL,
        starts_at INTEGER NOT NULL,
        ends_at INTEGER NOT NULL,
        terminated INTEGER NOT NULL CHECK (terminated IN (0, 1)),
        nonce TEXT NOT NULL UNIQUE,
        state TEXT NOT NULL DEFAULT 'pending'
          CHECK (state IN ('pending', 'sending', 'failed', 'uncertain', 'confirmed')),
        reason TEXT,
        attempt INTEGER NOT NULL DEFAULT 0,
        account_id TEXT,
        remote_id TEXT UNIQUE,
        UNIQUE (message_id, part)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS room_publication_review
        ON room_publication_parts (message_id, part) WHERE state IN ('uncertain', 'failed');
      UPDATE room_publication_parts SET state = 'uncertain', reason = 'interrupted'
      WHERE state = 'sending';
    `);
  }

  enqueue(id: number, room: string, actor: string, bodyJson: string): void {
    const binding = this.room(room)?.transport;
    if (!binding) throw new Error('Room publication is unavailable');

    const text = JSON.parse(bodyJson) as string;
    const capacity =
      maxPostLength - prefix(actor).length - whitespaceTerminator.length;
    if (capacity < 2) throw new Error('Room publication sender is invalid');
    this.db
      .prepare(
        `INSERT INTO room_publications (message_id, room, guild_id, channel_id, fingerprint)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        room,
        binding.guild_id,
        binding.channel_id,
        fingerprint(bodyJson),
      );

    // Store boundaries into the original body. Iterating code points keeps
    // surrogate pairs together while measuring the limit in UTF-16 units.
    const insert = this.db.prepare(
      `INSERT INTO room_publication_parts (message_id, part, starts_at, ends_at, terminated, nonce)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    // Keep trailing whitespace inside the post when the transport trims edges.
    const addPart = (part: number, start: number, end: number) => {
      const body = text.slice(start, end);
      insert.run(
        id,
        part,
        start,
        end,
        Number(body !== body.trimEnd()),
        randomBytes(16).toString('base64url'),
      );
    };
    let part = 1;
    let start = 0;
    let end = 0;
    for (const point of text) {
      if (end + point.length - start > capacity) {
        addPart(part++, start, end);
        start = end;
      }
      end += point.length;
    }
    addPart(part, start, end);
  }

  matches(id: number, bodyJson: string): boolean {
    const row = this.db
      .prepare('SELECT fingerprint FROM room_publications WHERE message_id = ?')
      .get(id);
    return row?.fingerprint === fingerprint(bodyJson);
  }

  async flush(
    room: string,
    transport: RoomTransport,
    signal?: AbortSignal,
  ): Promise<void> {
    let account: string | undefined;
    for (let item = this.next(room); item; item = this.next(room)) {
      if (signal?.aborted || item.state !== 'pending') return;
      const binding = this.binding(item);
      if (!binding) return this.reviewPart(item, 'failed', 'binding_changed');
      if (
        !Object.prototype.hasOwnProperty.call(
          this.config.participants,
          item.sender,
        ) ||
        !this.room(room)?.members.includes(item.sender)
      )
        return this.reviewPart(item, 'failed', 'sender_unavailable');

      account ??= await this.connect(transport, binding);
      if (signal?.aborted) return;
      if (item.account_id !== null && item.account_id !== account)
        return this.reviewPart(item, 'failed', 'account_changed');

      const text = postText(item);
      const claimed = this.db
        .prepare(
          `UPDATE room_publication_parts SET state = 'sending', attempt = attempt + 1, account_id = ?
           WHERE id = ? AND state = 'pending' AND attempt = ?`,
        )
        .run(account, item.id, item.attempt);
      if (claimed.changes === 0) return;
      item.state = 'sending';
      item.attempt += 1;

      let remoteId: string;
      try {
        remoteId = await transport.send(binding, text, item.nonce);
      } catch {
        return this.reviewPart(item, 'uncertain', 'send_unconfirmed');
      }
      if (!remoteId)
        return this.reviewPart(item, 'uncertain', 'send_unconfirmed');
      try {
        if (this.finish(item, remoteId)) continue;
      } catch {
        return this.reviewPart(item, 'uncertain', 'local_confirmation_failed');
      }
      return this.reviewPart(item, 'uncertain', 'remote_id_in_use');
    }
  }

  async read(
    id: number,
    transport: RoomTransport,
  ): Promise<string | undefined> {
    const publication = this.db
      .prepare(
        `SELECT p.message_id, p.room, p.guild_id, p.channel_id, m.sender, m.body_json
         FROM room_publications AS p JOIN messages AS m ON m.id = p.message_id
         WHERE p.message_id = ?`,
      )
      .get(id) as Publication | undefined;
    if (!publication) return undefined;
    const binding = this.binding(publication);
    if (!binding) return unavailable;
    if (publication.body_json !== 'null')
      return JSON.parse(publication.body_json) as string;

    const parts = this.db
      .prepare(
        `SELECT * FROM room_publication_parts WHERE message_id = ? ORDER BY part`,
      )
      .all(id) as unknown as Part[];
    const marker = prefix(publication.sender);
    let text = '';
    for (const part of parts) {
      if (!part.remote_id || part.state !== 'confirmed') return unavailable;
      const post = await this.get(transport, binding, part.remote_id);
      if (
        post?.id !== part.remote_id ||
        post.author !== part.account_id ||
        post.webhook ||
        !post.text.startsWith(marker)
      )
        return unavailable;
      const end =
        part.terminated && post.text.endsWith(whitespaceTerminator)
          ? -whitespaceTerminator.length
          : undefined;
      text += post.text.slice(marker.length, end);
    }
    return text;
  }

  review(): Review[] {
    return this.db
      .prepare(
        `SELECT s.id AS partId, p.message_id AS messageId, p.room, s.part, s.state, s.reason
         FROM room_publications AS p JOIN room_publication_parts AS s ON p.message_id = s.message_id
         WHERE s.state IN ('uncertain', 'failed') ORDER BY p.message_id, s.part`,
      )
      .all() as unknown as Review[];
  }

  retry(partId: number): boolean {
    return (
      this.db
        .prepare(
          `UPDATE room_publication_parts SET state = 'pending', reason = NULL
           WHERE id = ? AND state IN ('uncertain', 'failed')`,
        )
        .run(partId).changes !== 0
    );
  }

  async confirm(
    partId: number,
    remoteId: string,
    transport: RoomTransport,
  ): Promise<boolean> {
    const item = this.db
      .prepare(
        `SELECT p.room, p.guild_id, p.channel_id, m.sender, m.body_json, s.*
         FROM room_publication_parts AS s JOIN room_publications AS p ON p.message_id = s.message_id
         JOIN messages AS m ON m.id = p.message_id WHERE s.id = ? AND s.state = 'uncertain'`,
      )
      .get(partId) as (Publication & Part) | undefined;
    if (!item?.account_id || !remoteId) return false;
    const binding = this.binding(item);
    if (
      !binding ||
      (await this.connect(transport, binding)) !== item.account_id
    )
      return false;
    const post = await this.get(transport, binding, remoteId);
    if (
      post?.id !== remoteId ||
      post.author !== item.account_id ||
      post.webhook ||
      post.text !== postText(item)
    )
      return false;
    return this.finish(item, remoteId);
  }

  private room(room: string): PlatformConfig['rooms'][string] | undefined {
    return Object.prototype.hasOwnProperty.call(this.config.rooms, room)
      ? this.config.rooms[room]
      : undefined;
  }

  private binding(publication: Publication): DiscordRoom | undefined {
    const room = this.room(publication.room);
    const binding = room?.transport;
    return room?.visibility === 'public' &&
      binding?.guild_id === publication.guild_id &&
      binding.channel_id === publication.channel_id
      ? binding
      : undefined;
  }

  private next(room: string): (Publication & Part) | undefined {
    return this.db
      .prepare(
        `SELECT p.room, p.guild_id, p.channel_id, m.sender, m.body_json, s.*
         FROM room_publications AS p JOIN room_publication_parts AS s ON p.message_id = s.message_id
         JOIN messages AS m ON m.id = p.message_id
         WHERE p.room = ? AND p.completed = 0 AND s.state <> 'confirmed'
         ORDER BY p.message_id, s.part LIMIT 1`,
      )
      .get(room) as (Publication & Part) | undefined;
  }

  private reviewPart(
    item: Part,
    state: Review['state'],
    reason: ReviewReason,
  ): void {
    this.db
      .prepare(
        `UPDATE room_publication_parts SET state = ?, reason = ?
         WHERE id = ? AND state = ? AND attempt = ?`,
      )
      .run(state, reason, item.id, item.state, item.attempt);
  }

  private finish(item: Publication & Part, remoteId: string): boolean {
    return transaction(this.db, () => {
      const result = this.db
        .prepare(
          `UPDATE room_publication_parts SET state = 'confirmed', remote_id = ?, reason = NULL
           WHERE id = ? AND state = ? AND attempt = ?
             AND NOT EXISTS (SELECT 1 FROM room_publication_parts WHERE remote_id = ?)`,
        )
        .run(remoteId, item.id, item.state, item.attempt, remoteId);
      if (result.changes !== 0) {
        const completed = this.db
          .prepare(
            `UPDATE room_publications SET completed = 1 WHERE message_id = ?
               AND NOT EXISTS (SELECT 1 FROM room_publication_parts
                 WHERE message_id = room_publications.message_id AND state <> 'confirmed')`,
          )
          .run(item.message_id);
        if (completed.changes !== 0)
          this.db
            .prepare("UPDATE messages SET body_json = 'null' WHERE id = ?")
            .run(item.message_id);
      }
      return result.changes !== 0;
    });
  }

  private async connect(
    transport: RoomTransport,
    binding: DiscordRoom,
  ): Promise<string> {
    try {
      return await transport.connect(binding);
    } catch {
      throw new Error('Room publication is unavailable');
    }
  }

  private async get(
    transport: RoomTransport,
    binding: DiscordRoom,
    id: string,
  ): Promise<ExternalPost | undefined> {
    try {
      return await transport.get(binding, id);
    } catch {
      throw new Error('Message is unavailable');
    }
  }
}
