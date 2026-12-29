import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { saveRoomBinding } from './bindings';
import { parseCommand, messageArgs, type AddressedPost } from './commands';
import { allows, own } from './permissions';
import { transaction } from './sqlite';
import type { ExternalPost, RoomReader, RoomTransport } from './outer';
import type { DiscordRoom, Grant, Notification, PlatformConfig } from './types';

const guestLifetime = 24 * 60 * 60 * 1000;
const unavailable = '[Message unavailable]';

type Room = PlatformConfig['channels'][string];

interface Delivery {
  room: string;
  sender: string;
  external_author: string | null;
  explicit_ids: string;
  everyone: number;
  here: number;
  mentions: string;
  wake: number;
  steer: number;
}

function guestGrant(grants: Grant[], role: string): boolean {
  return grants.some(
    (grant) =>
      grant.scope === 'global' &&
      (grant.to.includes('*') || grant.to.includes(role)),
  );
}

function explicitlyTargeted(
  config: PlatformConfig,
  room: Room,
  sender: string,
  agent: string,
  evidence: string,
) {
  const binding = room.transport!;
  const target = own(binding.targets, agent);
  const ids = JSON.parse(evidence) as string[];
  const alias = `@${agent}`;
  if (room.command_prefix) {
    if (
      !binding.relay_targets.includes(agent) ||
      config.participants[sender]?.kind !== 'human' ||
      !allows(config, sender, agent, 'message')
    )
      return false;
    return ids.some((item) => {
      const [prefix, team, recipient] = item.split(':');
      if (prefix !== room.command_prefix || recipient !== alias) return false;
      const members = own(config.teams, team);
      return !team || (members?.includes(agent) && members.includes(sender));
    });
  }
  return !!(
    (target && ids.includes(target)) ||
    (binding.relay_targets?.includes(agent) &&
      (ids.includes(alias) ||
        (binding.allow_bare_aliases && ids.includes('bare:' + alias))))
  );
}

function sanitize(text: string, targets: Map<string, string>): string {
  return text.replace(/<@([!&]?)([0-9]+)>/g, (_, kind: string, id: string) => {
    if (kind === '&') return '[role mention]';
    const alias = targets.get(id);
    return alias ? `@${alias}` : '[user mention]';
  });
}

/** Require a real publisher mention unless this channel explicitly allows leading aliases. */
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
  onCommand?: (
    actor: string,
    room: string,
    post: ExternalPost,
    afterCommit: (action: () => void) => void,
  ) => AddressedPost | undefined;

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
        command_prefix TEXT,
        explicit_ids TEXT NOT NULL,
        everyone INTEGER NOT NULL CHECK (everyone IN (0, 1)),
        here INTEGER NOT NULL CHECK (here IN (0, 1)),
        UNIQUE (room, external_post)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS room_ingress_unacknowledged ON receipts (message_id)
        WHERE acknowledged_at IS NULL;
    `);
    if (
      !db
        .prepare(
          "SELECT 1 FROM pragma_table_info('room_ingress_posts') WHERE name='command_prefix'",
        )
        .get()
    )
      db.exec('ALTER TABLE room_ingress_posts ADD COLUMN command_prefix TEXT');
  }

  async poll(
    room: string,
    self: string,
    transport: RoomTransport,
  ): Promise<number> {
    const policy = own(this.config.channels, room);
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
    const committed: (() => void)[] = [];
    const count = transaction(this.db, () => {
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
        let addressed: AddressedPost | undefined;
        if (
          policy.command_prefix &&
          parseCommand(post.text, policy.command_prefix)
        ) {
          const actor =
            !post.bot && !post.webhook && binding.identities[post.author];
          if (!actor) continue;
          if (!this.onCommand)
            throw new Error('Channel command processor unavailable');
          addressed = this.onCommand(actor, room, post, (action) =>
            committed.push(action),
          );
          if (!addressed) {
            inserted++;
            continue;
          }
        }
        this.ingest(room, policy, binding, targets, post, self, now, addressed);
        inserted += 1;
      }
      if (cursor !== previous)
        this.db
          .prepare('UPDATE room_ingress_cursors SET cursor = ? WHERE room = ?')
          .run(cursor, room);
      return inserted;
    });
    for (const action of committed) action();
    return count;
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
               m.sender, m.mentions, r.wake, r.steer
        FROM room_ingress_posts AS p
        JOIN messages AS m ON m.id = p.message_id
        JOIN receipts AS r ON r.message_id = m.id
        WHERE m.id = ? AND r.recipient = ? AND r.acknowledged_at IS NULL
          AND r.notified_at IS NULL AND (r.wake = 1 OR r.steer = 1)
        `,
      )
      .get(id, agent) as Delivery | undefined;
    if (!original?.external_author) return undefined;
    const policy = own(this.config.channels, original.room);
    const binding = policy?.transport;
    if (!policy?.mentions || !binding || !policy.members.includes(agent))
      return undefined;

    const explicit =
      (JSON.parse(original.mentions) as string[]).includes(`@${agent}`) &&
      explicitlyTargeted(
        this.config,
        policy,
        original.sender,
        agent,
        original.explicit_ids,
      );
    if (
      !explicit &&
      (policy.command_prefix ||
        (!(original.everyone && binding.everyone) &&
          !(original.here && binding.here)))
    )
      return undefined;
    const current = this.permissions(
      policy,
      binding,
      original.external_author,
      original.sender,
      agent,
    );
    const wake = original.wake === 1 && current.wake;
    const steer = original.steer === 1 && current.steer;
    if (wake || steer) return { id, wake, steer };
    return undefined;
  }

  commandTarget(
    room: Room,
    sender: string,
    agent: string,
    author: string | null,
    evidence: string | null,
  ): boolean {
    return (
      !!author &&
      !!evidence &&
      room.transport?.identities?.[author] === sender &&
      explicitlyTargeted(this.config, room, sender, agent, evidence)
    );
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
    // Keep identity and targeting evidence only for outstanding receipts.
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
        'SELECT room, external_post, command_prefix FROM room_ingress_posts WHERE message_id = ?',
      )
      .get(id) as
      | { room: string; external_post: string; command_prefix: string | null }
      | undefined;
    if (!entry) return undefined;
    const policy = own(this.config.channels, entry.room);
    const binding = policy?.transport;
    if (!binding) return unavailable;
    const post = await transport.get(binding, entry.external_post);
    if (!post) return unavailable;
    const cmd =
      entry.command_prefix && parseCommand(post.text, entry.command_prefix);
    const body = cmd ? messageArgs(cmd.name, cmd.args)?.text : undefined;
    return sanitize(body ?? post.text, this.targets(policy, binding));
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
    policy: Room,
    binding: DiscordRoom,
    author: string | null,
    alias: string,
    agent: string,
  ) {
    const denied = { wake: false, steer: false, command: false };
    if (!author || own(binding.targets, agent) === author) return denied;
    const linked = binding.identities?.[author];
    // A changed or removed link must never transfer an old receipt's permissions.
    if (linked) {
      if (alias !== linked || !policy.members.includes(linked)) return denied;
      return {
        wake: allows(this.config, linked, agent, 'wake'),
        steer: allows(this.config, linked, agent, 'steer'),
        command: allows(this.config, linked, agent, 'command'),
      };
    }
    if (!alias.startsWith('guest_')) return denied;
    const roleId = own(binding.roles, author);
    const sender = roleId && own(this.config.roles, roleId);
    const recipient = own(this.config.participants, agent);
    if (!sender || !recipient) return denied;
    return {
      wake: guestGrant(sender.wake, recipient.role),
      steer: guestGrant(sender.steer, recipient.role),
      command: false,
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
    addressed?: AddressedPost,
  ): void {
    const externalAuthor = post.webhook || post.bot ? null : post.author;
    const linked = externalAuthor && binding.identities?.[externalAuthor];
    const alias =
      linked && policy.members.includes(linked)
        ? linked
        : this.guest(room, post.author, now);
    const members = [...new Set(policy.members)].filter(
      (member) => member !== alias,
    );
    const explicit = new Set(
      members.length && !policy.command_prefix ? post.mentions : [],
    );
    const grants = new Map(
      members.map((member) => [
        member,
        this.permissions(policy, binding, externalAuthor, alias, member),
      ]),
    );
    const relay =
      policy.mentions && !policy.command_prefix
        ? relayTargets(post, self, binding).filter((member) => {
            const grant = grants.get(member);
            return grant && (grant.wake || grant.steer || grant.command);
          })
        : [];
    const mentions =
      addressed?.targets ??
      members.filter((member) => {
        const target = own(binding.targets, member);
        return relay.includes(member) || (target && explicit.has(target));
      });
    const everyone =
      !policy.command_prefix &&
      policy.mentions &&
      binding.everyone &&
      post.everyone;
    const here =
      !policy.command_prefix && policy.mentions && binding.here && post.here;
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
            ? JSON.stringify(sanitize(addressed?.text ?? post.text, targets))
            : 'null',
          JSON.stringify(mentions.sort().map((member) => `@${member}`)),
          post.at,
        ).lastInsertRowid,
    );
    this.db
      .prepare(
        `
        INSERT INTO room_ingress_posts
          (message_id, room, external_post, external_author, explicit_ids, everyone, here,command_prefix)
        VALUES (?, ?, ?, ?, ?, ?, ?,?)
        `,
      )
      .run(
        id,
        room,
        post.id,
        members.length ? externalAuthor : null,
        // Numeric IDs prove direct Discord mentions. @aliases prove relay addressing.
        JSON.stringify([
          ...(addressed?.targets.map(
            (id) =>
              policy.command_prefix + ':' + (addressed.team ?? '') + ':@' + id,
          ) ?? []),
          ...[...explicit].filter((target) => targets.has(target)),
          ...relay.map(
            (member) =>
              (post.text.trimStart().startsWith('@') ? 'bare:@' : '@') + member,
          ),
        ]),
        Number(everyone),
        Number(here),
        addressed ? policy.command_prefix! : null,
      );
    const receipt = this.db.prepare(
      'INSERT INTO receipts (recipient, message_id, wake, steer, can_command) VALUES (?, ?, ?, ?, ?)',
    );
    const mentioned = new Set(mentions);
    for (const [member, { wake, steer, command }] of grants) {
      const targeted =
        policy.mentions && (mentioned.has(member) || everyone || here);
      receipt.run(
        member,
        id,
        Number(targeted && wake && (!addressed || addressed.mode === 'send')),
        Number(targeted && steer && addressed?.mode !== 'tell'),
        Number(policy.mentions && mentioned.has(member) && command),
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
