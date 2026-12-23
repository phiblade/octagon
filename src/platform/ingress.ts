import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { saveRoomBinding } from './bindings';
import { transaction } from './sqlite';
import type { ExternalPost, RoomReader, RoomTransport } from './outer';
import type { DiscordRoom, Grant, Notification, PlatformConfig } from './types';

const guestLifetime = 24 * 60 * 60 * 1000;
const unavailable = '[Message unavailable]';

type Room = PlatformConfig['rooms'][string];

interface Delivery {
  room: string;
  external_author: string | null;
  explicit_ids: string;
  everyone: number;
  here: number;
  mentions: string;
  wake: number;
  steer: number;
}

function own<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(record, key)
    ? record[key]
    : undefined;
}

function allows(grants: Grant[], role: string): boolean {
  return grants.some(
    (grant) =>
      grant.scope === 'global' &&
      (grant.to.includes('*') || grant.to.includes(role)),
  );
}

function sanitize(text: string, targets: Map<string, string>): string {
  return text.replace(/<@([!&]?)([0-9]+)>/g, (_, kind: string, id: string) => {
    if (kind === '&') return '[role mention]';
    const alias = targets.get(id);
    return alias ? `@${alias}` : '[user mention]';
  });
}

/** Require a real publisher mention unless this room explicitly allows leading aliases. */
function relayTargets(post: ExternalPost, self: string, binding: DiscordRoom) {
  const allowed = binding.relay_targets;
  if (!allowed?.length || post.webhook) return [];
  let rest = post.text.trimStart();
  const prefix = /^<@!?(\d+)>[ \t]+/.exec(rest);
  if (prefix) {
    if (prefix[1] !== self || !post.mentions.includes(self)) return [];
    rest = rest.slice(prefix[0].length);
  } else if (!binding.allow_bare_aliases) return [];
  const result: string[] = [];
  while (rest) {
    const address = /^@([a-z][a-z0-9_]{0,62})(?=$|[\s,:!?])/i.exec(rest);
    if (!address) break;
    const alias = address[1].toLowerCase();
    if (!allowed.includes(alias)) break;
    result.push(alias);
    rest = rest.slice(address[0].length).replace(/^,?[ \t]+/, '');
  }
  return result;
}

export class RoomIngress {
  constructor(
    private readonly db: DatabaseSync,
    private readonly config: PlatformConfig,
    private readonly now: () => number = Date.now,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS room_ingress_cursors (
        room TEXT PRIMARY KEY,
        cursor TEXT NOT NULL
      ) STRICT, WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS room_ingress_guests (
        room TEXT NOT NULL,
        external_author TEXT NOT NULL,
        alias TEXT NOT NULL,
        last_active INTEGER NOT NULL,
        PRIMARY KEY (room, external_author)
      ) STRICT, WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS room_ingress_posts (
        message_id INTEGER PRIMARY KEY REFERENCES messages(id),
        room TEXT NOT NULL,
        external_post TEXT NOT NULL,
        external_author TEXT,
        explicit_ids TEXT NOT NULL,
        everyone INTEGER NOT NULL CHECK (everyone IN (0, 1)),
        here INTEGER NOT NULL CHECK (here IN (0, 1)),
        UNIQUE (room, external_post)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS room_ingress_unacknowledged ON receipts (message_id)
        WHERE acknowledged_at IS NULL;
    `);
  }

  async poll(
    room: string,
    self: string,
    transport: RoomTransport,
  ): Promise<number> {
    const policy = own(this.config.rooms, room);
    const binding = policy?.transport;
    if (!binding) return 0;
    const readCursor = this.db.prepare(
      'SELECT cursor FROM room_ingress_cursors WHERE room = ?',
    );
    const previous = readCursor.get(room)?.cursor;
    if (typeof previous !== 'string') {
      const latest = await transport.latest(binding);
      transaction(this.db, () => {
        saveRoomBinding(this.db, this.config, room);
        this.db
          .prepare(
            'INSERT INTO room_ingress_cursors (room, cursor) VALUES (?, ?) ON CONFLICT (room) DO NOTHING',
          )
          .run(room, latest);
      });
      return 0;
    }

    const posts = await transport.after(binding, previous);
    const now = this.now();
    const targets = this.targets(policy, binding);
    return transaction(this.db, () => {
      let cursor = String(readCursor.get(room)?.cursor ?? previous);
      let inserted = 0;
      this.db
        .prepare(
          'DELETE FROM room_ingress_guests WHERE room = ? AND last_active <= ?',
        )
        .run(room, now - guestLifetime);
      for (const post of posts) {
        if (BigInt(post.id) <= BigInt(cursor)) continue;
        cursor = post.id;
        if (post.author === self || !post.text.trim()) continue;
        this.ingest(room, policy, binding, targets, post, self, now);
        inserted += 1;
      }
      if (cursor !== previous)
        this.db
          .prepare('UPDATE room_ingress_cursors SET cursor = ? WHERE room = ?')
          .run(cursor, room);
      return inserted;
    });
  }

  has(id: number): boolean {
    return Boolean(
      this.db
        .prepare('SELECT 1 FROM room_ingress_posts WHERE message_id = ?')
        .get(id),
    );
  }

  notification(id: number, agent: string): Notification | undefined {
    const original = this.db
      .prepare(
        `
        SELECT p.room, p.external_author, p.explicit_ids, p.everyone, p.here,
               m.mentions, r.wake, r.steer
        FROM room_ingress_posts AS p
        JOIN messages AS m ON m.id = p.message_id
        JOIN receipts AS r ON r.message_id = m.id
        WHERE m.id = ? AND r.recipient = ? AND r.acknowledged_at IS NULL
          AND r.notified_at IS NULL AND (r.wake = 1 OR r.steer = 1)
        `,
      )
      .get(id, agent) as Delivery | undefined;
    if (!original?.external_author) return undefined;
    const policy = own(this.config.rooms, original.room);
    const binding = policy?.transport;
    if (!policy?.mentions || !binding || !policy.members.includes(agent))
      return undefined;

    const target = own(binding.targets, agent);
    const ids = JSON.parse(original.explicit_ids) as string[];
    const alias = `@${agent}`;
    const explicit =
      (JSON.parse(original.mentions) as string[]).includes(alias) &&
      ((target && ids.includes(target)) ||
        (binding.relay_targets?.includes(agent) &&
          (ids.includes(alias) ||
            (binding.allow_bare_aliases && ids.includes('bare:' + alias)))));
    if (
      !explicit &&
      !(original.everyone && binding.everyone) &&
      !(original.here && binding.here)
    )
      return undefined;
    const current = this.permissions(binding, original.external_author, agent);
    const wake = original.wake === 1 && current.wake;
    const steer = original.steer === 1 && current.steer;
    if (wake || steer) return { id, wake, steer };
    return undefined;
  }

  redact(ids: number[]): void {
    const selected = JSON.stringify(ids);
    this.db
      .prepare(
        `
        UPDATE messages SET body_json = 'null'
        WHERE id IN (SELECT value FROM json_each(?))
          AND body_json <> 'null'
          AND EXISTS (
            SELECT 1 FROM room_ingress_posts WHERE message_id = messages.id
          )
          AND NOT EXISTS (
            SELECT 1 FROM receipts
            WHERE message_id = messages.id AND acknowledged_at IS NULL
          )
        `,
      )
      .run(selected);
    // Only outstanding notifications need the author's identity and targeting evidence.
    this.db
      .prepare(
        `
      UPDATE room_ingress_posts
      SET external_author = NULL, explicit_ids = '[]', everyone = 0, here = 0
      WHERE message_id IN (SELECT value FROM json_each(?))
        AND EXISTS (SELECT 1 FROM messages WHERE id = message_id AND body_json = 'null')
    `,
      )
      .run(selected);
  }

  async read(id: number, transport: RoomReader): Promise<string | undefined> {
    const entry = this.db
      .prepare(
        'SELECT room, external_post FROM room_ingress_posts WHERE message_id = ?',
      )
      .get(id) as { room: string; external_post: string } | undefined;
    if (!entry) return undefined;
    const policy = own(this.config.rooms, entry.room);
    const binding = policy?.transport;
    if (!binding) return unavailable;
    const post = await transport.get(binding, entry.external_post);
    return post
      ? sanitize(post.text, this.targets(policy, binding))
      : unavailable;
  }

  private targets(room: Room, binding: DiscordRoom): Map<string, string> {
    const targets = new Map<string, string>();
    for (const member of room.members) {
      const external = own(binding.targets, member);
      if (external) targets.set(external, member);
    }
    return targets;
  }

  private permissions(
    binding: DiscordRoom,
    author: string | null,
    agent: string,
  ): { wake: boolean; steer: boolean } {
    const roleId = author && own(binding.roles, author);
    const sender = roleId && own(this.config.roles, roleId);
    const recipient = own(this.config.participants, agent);
    if (!sender || !recipient || own(binding.targets, agent) === author)
      return { wake: false, steer: false };
    return {
      wake: allows(sender.wake, recipient.role),
      steer: allows(sender.steer, recipient.role),
    };
  }

  private ingest(
    room: string,
    policy: Room,
    binding: DiscordRoom,
    targets: Map<string, string>,
    post: ExternalPost,
    self: string,
    now: number,
  ): void {
    const alias = this.guest(room, post.author, now);
    const members = [...new Set(policy.members)];
    const explicit = new Set(post.mentions);
    const externalAuthor = post.webhook ? null : post.author;
    const relay = policy.mentions
      ? relayTargets(post, self, binding).filter((member) => {
          const grants = this.permissions(binding, externalAuthor, member);
          return members.includes(member) && (grants.wake || grants.steer);
        })
      : [];
    const mentions = members.filter((member) => {
      const target = own(binding.targets, member);
      return relay.includes(member) || (target && explicit.has(target));
    });
    const everyone = policy.mentions && binding.everyone && post.everyone;
    const here = policy.mentions && binding.here && post.here;
    const address = `#${room}`;
    const id = Number(
      this.db
        .prepare(
          `
          INSERT INTO messages
            (sender, destination, conversation, body_json, mentions, sent_at, requested_wake)
          VALUES (?, ?, ?, ?, ?, ?, 0)
          `,
        )
        .run(
          alias,
          address,
          address,
          members.length
            ? JSON.stringify(sanitize(post.text, targets))
            : 'null',
          JSON.stringify(mentions.sort().map((member) => `@${member}`)),
          post.at,
        ).lastInsertRowid,
    );
    this.db
      .prepare(
        `
        INSERT INTO room_ingress_posts
          (message_id, room, external_post, external_author, explicit_ids, everyone, here)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        `,
      )
      .run(
        id,
        room,
        post.id,
        externalAuthor,
        // Numeric IDs prove direct Discord mentions. @aliases prove relay addressing.
        JSON.stringify([
          ...[...explicit].filter((target) => targets.has(target)),
          ...relay.map(
            (member) =>
              (post.text.trimStart().startsWith('@') ? 'bare:@' : '@') + member,
          ),
        ]),
        Number(everyone),
        Number(here),
      );
    const receipt = this.db.prepare(
      'INSERT INTO receipts (recipient, message_id, wake, steer) VALUES (?, ?, ?, ?)',
    );
    const mentioned = new Set(mentions);
    for (const member of members) {
      const targeted =
        policy.mentions && (mentioned.has(member) || everyone || here);
      const { wake, steer } = this.permissions(binding, externalAuthor, member);
      receipt.run(
        member,
        id,
        Number(targeted && wake),
        Number(targeted && steer),
      );
    }
  }

  private guest(room: string, author: string, now: number): string {
    const existing = this.db
      .prepare(
        'SELECT alias FROM room_ingress_guests WHERE room = ? AND external_author = ?',
      )
      .get(room, author)?.alias;
    let alias = typeof existing === 'string' ? existing : '';
    while (!alias || own(this.config.participants, alias))
      alias = `guest_${randomUUID().replace(/-/g, '')}`;
    this.db
      .prepare(
        `
        INSERT INTO room_ingress_guests (room, external_author, alias, last_active)
        VALUES (?, ?, ?, ?)
        ON CONFLICT (room, external_author)
        DO UPDATE SET alias = excluded.alias, last_active = excluded.last_active
        `,
      )
      .run(room, author, alias, now);
    return alias;
  }
}
