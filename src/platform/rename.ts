import type { DatabaseSync } from 'node:sqlite';
import { aliasSchema } from './config';
import { directConversation } from './core';
import { own } from './permissions';
import type { readSettings } from './settings';
import { positions } from './team-templates';

/** Move all role references together, including external identity mappings. */
export function renameRole(
  document: ReturnType<typeof readSettings>['document'],
  from: string,
  to: string,
  db?: DatabaseSync,
) {
  const { roles, participants, channels } = document;
  if (!own(roles, from)) throw new Error('Unknown role');
  if (!aliasSchema.safeParse(to).success) throw new Error('Invalid role alias');
  if (own(roles, to)) throw new Error('Role already exists');
  const rename = (id: string) => (id === from ? to : id);
  roles[to] = roles[from];
  delete roles[from];
  if (db && identityState(db).tables.has('platform_provisioning'))
    db.prepare(
      "UPDATE platform_provisioning SET job=json_set(job,'$.role',?) WHERE json_extract(job,'$.role')=?",
    ).run(to, from);
  for (const person of Object.values(participants))
    person.role = rename(person.role);
  for (const plan of [
    ...Object.values(document.projects),
    ...Object.values(document.team_templates),
  ])
    for (const position of positions) {
      const slot = plan[position];
      if (slot) slot.role = rename(slot.role);
    }
  for (const role of Object.values(roles)) {
    for (const action of [
      'message',
      'wake',
      'steer',
      'command',
      'admin',
    ] as const)
      for (const grant of role[action]) grant.to = grant.to.map(rename);
  }
  for (const { transport } of Object.values(channels)) {
    if (!transport) continue;
    for (const account of Object.keys(transport.roles))
      transport.roles[account] = rename(transport.roles[account]);
  }
}

export function identityState(db: DatabaseSync) {
  // Runtime tables are created on first use, after the settings import.
  const tables = new Set(
    db
      .prepare("SELECT name FROM sqlite_schema WHERE type='table'")
      .all()
      .map((r) => r.name),
  );
  const fields = [
    ['receipts', 'recipient'],
    ['platform_inbox_wakes', 'recipient'],
    ['platform_inbox_wakes', 'actor'],
    ['platform_dispatches', 'agent'],
    ['platform_pauses', 'agent'],
    ['platform_threads', 'actor'],
    ['platform_provisioning', 'actor'],
  ].filter(([table]) => tables.has(table));

  function hasHistory(to: string) {
    const address = '@' + to;
    return !!(
      db
        .prepare(
          `SELECT 1 FROM messages WHERE sender=? OR destination=?
      OR EXISTS (SELECT 1 FROM json_each(mentions) WHERE value=?) LIMIT 1`,
        )
        .get(to, address, address) ||
      fields.some(([table, key]) =>
        db.prepare(`SELECT 1 FROM ${table} WHERE ${key}=? LIMIT 1`).get(to),
      ) ||
      (tables.has('room_ingress_guests') &&
        db.prepare('SELECT 1 FROM room_ingress_guests WHERE alias=?').get(to))
    );
  }

  return { tables, fields, hasHistory };
}

/** Called inside the settings transaction. An alias is also the owner of private history. */
export function renameParticipant(
  document: ReturnType<typeof readSettings>['document'],
  db: DatabaseSync,
  from: string,
  to: string,
  name?: string,
) {
  const { participants, teams, channels } = document;
  if (!own(participants, from)) throw new Error('Unknown participant');
  if (!aliasSchema.safeParse(to).success)
    throw new Error('Invalid participant alias');
  if (own(participants, to)) throw new Error('Participant already exists');
  const rename = (id: string) => (id === from ? to : id);
  const rekey = <T>(record: Record<string, T>) =>
    Object.fromEntries(
      Object.entries(record).map(([key, value]) => [rename(key), value]),
    );
  if (name !== undefined) participants[from].name = name;
  document.participants = rekey(participants);
  for (const project of Object.values(document.projects))
    project.coordinator = rename(project.coordinator);
  for (const p of Object.values(participants)) p.block = p.block.map(rename);
  for (const team of Object.keys(teams)) teams[team] = teams[team].map(rename);
  for (const channel of Object.values(channels)) {
    channel.members = channel.members.map(rename);
    const bridge = channel.transport;
    if (!bridge) continue;
    bridge.targets = rekey(bridge.targets);
    bridge.relay_targets = bridge.relay_targets.map(rename);
    for (const account of Object.keys(bridge.identities))
      bridge.identities[account] = rename(bridge.identities[account]);
  }

  const { tables, fields, hasHistory } = identityState(db);
  const oldAddress = '@' + from;
  const address = '@' + to;
  if (hasHistory(to))
    throw new Error('Target alias has saved history or runtime state');

  // External posts have an immutable author prefix required for readback and confirmation.
  if (
    tables.has('room_publications') &&
    db
      .prepare(
        'SELECT 1 FROM room_publications p JOIN messages m ON m.id=p.message_id WHERE m.sender=? LIMIT 1',
      )
      .get(from)
  )
    throw new Error('Cannot rename an author with Discord publications');

  db.exec('PRAGMA defer_foreign_keys=ON');
  for (const [table, key] of fields)
    db.prepare(`UPDATE ${table} SET ${key}=? WHERE ${key}=?`).run(to, from);
  if (tables.has('platform_provisioning'))
    db.prepare(
      "UPDATE platform_provisioning SET job=json_set(job,'$.id',?) WHERE actor=?",
    ).run(to, to);

  const update = db.prepare(
    'UPDATE messages SET sender=?,destination=?,conversation=?,mentions=? WHERE id=?',
  );
  const messages =
    db.prepare(`SELECT id,sender,destination,mentions FROM messages
    WHERE sender=? OR destination=? OR EXISTS (SELECT 1 FROM json_each(mentions) WHERE value=?)`);
  for (const row of messages.all(from, oldAddress, oldAddress)) {
    const sender = rename(String(row.sender));
    const dest =
      row.destination === oldAddress ? address : String(row.destination);
    const conversation = dest.startsWith('@')
      ? directConversation(sender, dest.slice(1))
      : dest;
    const mentions: string[] = JSON.parse(String(row.mentions));
    update.run(
      sender,
      dest,
      conversation,
      JSON.stringify(
        mentions.map((m) => (m === oldAddress ? address : m)).sort(),
      ),
      row.id,
    );
  }
  if (tables.has('room_ingress_posts')) {
    // Relay targets are stored as @id or prefix:team:@id. Keep external IDs intact.
    db.prepare(
      `UPDATE room_ingress_posts SET explicit_ids=replace(explicit_ids,?,?)
      WHERE instr(explicit_ids,?)>0`,
    ).run(oldAddress + '"', address + '"', oldAddress + '"');
  }
}
