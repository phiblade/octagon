const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setImmediate: waitForImmediate } = require('node:timers/promises');
const { Events } = require('discord.js');
const { createConversationBridge } = require('../dist/octagon/conversations');
const { config } = require('./helpers/octagon.cjs');

class FakeDiscordClient extends EventEmitter {
  constructor(channel) {
    super();
    this.ready = false;
    this.createDMCalls = [];
    this.user = {
      id: '900',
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
  await waitForImmediate();
  await bridge.stop();
});
