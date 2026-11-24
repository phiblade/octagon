const { test } = require('node:test');
const assert = require('node:assert/strict');
const { checkDiscordDM } = require('../dist/octagon/discord');
const { PermanentFailure } = require('../dist/native/types');
const { fixture } = require('./helpers/octagon.cjs');

test('Discord adapter accepts only the configured bot and DM recipient', async (t) => {
  const f = fixture(t);
  const binding = {
    agent: 'host',
    botId: '900',
    channelId: '800',
    userId: '200',
  };
  const channel = {
    recipientId: '200',
    isTextBased: () => true,
    isDMBased: () => true,
    send: async () => {},
  };
  const client = {
    user: { id: '900' },
    channels: { fetch: async () => channel },
  };
  assert.equal(await checkDiscordDM(f.store, binding, client), channel);

  channel.recipientId = '201';
  await assert.rejects(
    checkDiscordDM(f.store, binding, client),
    (error) => error instanceof PermanentFailure,
  );
  channel.recipientId = '200';
  client.user.id = '901';
  await assert.rejects(
    checkDiscordDM(f.store, binding, client),
    (error) => error instanceof PermanentFailure,
  );
});
