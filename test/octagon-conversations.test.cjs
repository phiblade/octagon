const { test } = require('node:test');
const assert = require('node:assert/strict');
const { existsSync, mkdtempSync, rmSync } = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Events } = require('discord.js');
const { parse } = require('yaml');
const { createConversationBridge } = require('../dist/octagon/conversations');
const { validateConfig } = require('../dist/octagon/config');
const { FakeClock } = require('../dist/native/fakes');
const { config } = require('./helpers/octagon.cjs');
const {
  DiscordClient,
  discordMessage,
  tick,
  gate,
} = require('./helpers/octagon-discord.cjs');

function fixture(t, count = 1) {
  const c = config(count),
    clock = new FakeClock();
  const dir = mkdtempSync(join(tmpdir(), 'octagon-chats-'));
  c.database_path = join(dir, 'main.sqlite');
  const env = { KINDROID_API_KEY: 'test' },
    bots = {},
    conversations = new Map(),
    sessions = [];
  let sequence = 1000;
  for (const [id, k] of Object.entries(c.agents)) {
    k.channels = ['800', '801'];
    k.dm_users = ['200'];
    k.discord_bot_token_env = id.toUpperCase() + '_TOKEN';
    env[k.discord_bot_token_env] = 'fake-' + id;
    const client = (bots[id] = new DiscordClient(k.discord_bot_id));
    const channels = new Map();
    const addChannel = (channelId, userId) => {
      const record = { history: [], posts: [], channel: null };
      const channel = (record.channel = {
        id: channelId,
        name: 'room-' + channelId,
        recipientId: userId,
        recipient: userId ? { username: 'user-' + userId } : null,
        isTextBased: () => true,
        isDMBased: () => !!userId,
        isThread: () => false,
        permissionsFor: () => ({ has: () => true }),
        send: async (options) => {
          record.posts.push(options);
          const m = discordMessage(String(++sequence), {
            channelId,
            content: options.content,
            author: { id: k.discord_bot_id, username: id },
            nonce: options.nonce,
            inGuild: () => !userId,
            createdTimestamp: clock.now(),
          });
          record.history.push(m);
          client.emit(Events.MessageCreate, m);
          return m;
        },
        messages: {
          fetch: async ({ before, limit }) =>
            new Map(
              record.history
                .filter((m) => !before || BigInt(m.id) < BigInt(before))
                .sort((a, b) => (BigInt(a.id) > BigInt(b.id) ? -1 : 1))
                .slice(0, limit)
                .map((m) => [m.id, m]),
            ),
        },
      });
      channels.set(channelId, channel);
      conversations.set(id + ':' + channelId, record);
      return channel;
    };
    addChannel('800');
    addChannel('801');
    client.channels.fetch = async (channelId) => channels.get(channelId);
    client.users = {
      createDM: async (userId) =>
        channels.get(k.discord_bot_id + userId) ??
        addChannel(k.discord_bot_id + userId, userId),
    };
  }
  t.after(async () => {
    for (const session of sessions) await session.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const calls = [];
  let onSend = async () => new Response('done.');
  const f = {
    c,
    bots,
    clock,
    calls,
    conversations,
    set send(fn) {
      onSend = fn;
    },
    create(extra = {}) {
      const bridge = createConversationBridge(c, env, {
        clients: bots,
        clock,
        random: () => 0.5,
        log: () => {},
        fetch: async (url, options) => {
          if (options.method === 'GET')
            return (
              extra.history?.(url) ??
              Response.json({
                messages: [],
                pagination: { hasMore: false, lastTimestamp: null },
              })
            );
          const body = JSON.parse(options.body);
          calls.push(body);
          return onSend(body);
        },
        ...extra.options,
      });
      sessions.push(bridge);
      return bridge;
    },
    ingest(id, channelId, content, userId = '200') {
      const m = discordMessage(String(++sequence), {
        channelId,
        content,
        author: { id: userId, username: 'Person' },
        createdTimestamp: clock.now(),
        inGuild: () => channelId === '800' || channelId === '801',
      });
      conversations.get(id + ':' + channelId)?.history.push(m);
      bots[id].emit(Events.MessageCreate, m);
      return m;
    },
    async advance(ms) {
      clock.advance(ms);
      await tick();
      await tick();
    },
  };
  return f;
}

test('allowlists validate IDs and duplicates, and empty DMs remain disabled', () => {
  const c = config(1);
  c.agents.host.dm_users = ['200', '200'];
  assert.throws(() => validateConfig(c), /duplicate/);
  c.agents.host.dm_users = ['@person'];
  assert.throws(() => validateConfig(c), /numeric/);
  c.agents.host.dm_users = [];
  assert.deepEqual(validateConfig(c).agents.host.dm_users, []);
});

test('rooms, DMs and the shared ledger occupy one physical database', async (t) => {
  const f = fixture(t);
  const bridge = f.create();
  await bridge.start();
  assert.equal(bridge.scopes.length, 3);
  await bridge.stop();
  assert.equal(existsSync(f.c.database_path + '.chats'), false);
  const db = new DatabaseSync(f.c.database_path, { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 4);
    const scopes = db
      .prepare("SELECT id FROM meta WHERE id LIKE '%|room' ORDER BY id")
      .all()
      .map(({ id }) => id.slice(0, -5));
    assert.deepEqual(scopes, [
      'dm:host:200:900200',
      'ledger',
      'room:800',
      'room:801',
    ]);
  } finally {
    db.close();
  }
});

test('each room and DM receives a separate source-labelled batch and replies return to their source', async (t) => {
  const f = fixture(t);
  f.send = async (body) =>
    new Response('Reply to ' + body.message.split('\n')[0]);
  const bridge = f.create();
  await bridge.start();
  f.ingest('host', '800', 'room one');
  f.ingest('host', '801', 'room two');
  f.ingest('host', '900200', 'private');
  await f.advance(5000);
  assert.equal(f.calls.length, 3);
  for (const [channel, content] of [
    ['800', 'room one'],
    ['801', 'room two'],
    ['900200', 'private'],
  ]) {
    const call = f.calls.find((c) => c.message.includes(content));
    assert.ok(call);
    if (channel === '900200')
      assert.deepEqual(parse(call.message).source, {
        type: 'dm',
        id: channel,
        name: 'user-200',
      });
    else
      assert.match(
        call.message,
        new RegExp('^[^\\n]+\n' + channel + ' #room-' + channel + '\n'),
      );
    for (const other of ['room one', 'room two', 'private'].filter(
      (x) => x !== content,
    ))
      assert.ok(!call.message.includes(other));
    assert.equal(f.conversations.get('host:' + channel).posts.length, 1);
  }
  assert.equal(
    parse(f.calls.find((c) => c.message.includes('private')).message)
      .messages_remaining,
    undefined,
  );
});

test('unauthorized DM authors and channels are ignored; narrator DMs respond without public activation or quiet follow-ups', async (t) => {
  const f = fixture(t);
  f.c.agents.host.role = 'narrator';
  f.c.response.queue.initial_order = [];
  f.send = async () => new Response('next.');
  const bridge = f.create();
  await bridge.start();
  f.ingest('host', '900200', 'unauthorized', '201');
  f.ingest('host', '999', 'unlisted');
  await f.advance(5000);
  assert.equal(f.calls.length, 0);
  f.ingest('host', '900200', 'authorized');
  await f.advance(2000);
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0].message, /authorized/);
  assert.ok(!f.calls[0].message.includes('unauthorized'));
  await f.advance(100000);
  assert.equal(f.calls.length, 1);
  assert.ok(
    bridge.scopes
      .filter((s) => !s.store.conversation)
      .every((s) => s.store.cycle('host').due === null),
  );
});

test('an agent never generates concurrently across chats, while another agent can', async (t) => {
  const f = fixture(t, 2),
    held = gate();
  let active = 0,
    max = 0;
  f.send = async (body) => {
    if (body.ai_id === 'host') {
      active++;
      max = Math.max(max, active);
      if (body.message.includes('hold')) await held.promise;
      active--;
    }
    return new Response('done.');
  };
  const bridge = f.create();
  await bridge.start();
  f.ingest('host', '800', 'hold');
  await f.advance(5000);
  f.ingest('host', '900200', 'private later');
  f.ingest('guest', '901200', 'guest private');
  await f.advance(5000);
  assert.equal(f.calls.filter((c) => c.ai_id === 'host').length, 1);
  assert.equal(f.calls.filter((c) => c.ai_id === 'guest').length, 2); // shared room + own DM
  held.resolve();
  await tick();
  await tick();
  assert.equal(max, 1);
  assert.equal(f.calls.filter((c) => c.ai_id === 'host').length, 2);
});

test('uncertain DM survives restart, blocks other chat generation for that agent, and recovers to the DM only', async (t) => {
  const f = fixture(t);
  let payload;
  f.send = async (body) => {
    payload = body.message;
    throw Error('connection lost');
  };
  const first = f.create();
  await first.start();
  f.ingest('host', '900200', 'private interrupted');
  await f.advance(2000);
  f.ingest('host', '800', 'public waiting');
  await f.advance(5000);
  assert.equal(f.calls.length, 1);
  await first.stop();
  f.send = async () => new Response('done.');
  const second = f.create({
    history: () =>
      Response.json({
        messages: [
          { id: 'u', sender: 'user', timestamp: 1, message: payload },
          {
            id: 'a',
            sender: 'ai',
            timestamp: 2,
            message: 'Recovered private reply',
          },
        ],
        pagination: { hasMore: false, lastTimestamp: 2 },
      }),
  });
  await second.start();
  await f.advance(1000);
  assert.equal(f.conversations.get('host:900200').posts.length, 1);
  assert.equal(
    f.conversations.get('host:900200').posts[0].content,
    'Recovered private reply',
  );
  assert.equal(f.conversations.get('host:800').posts.length, 0);
  assert.equal(f.calls.filter((c) => c.message === payload).length, 1);
  assert.ok(f.calls.some((c) => c.message.includes('public waiting')));
});

test('account request limits are shared across room and DM stores', async (t) => {
  const f = fixture(t);
  f.c.dm_delay_seconds = 0;
  for (const curve of Object.values(f.c.response.curves)) {
    curve.base_seconds = 0;
    curve.max_discount_seconds = 0;
  }
  const bridge = f.create();
  await bridge.start();
  for (let i = 0; i < 12; i++) {
    f.ingest('host', i % 2 ? '900200' : '800', 'message ' + i);
    await tick();
    await tick();
  }
  assert.equal(f.calls.length, 10);
  await f.advance(30000);
  assert.equal(f.calls.length, 12);
});

test('room membership and separate DM users are enforced independently', async (t) => {
  const f = fixture(t, 2);
  f.c.agents.host.channels = ['800'];
  f.c.agents.host.dm_users = ['200', '201'];
  const bridge = f.create();
  await bridge.start();
  f.ingest('host', '801', 'wrong reader');
  f.ingest('guest', '801', 'guest-only room');
  f.ingest('host', '900200', 'first private');
  f.ingest('host', '900201', 'second private', '201');
  await f.advance(5000);
  assert.equal(f.calls.length, 3);
  assert.ok(!f.calls.some((c) => c.message.includes('wrong reader')));
  assert.equal(
    f.calls.find((c) => c.message.includes('guest-only')).ai_id,
    'guest',
  );
  for (const word of ['first private', 'second private']) {
    const call = f.calls.find((c) => c.message.includes(word));
    assert.ok(call);
    assert.ok(
      !call.message.includes(
        word === 'first private' ? 'second private' : 'first private',
      ),
    );
  }
});

test('DMs arriving during channel discovery establish a boundary and are not dropped', async (t) => {
  const f = fixture(t),
    original = f.bots.host.users.createDM;
  f.bots.host.users.createDM = async (user) => {
    const channel = await original(user);
    f.ingest('host', channel.id, 'arrived during startup');
    return channel;
  };
  const bridge = f.create();
  await bridge.start();
  await f.advance(2000);
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0].message, /arrived during startup/);
});

test('wrong DM recipient fails closed before any generation and releases database ownership', async (t) => {
  const f = fixture(t),
    original = f.bots.host.users.createDM;
  f.bots.host.users.createDM = async (user) => {
    const channel = await original(user);
    channel.recipientId = '999';
    return channel;
  };
  const bridge = f.create();
  await assert.rejects(bridge.start());
  assert.equal(f.calls.length, 0);
  assert.ok(f.bots.host.destroyed);
  f.bots.host.users.createDM = async (user) => {
    const channel = await original(user);
    channel.recipientId = user;
    return channel;
  };
  const retry = f.create();
  await retry.start();
});

test('a lost DM posting acknowledgement reconciles its nonce after restart without posting twice', async (t) => {
  const f = fixture(t);
  f.send = async () => new Response('private reply');
  const first = f.create();
  await first.start();
  const dm = f.conversations.get('host:900200');
  dm.channel.send = async (options) => {
    dm.posts.push(options);
    dm.history.push(
      discordMessage('9999', {
        channelId: '900200',
        author: { id: '900', username: 'host' },
        content: options.content,
        nonce: options.nonce,
        inGuild: () => false,
      }),
    );
    throw Error('lost acknowledgement');
  };
  f.ingest('host', '900200', 'private question');
  await f.advance(2000);
  assert.equal(dm.posts.length, 1);
  await first.stop();
  const second = f.create();
  await second.start();
  await f.advance(1000);
  assert.equal(f.calls.length, 1);
  assert.equal(dm.posts.length, 1);
  assert.equal(f.conversations.get('host:800').posts.length, 0);
  assert.equal(
    second.scopes.find((s) => s.store.conversation).store.active('host'),
    undefined,
  );
});

test('removing a registered conversation fails closed rather than abandoning its recovery', async (t) => {
  const f = fixture(t);
  const first = f.create();
  await first.start();
  await first.stop();
  f.c.agents.host.dm_users = [];
  const second = f.create();
  await assert.rejects(second.start(), /removal requires explicit migration/);
  assert.equal(f.calls.length, 0);
});

test('DM-only configuration can later add its first public room without resetting DM state', async (t) => {
  const f = fixture(t);
  f.c.agents.host.channels = [];
  const first = f.create();
  await first.start();
  f.ingest('host', '900200', 'private before joining room');
  await f.advance(2000);
  assert.equal(f.calls.length, 1);
  await first.stop();
  f.c.agents.host.channels = ['800'];
  const second = f.create();
  await second.start();
  f.ingest('host', '800', 'new room');
  await f.advance(5000);
  assert.equal(f.calls.length, 2);
  assert.match(f.calls[1].message, /new room/);
  assert.ok(!f.calls[1].message.includes('private before'));
});

test('a provider cooldown pauses native requests across all chats on the same account', async (t) => {
  const f = fixture(t);
  let first = true;
  f.send = async () => {
    if (first) {
      first = false;
      return new Response('rate limited', {
        status: 429,
        headers: { 'retry-after': '30' },
      });
    }
    return new Response('done.');
  };
  const bridge = f.create();
  await bridge.start();
  f.ingest('host', '800', 'public');
  await f.advance(5000);
  f.ingest('host', '900200', 'private');
  await f.advance(2000);
  assert.equal(f.calls.length, 1);
  await f.advance(27999);
  assert.equal(f.calls.length, 1);
  await f.advance(1);
  assert.equal(f.calls.length, 3);
});
