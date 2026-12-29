const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  checkDiscordDM,
  createDiscordStatusTransport,
  discordStatusPresence,
} = require('../dist/octagon/discord');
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

test('Discord maps semantic agent status to presence and bounded activity text', () => {
  assert.deepEqual(
    discordStatusPresence({
      phase: 'working',
      detail: 'Inspecting issue 42',
      since: 0,
    }),
    {
      status: 'dnd',
      activities: [
        {
          type: 4,
          name: 'Working: Inspecting issue 42',
          state: 'Working: Inspecting issue 42',
        },
      ],
    },
  );
  const presence = discordStatusPresence({
    phase: 'blocked',
    detail: `line one\n${'x'.repeat(200)}`,
    since: 0,
  });
  assert.equal(presence.status, 'idle');
  assert.equal(presence.activities[0].name.includes('\n'), false);
  assert.equal([...presence.activities[0].name].length, 128);
});

test('Discord caches status while disconnected and reapplies it after reconnect', () => {
  let ready = false;
  const calls = [];
  const client = {
    isReady: () => ready,
    user: { setPresence: (presence) => calls.push(presence) },
  };
  const transport = createDiscordStatusTransport({ apple: client });
  transport.set('apple', { phase: 'working', since: 1 });
  assert.equal(calls.length, 0);

  ready = true;
  transport.refresh('apple');
  assert.equal(calls.length, 1);
  transport.set('apple', { phase: 'working', since: 2 });
  assert.equal(calls.length, 1);
  transport.refresh('apple');
  assert.equal(calls.length, 2);
});
