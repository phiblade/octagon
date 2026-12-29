const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setImmediate: waitForImmediate } = require('node:timers/promises');
const { Events } = require('discord.js');
const { parse } = require('yaml');
const { createConversationBridge } = require('../dist/octagon/conversations');
const { FakeClock } = require('../dist/native/fakes');
const { config } = require('./helpers/octagon.cjs');

class FakeDiscordClient extends EventEmitter {
  constructor(channel, botId = '900') {
    super();
    this.ready = false;
    this.createDMCalls = [];
    this.user = {
      id: botId,
      setPresence: () => {},
    };
    this.users = {
      createDM: async (userId) => {
        this.createDMCalls.push(userId);
        return channel;
      },
    };
    this.channels = {
      fetch: async (channelId) =>
        channelId === channel.id ? channel : undefined,
    };
  }

  async login() {
    this.ready = true;
  }

  isReady() {
    return this.ready;
  }

  async destroy() {
    this.ready = false;
  }
}

function discordMessage(userId, channelId, id) {
  return {
    id,
    channelId,
    author: {
      id: userId,
      username: `user-${userId}`,
      globalName: null,
    },
    member: null,
    content: 'hello',
    embeds: [],
    createdTimestamp: 1,
    editedTimestamp: null,
    nonce: null,
    partial: false,
    inGuild: () => false,
  };
}

test('blacklist-only agents discover permitted inbound DMs without opening them at startup', async () => {
  const c = config();
  c.database_path = ':memory:';
  delete c.agents.host.dm_whitelist;
  c.agents.host.dm_blacklist = ['201'];
  const channel = {
    id: '700',
    recipientId: '200',
    recipient: { username: 'allowed-user' },
    messages: { fetch: async () => new Map() },
    isTextBased: () => true,
    isDMBased: () => true,
    isThread: () => false,
    send: async () => {
      throw new Error('No reply expected');
    },
  };
  const client = new FakeDiscordClient(channel);
  const bridge = createConversationBridge(
    c,
    {
      KINDROID_API_KEY: 'kindroid-test-key',
      HOST_DISCORD_BOT_TOKEN: 'discord-test-token',
    },
    { clients: { host: client }, log: () => {} },
  );

  await bridge.start();
  assert.deepEqual(client.createDMCalls, []);
  assert.equal(bridge.scopes.length, 0);

  client.emit(Events.MessageCreate, discordMessage('201', '701', '1001'));
  assert.equal(bridge.scopes.length, 0);

  client.emit(Events.MessageCreate, discordMessage('200', '700', '1002'));
  assert.equal(bridge.scopes.length, 1);
  assert.equal(bridge.scopes[0].key, 'discord:direct:host:200');
  assert.deepEqual(bridge.scopes[0].store.agentMessageTargets('host'), [
    '@200',
  ]);
  await waitForImmediate();
  await bridge.stop();
});

test('agent outbox messages route internally without Discord bot DMs', async () => {
  const c = config(2);
  c.database_path = ':memory:';
  c.agents.host.dm_whitelist = ['200'];
  c.agents.guest.dm_whitelist = [c.agents.host.discord_bot_id];
  const sent = [];
  const channel = {
    id: '700',
    recipientId: '200',
    recipient: { username: 'allowed-user' },
    messages: { fetch: async () => new Map() },
    isTextBased: () => true,
    isDMBased: () => true,
    isThread: () => false,
    send: async ({ content, nonce }) => {
      sent.push(content);
      return {
        id: String(2000 + sent.length),
        channelId: '700',
        author: {
          id: '900',
          username: 'host',
          globalName: null,
        },
        member: null,
        content,
        embeds: [],
        createdTimestamp: 1,
        editedTimestamp: null,
        nonce,
        inGuild: () => false,
      };
    },
  };
  const host = new FakeDiscordClient(channel, '900');
  const guest = new FakeDiscordClient(
    { ...channel, id: 'unused', recipientId: '900' },
    '901',
  );
  const clock = new FakeClock();
  const requests = [];
  const bridge = createConversationBridge(
    c,
    {
      KINDROID_API_KEY: 'kindroid-test-key',
      HOST_DISCORD_BOT_TOKEN: 'host-discord-token',
      GUEST_DISCORD_BOT_TOKEN: 'guest-discord-token',
    },
    {
      clients: { host, guest },
      clock,
      log: () => {},
      fetch: async (_url, init) => {
        const body = JSON.parse(init.body);
        requests.push(body);
        return new Response(
          body.ai_id === 'host'
            ? "actions:\n  - action: message\n    to: '@guest'\n    text: Please inspect issue 42.\n  - action: message\n    to: '@200'\n    text: I delegated the issue.\n"
            : 'actions:\n  - action: reply\n    text: I am on it.\n',
        );
      },
    },
  );

  try {
    await bridge.start();
    host.emit(Events.MessageCreate, discordMessage('200', '700', '1002'));
    clock.advance(2000);
    await Promise.all(bridge.scopes.map((scope) => scope.runtime.settled()));
    const internal = bridge.scopes.find(
      (scope) => scope.key === 'octagon:direct:guest:host',
    );
    assert.ok(internal);
    assert.equal(internal.store.counts('guest').pending, 1);
    assert.equal(internal.store.nextDue('guest'), 4000);
    assert.equal(requests.length, 1);
    clock.advance(2000);
    await Promise.all(bridge.scopes.map((scope) => scope.runtime.settled()));
    const reciprocal = bridge.scopes.find(
      (scope) => scope.key === 'octagon:direct:host:guest',
    );
    assert.ok(reciprocal);
    assert.equal(reciprocal.store.counts('host').pending, 1);
    assert.equal(reciprocal.store.nextDue('host'), 6000);
    assert.equal(requests.length, 2);
    assert.deepEqual(parse(requests[0].message).allowed, ['@200', '@guest']);
    assert.deepEqual(parse(requests[1].message).allowed, ['@host']);
    assert.deepEqual(sent, ['I delegated the issue.']);
    assert.deepEqual(host.createDMCalls, ['200']);
    assert.deepEqual(guest.createDMCalls, []);
  } finally {
    await bridge.stop();
  }
});

test('configured rooms batch messages and wake participants', async () => {
  const c = config();
  c.database_path = ':memory:';
  delete c.agents.host.dm_whitelist;
  c.agents.host.dm_blacklist = [];
  c.rooms.engineering = {
    protocol: 'discord',
    server_id: '700',
    room_id: '701',
    agent_whitelist: ['host'],
  };
  const sent = [];
  const channel = {
    id: '701',
    guildId: '700',
    name: 'engineering',
    messages: { fetch: async () => new Map() },
    isTextBased: () => true,
    isDMBased: () => false,
    isThread: () => false,
    permissionsFor: () => ({ has: () => true }),
    send: async ({ content, nonce }) => {
      sent.push(content);
      return {
        id: String(3000 + sent.length),
        channelId: '701',
        guildId: '700',
        author: {
          id: '900',
          username: 'host',
          globalName: null,
        },
        member: null,
        content,
        embeds: [],
        mentions: { users: new Map() },
        createdTimestamp: 1,
        editedTimestamp: null,
        nonce,
        inGuild: () => true,
      };
    },
  };
  const client = new FakeDiscordClient(channel, '900');
  const clock = new FakeClock();
  const requests = [];
  const bridge = createConversationBridge(
    c,
    {
      KINDROID_API_KEY: 'kindroid-test-key',
      HOST_DISCORD_BOT_TOKEN: 'discord-test-token',
    },
    {
      clients: { host: client },
      clock,
      log: () => {},
      fetch: async (_url, init) => {
        const body = JSON.parse(init.body);
        requests.push(body);
        return new Response('actions:\n  - action: reply\n    text: Seen.\n');
      },
    },
  );
  const roomMessage = (id, mentioned = false) => ({
    id,
    channelId: '701',
    guildId: '700',
    author: {
      id: '200',
      username: 'human',
      globalName: null,
    },
    member: null,
    content: mentioned ? '<@900> please inspect this' : 'General update',
    embeds: [],
    mentions: {
      users: mentioned ? new Map([['900', { id: '900' }]]) : new Map(),
    },
    createdTimestamp: 1,
    editedTimestamp: null,
    nonce: null,
    partial: false,
    inGuild: () => true,
  });

  try {
    await bridge.start();
    const room = bridge.scopes.find(
      (scope) => scope.key === 'discord:room:engineering:701',
    );
    assert.ok(room);

    client.emit(Events.MessageCreate, roomMessage('1001'));
    assert.equal(room.store.counts('host').pending, 1);
    assert.equal(room.store.nextDue('host'), 2000);

    client.emit(Events.MessageCreate, roomMessage('1002', true));
    assert.equal(room.store.nextDue('host'), 2000);
    clock.advance(2000);
    await Promise.all(bridge.scopes.map((scope) => scope.runtime.settled()));

    assert.equal(requests.length, 1);
    const payload = parse(requests[0].message);
    assert.equal(payload.source.type, 'room');
    assert.deepEqual(
      payload.messages.map((message) => message.text),
      ['General update', '<@900> please inspect this'],
    );
    assert.deepEqual(payload.allowed, ['#701', '#engineering']);
    assert.deepEqual(sent, ['Seen.']);
  } finally {
    await bridge.stop();
  }
});

test('room events from any member bot reach every agent once', async () => {
  const c = config(2);
  c.database_path = ':memory:';
  for (const agent of Object.values(c.agents)) {
    delete agent.dm_whitelist;
    agent.dm_blacklist = [];
  }
  c.rooms.engineering = {
    protocol: 'discord',
    server_id: '700',
    room_id: '701',
    agent_blacklist: [],
  };
  const channel = {
    id: '701',
    guildId: '700',
    name: 'engineering',
    messages: { fetch: async () => new Map() },
    send: async () => {
      throw new Error('No room reply expected');
    },
    isTextBased: () => true,
    isDMBased: () => false,
    isThread: () => false,
    permissionsFor: () => ({ has: () => true }),
  };
  const host = new FakeDiscordClient(channel, '900');
  const guest = new FakeDiscordClient(channel, '901');
  const clock = new FakeClock();
  const requests = [];
  const bridge = createConversationBridge(
    c,
    {
      KINDROID_API_KEY: 'kindroid-test-key',
      HOST_DISCORD_BOT_TOKEN: 'host-discord-token',
      GUEST_DISCORD_BOT_TOKEN: 'guest-discord-token',
    },
    {
      clients: { host, guest },
      clock,
      log: () => {},
      fetch: async (_url, init) => {
        requests.push(JSON.parse(init.body));
        return new Response('actions: []\n');
      },
    },
  );
  const event = (id) => ({
    id,
    channelId: '701',
    guildId: '700',
    author: { id: '200', username: 'human', globalName: null },
    member: null,
    content: id === '1001' ? 'First update' : 'Second update',
    embeds: [],
    mentions: { users: new Map() },
    createdTimestamp: 1,
    editedTimestamp: null,
    nonce: null,
    partial: false,
    inGuild: () => true,
  });

  try {
    await bridge.start();
    const room = bridge.scopes.find(
      (scope) => scope.key === 'discord:room:engineering:701',
    );
    assert.ok(room);
    host.emit(Events.MessageCreate, event('1001'));
    guest.emit(Events.MessageCreate, event('1001'));
    host.emit(Events.MessageCreate, event('1002'));
    assert.equal(room.store.counts('host').pending, 2);
    assert.equal(room.store.counts('guest').pending, 2);
    assert.equal(room.store.nextDue('host'), 2000);
    assert.equal(room.store.nextDue('guest'), 2000);

    clock.advance(2000);
    await Promise.all(bridge.scopes.map((scope) => scope.runtime.settled()));
    assert.equal(requests.length, 2);
    for (const request of requests) {
      const payload = parse(request.message);
      assert.equal(payload.source.type, 'room');
      assert.deepEqual(
        payload.messages.map((message) => message.text),
        ['First update', 'Second update'],
      );
    }
  } finally {
    await bridge.stop();
  }
});
