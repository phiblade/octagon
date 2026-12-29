import type { DatabaseSync } from 'node:sqlite';
import type { PlatformConfig } from './types';

function hasTable(db: DatabaseSync, name: string) {
  return db
    .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
    .get(name);
}

export function hasRoomBinding(db: DatabaseSync, room: string) {
  return !!(
    hasTable(db, 'platform_room_bindings') &&
    db.prepare('SELECT 1 FROM platform_room_bindings WHERE room=?').get(room)
  );
}

/** Never reinterpret an existing conversation as belonging to another audience. */
export function checkRoomBindings(db: DatabaseSync, config: PlatformConfig) {
  const bindings = hasTable(db, 'platform_room_bindings')
    ? db.prepare(
        'SELECT room, guild, channel FROM platform_room_bindings WHERE room=? OR channel=?',
      )
    : undefined;
  const messages =
    config.discord && hasTable(db, 'messages')
      ? db.prepare('SELECT 1 FROM messages WHERE conversation=? LIMIT 1')
      : undefined;
  for (const [room, { transport }] of Object.entries(config.channels)) {
    const existing = bindings?.get(room, transport?.channel_id ?? null);
    if (existing) {
      if (
        existing.room !== room ||
        existing.guild !== transport?.guild_id ||
        existing.channel !== transport?.channel_id
      )
        throw new Error(
          `Channel ${room} conflicts with a saved channel binding. Restore the original Discord mapping.`,
        );
    } else if (transport && messages?.get('#' + room)) {
      throw new Error(
        `Channel ${room} already has native messages. Choose a new alias for the external channel.`,
      );
    }
  }
}

/** Record a binding only after the transport has checked access to the channel. */
export function saveRoomBinding(
  db: DatabaseSync,
  config: PlatformConfig,
  room: string,
) {
  const binding = config.channels[room].transport!;
  db.exec(`CREATE TABLE IF NOT EXISTS platform_room_bindings (
    room TEXT PRIMARY KEY, guild TEXT NOT NULL, channel TEXT NOT NULL UNIQUE
  ) STRICT`);
  db.prepare(
    'INSERT INTO platform_room_bindings(room,guild,channel) VALUES(?,?,?) ON CONFLICT(room) DO NOTHING',
  ).run(room, binding.guild_id, binding.channel_id);
}
