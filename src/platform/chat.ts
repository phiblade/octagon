import type { ServerResponse } from 'node:http';
import type { Activity, ChatSnapshot, Contact } from '../chat-types';
import { directConversation, type CoordinationCore } from './core';
import { allows, own } from './permissions';
import type { Scheduler } from './scheduler';
import type { PlatformConfig } from './types';

/** Only the viewer's conversations. Never stream bodies, tokens or runtime settings. */
export function chatSnapshot(
  config: PlatformConfig,
  core: CoordinationCore,
  scheduler: Scheduler,
  actor: string,
): ChatSnapshot | undefined {
  const me = own(config.participants, actor);
  if (me?.kind !== 'human') return;
  const latest = core.db.prepare(`
    SELECT id FROM messages m WHERE conversation=? AND (sender=? OR EXISTS (
      SELECT 1 FROM receipts WHERE recipient=? AND message_id=m.id))
    ORDER BY id DESC LIMIT 1`);
  const counts = core.db
    .prepare(
      `
    SELECT conversation, count(*) AS n FROM receipts r JOIN messages m ON m.id=r.message_id
    WHERE r.recipient=? AND r.acknowledged_at IS NULL GROUP BY conversation`,
    )
    .all(actor);
  const unread = new Map(
    counts.map((row) => [row.conversation, Number(row.n)]),
  );
  const activity = (key: string): Activity => ({
    latest: Number(latest.get(key, actor, actor)?.id ?? 0),
    unread: unread.get(key) ?? 0,
  });
  const channels = Object.entries(config.channels)
    .filter(
      ([, channel]) => !channel.transport && channel.members.includes(actor),
    )
    .map(([id, { name, visibility, members, mentions, command_prefix }]) => ({
      id,
      name,
      visibility,
      members,
      mentions,
      prefix: command_prefix,
      ...activity('#' + id),
    }));
  const waiting = core.db.prepare(`
    SELECT 1 FROM receipts r JOIN messages m ON m.id=r.message_id
    WHERE r.recipient=? AND r.acknowledged_at IS NULL AND r.notified_at IS NOT NULL
      AND m.sender=? AND (m.destination=? OR m.destination IN (SELECT value FROM json_each(?))) LIMIT 1`);
  const addresses = JSON.stringify(channels.map((channel) => '#' + channel.id));
  const contacts: Contact[] = [];
  for (const [id, { name, kind, role, runtime }] of Object.entries(
    config.participants,
  )) {
    if (id === actor) continue;
    const writable = allows(config, actor, id, 'message');
    const dm = activity(directConversation(actor, id));
    // An inbound DM can be read even when the recipient cannot reply.
    if (!writable && !dm.latest) continue;
    const state =
      kind === 'agent' && writable ? scheduler.inspect(id) : undefined;
    const status = (): Contact['status'] => {
      if (kind === 'human') return 'human';
      if (!state) return 'unknown';
      if (state.blocked) return 'review';
      if (state.paused) return 'paused';
      if (!state.managed) return 'manual';
      if (state.active) return 'running';
      if (state.checking) return 'checking';
      if (state.busy) return 'dispatching';
      if (!state.queued) return 'idle';
      return waiting.get(id, actor, '@' + id, addresses)
        ? 'awaiting ack'
        : 'unknown';
    };
    contacts.push({
      id,
      name: writable ? name : id,
      role: writable ? role : 'read only',
      ...(kind === 'agent' && writable && 'model' in runtime && runtime.model
        ? { model: runtime.model }
        : {}),
      kind,
      writable,
      status: status(),
      active: !!state?.active,
      wake: !!state?.managed && allows(config, actor, id, 'wake'),
      admin: !!state?.managed && allows(config, actor, id, 'admin'),
      command: writable && allows(config, actor, id, 'command'),
      ...dm,
    });
  }
  return {
    me: { id: actor, name: me.name, role: me.role },
    channels,
    contacts,
  };
}

/** Compact change notifications. A reconnect always starts with fresh state. */
export function streamChat(
  res: ServerResponse,
  read: () => ChatSnapshot | undefined,
) {
  const initial = read();
  if (!initial) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Chat requires a human participant' }));
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'X-Accel-Buffering': 'no',
  });
  // Clients already running when the service restarts still read "rooms".
  const encode = (snapshot: ChatSnapshot) =>
    JSON.stringify({ ...snapshot, rooms: snapshot.channels });
  let previous = encode(initial);
  res.write('data: ' + previous + '\n\n');
  let last = Date.now();
  const timer = setInterval(() => {
    if (res.writableNeedDrain) return;
    try {
      const next = read();
      if (!next) return res.end();
      const data = encode(next);
      if (data !== previous) {
        res.write('data: ' + data + '\n\n');
        previous = data;
      } else if (Date.now() - last > 15000) res.write(': keepalive\n\n');
      else return;
      last = Date.now();
    } catch {
      res.destroy();
    }
  }, 750).unref();
  res.once('close', () => clearInterval(timer));
}
