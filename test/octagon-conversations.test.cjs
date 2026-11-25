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
  assert.deepEqual(bridge.scopes[0].store.agentMessageTargets('host'), ['200']);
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
            ? "actions:\n  - action: message\n    to: guest\n    text: Please inspect issue 42.\n  - action: message\n    to: '200'\n    text: I delegated the issue.\n"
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
    assert.deepEqual(parse(requests[0].message).allowed_recipients, [
      '200',
      'guest',
    ]);
    assert.deepEqual(parse(requests[1].message).allowed_recipients, ['host']);
    assert.deepEqual(sent, ['I delegated the issue.']);
    assert.deepEqual(host.createDMCalls, ['200']);
    assert.deepEqual(guest.createDMCalls, []);
  } finally {
    await bridge.stop();
  }
});
