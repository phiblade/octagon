import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { transaction } from './sqlite';
import type { ExternalPost, RoomReader, RoomTransport } from './outer';
import {
  RoomAccessDenied,
  RoomDeleted,
  RoomRateLimit,
  RoomRefusal,
} from './outer';
import { fingerprint, upgradeFingerprints } from './fingerprints';
import {
  decodePart,
  renderPart,
  splitParts,
  Boundaries,
} from './publication-format';
import type { DiscordRoom, PlatformConfig } from './types';

const unavailable = '[Message unavailable]';
// Participant IDs are strictly lowercase. Relay responses never impersonate a member.
const relay = 'Octagon';

interface Publication {
  message_id: number;
  room: string;
  guild_id: string;
  channel_id: string;
  sender: string;
  body_json: string;
}

interface Part extends Boundaries {
  id: number;
  part: number;
  retry_at: number;
  nonce: string;
  state: 'pending' | 'sending' | 'uncertain' | 'failed' | 'confirmed';
  attempt: number;
  account_id: string | null;
  remote_id: string | null;
}

type ReviewReason =
  | 'refused'
  | 'access_denied'
  | 'channel_or_guild_missing'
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

function postText(item: Publication & Part) {
  return renderPart(item.sender, JSON.parse(item.body_json) as string, item);
}

export class RoomOutbox {
  constructor(
    private readonly db: DatabaseSync,
    private readonly config: PlatformConfig,
    private readonly now: () => number = Date.now,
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
        frame INTEGER NOT NULL DEFAULT 0,
        retry_at INTEGER NOT NULL DEFAULT 0,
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
    const columns = db
      .prepare('PRAGMA table_info(room_publication_parts)')
      .all();
    for (const column of ['frame', 'retry_at'])
      if (!columns.some((row) => row.name === column))
        db.exec(
          'ALTER TABLE room_publication_parts ADD COLUMN ' +
            column +
            ' INTEGER NOT NULL DEFAULT 0',
        );
    upgradeFingerprints(db);
  }

  /** Commit command replies with the incoming cursor. No agent inboxes or wakes. */
  respond(room: string, text: string) {
    const address = '#' + room;
    const body = JSON.stringify(text);
    const inserted = this.db
      .prepare(
        `
      INSERT INTO messages(sender,destination,conversation,body_json,mentions,sent_at,requested_wake)
      VALUES (?,?,?,?,'[]',?,0)
    `,
      )
      .run(relay, address, address, body, this.now());
    this.enqueue(Number(inserted.lastInsertRowid), room, relay, body);
  }

  enqueue(id: number, room: string, actor: string, bodyJson: string): void {
    const binding = this.room(room)?.transport;
    if (!binding) throw new Error('Channel publication is unavailable');

    const text = JSON.parse(bodyJson) as string;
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
        fingerprint(this.db, id, bodyJson),
      );

    this.addParts(id, actor, text);
  }

  private addParts(
    id: number,
    actor: string,
    text: string,
    start = 0,
    part = 1,
  ) {
    const insert = this.db.prepare(
      `INSERT INTO room_publication_parts (message_id,part,starts_at,ends_at,terminated,frame,nonce)
       VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(message_id,part) DO UPDATE SET
         starts_at=excluded.starts_at, ends_at=excluded.ends_at,
         terminated=excluded.terminated, frame=excluded.frame
       WHERE room_publication_parts.state='pending'`,
    );
    for (const piece of splitParts(actor, text, start))
      insert.run(
        id,
        part++,
        piece.starts_at,
        piece.ends_at,
        piece.terminated,
        piece.frame,
        randomBytes(16).toString('base64url'),
      );
  }

  matches(id: number, bodyJson: string): boolean {
    const row = this.db
      .prepare('SELECT fingerprint FROM room_publications WHERE message_id = ?')
      .get(id);
    return !!row && row.fingerprint === fingerprint(this.db, id, bodyJson);
  }

  async flush(
    room: string,
    transport: RoomTransport,
    signal?: AbortSignal,
  ): Promise<void> {
    let account: string | undefined;
    for (let item = this.next(room); item; item = this.next(room)) {
      if (
        signal?.aborted ||
        item.state !== 'pending' ||
        item.retry_at > this.now()
      )
        return;
      if (item.frame === 0) {
        // Reframe the unpublished suffix on upgrade, preserving attempted nonces and published parts.
        const { message_id, sender, body_json, starts_at, part } = item;
        transaction(this.db, () =>
          this.addParts(
            message_id,
            sender,
            JSON.parse(body_json),
            starts_at,
            part,
          ),
        );
        continue;
      }
      const binding = this.binding(item);
      if (!binding) return this.reviewPart(item, 'failed', 'binding_changed');
      if (
        item.sender !== relay &&
        (!Object.prototype.hasOwnProperty.call(
          this.config.participants,
          item.sender,
        ) ||
          !this.room(room)?.members.includes(item.sender))
      )
        return this.reviewPart(item, 'failed', 'sender_unavailable');

      try {
        account ??= await transport.connect(binding);
      } catch (error) {
        if (error instanceof RoomRateLimit || error instanceof RoomRefusal)
          return this.refused(item, error);
        throw error;
      }
      if (signal?.aborted) return;
      if (item.account_id !== null && item.account_id !== account)
        return this.reviewPart(item, 'failed', 'account_changed');

      const text = postText(item);
      const claimed = this.db
        .prepare(
          `UPDATE room_publication_parts SET state = 'sending', attempt = attempt + 1, account_id = ?, retry_at = 0
           WHERE id = ? AND state = 'pending' AND attempt = ?`,
        )
        .run(account, item.id, item.attempt);
      if (claimed.changes === 0) return;
      item.state = 'sending';
      item.attempt += 1;

      let remoteId: string;
      try {
        remoteId = await transport.send(binding, text, item.nonce);
      } catch (error) {
        if (error instanceof RoomRateLimit || error instanceof RoomRefusal)
          return this.refused(item, error);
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

  retryAt(room: string) {
    const item = this.next(room);
    return item?.state === 'pending' ? item.retry_at : 0;
  }

  private refused(item: Part, error: RoomRateLimit | RoomRefusal) {
    if (error instanceof RoomRateLimit) {
      const delay =
        Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0
          ? Math.ceil(error.retryAfterMs)
          : 5000;
      const deadline = Math.min(Number.MAX_SAFE_INTEGER, this.now() + delay);
      this.db
        .prepare(
          `UPDATE room_publication_parts SET state='pending', reason=NULL, retry_at=?
        WHERE id=? AND state=? AND attempt=?`,
        )
        .run(deadline, item.id, item.state, item.attempt);
      return;
    }
    this.reviewPart(
      item,
      'failed',
      error instanceof RoomDeleted
        ? 'channel_or_guild_missing'
        : error instanceof RoomAccessDenied
          ? 'access_denied'
          : 'refused',
    );
  }

  drop(partId: number): boolean {
    return transaction(this.db, () => {
      const publication = this.db
        .prepare(
          `SELECT p.message_id FROM room_publications p
        JOIN room_publication_parts s ON s.message_id=p.message_id
        WHERE s.id=? AND s.state IN ('failed','uncertain') AND p.completed=0`,
        )
        .get(partId);
      if (!publication) return false;
      const id = publication.message_id;
      // Retain confirmed IDs and retry metadata. Never expose a partial post as complete.
      this.db
        .prepare(
          `UPDATE room_publication_parts SET state='failed',reason='abandoned',retry_at=0
        WHERE message_id=? AND state<>'confirmed'`,
        )
        .run(id);
      this.db
        .prepare('UPDATE room_publications SET completed=1 WHERE message_id=?')
        .run(id);
      this.db
        .prepare("UPDATE messages SET body_json='null' WHERE id=?")
        .run(id);
      return true;
    });
  }

  async read(id: number, transport: RoomReader): Promise<string | undefined> {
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
    if (!parts.length || parts.some((part) => part.state !== 'confirmed'))
      return unavailable;
    let text = '';
    for (const part of parts) {
      if (!part.remote_id) return unavailable;
      const post = await this.get(transport, binding, part.remote_id);
      if (
        post?.id !== part.remote_id ||
        post.author !== part.account_id ||
        post.webhook
      )
        return unavailable;
      const decoded = decodePart(publication.sender, post.text, part);
      if (decoded === undefined) return unavailable;
      text += decoded;
    }
    return text;
  }

  review(): Review[] {
    return this.db
      .prepare(
        `SELECT s.id AS partId, p.message_id AS messageId, p.room, s.part, s.state, s.reason
         FROM room_publications AS p JOIN room_publication_parts AS s ON p.message_id = s.message_id
         WHERE p.completed = 0 AND s.state IN ('uncertain', 'failed') ORDER BY p.message_id, s.part`,
      )
      .all() as unknown as Review[];
  }

  retry(partId: number): boolean {
    return (
      this.db
        .prepare(
          `UPDATE room_publication_parts SET state = 'pending', reason = NULL
           WHERE id = ? AND state IN ('uncertain', 'failed') AND reason IS NOT 'abandoned'`,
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
      (post.nonce == null
        ? post.text !== postText(item)
        : post.nonce !== item.nonce)
    )
      return false;
    return this.finish(item, remoteId);
  }

  private room(room: string): PlatformConfig['channels'][string] | undefined {
    return Object.prototype.hasOwnProperty.call(this.config.channels, room)
      ? this.config.channels[room]
      : undefined;
  }

  private binding(publication: Publication): DiscordRoom | undefined {
    const room = this.room(publication.room);
    const binding = room?.transport;
    return binding?.guild_id === publication.guild_id &&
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
      throw new Error('Channel publication is unavailable');
    }
  }

  private async get(
    transport: RoomReader,
    binding: DiscordRoom,
    id: string,
  ): Promise<ExternalPost | undefined> {
    try {
      return await transport.get(binding, id);
    } catch (error) {
      if (error instanceof RoomRefusal || error instanceof RoomRateLimit)
        throw error;
      throw new Error('Message is unavailable');
    }
  }
}
