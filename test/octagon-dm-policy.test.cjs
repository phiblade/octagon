const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  allowsDiscordDM,
  discordDirectRoute,
  permittedDiscordRecipients,
  registeredAgentForBot,
  startupDiscordDMs,
} = require('../dist/octagon/dm-policy');
const { config } = require('./helpers/octagon.cjs');

test('DM whitelist and blacklist policies compose with blacklist precedence', () => {
  const c = config();
  assert.equal(allowsDiscordDM(c, 'host', '200'), true);
  assert.equal(allowsDiscordDM(c, 'host', '201'), false);

  delete c.agents.host.dm_whitelist;
  c.agents.host.dm_blacklist = ['201'];
  assert.equal(allowsDiscordDM(c, 'host', '200'), true);
  assert.equal(allowsDiscordDM(c, 'host', '201'), false);

  c.agents.host.dm_whitelist = ['200', '201'];
  assert.equal(allowsDiscordDM(c, 'host', '200'), true);
  assert.equal(allowsDiscordDM(c, 'host', '201'), false);
  assert.equal(allowsDiscordDM(c, 'host', '202'), false);
  assert.equal(allowsDiscordDM(c, 'missing', '200'), false);
  assert.equal(allowsDiscordDM(c, 'host', c.agents.host.discord_bot_id), false);
});

test('human recipients union whitelist and admitted users with blacklist veto', () => {
  const c = config(2);
  c.agents.host.dm_blacklist = ['201'];
  assert.deepEqual(
    permittedDiscordRecipients(c, 'host', [
      '201',
      '202',
      c.agents.guest.discord_bot_id,
    ]),
    ['200', '202'],
  );
});

test('startup opens external peers but never asks Discord for a bot-to-bot DM', () => {
  const c = config(2);
  c.agents.host.dm_whitelist = ['200', c.agents.guest.discord_bot_id];
  c.agents.guest.dm_whitelist = [c.agents.host.discord_bot_id];

  assert.equal(
    registeredAgentForBot(c, c.agents.guest.discord_bot_id),
    'guest',
  );
  assert.deepEqual(startupDiscordDMs(c, []), [
    { agent: 'host', userId: '200' },
  ]);
});

test('blacklist-only agents reopen permitted durable DM routes', () => {
  const c = config();
  delete c.agents.host.dm_whitelist;
  c.agents.host.dm_blacklist = ['201'];
  const registered = [
    'discord:direct:host:200',
    'discord:direct:host:201',
    'discord:room:host:202',
    'malformed',
  ];

  assert.deepEqual(startupDiscordDMs(c, registered), [
    { agent: 'host', userId: '200' },
  ]);
  assert.deepEqual(discordDirectRoute('discord:direct:host:200'), {
    agent: 'host',
    userId: '200',
  });
  assert.equal(discordDirectRoute('discord:room:host:200'), undefined);
});

test('durable routes that now identify registered bots are not reopened', () => {
  const c = config(2);
  const peer = c.agents.guest.discord_bot_id;
  c.agents.host.dm_whitelist = [peer];
  c.agents.guest.dm_whitelist = [c.agents.host.discord_bot_id];
  assert.deepEqual(startupDiscordDMs(c, [`discord:direct:host:${peer}`]), []);
});
