const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { parse } = require('yaml');
const {
  agentParticipant,
  humanParticipant,
  roomConversation,
} = require('../dist/octagon/hub');
const {
  discordRoomConversation,
  discordRoomHubMessage,
} = require('../dist/octagon/discord-room');
const {
  allowsRoom,
  permittedRoomTargets,
  resolveRoom,
  roomParticipants,
} = require('../dist/octagon/room-policy');
const { ConversationStore } = require('../dist/octagon/store');
const { config } = require('./helpers/octagon.cjs');

function configured() {
  const c = config(2);
  c.rooms.engineering = {
    protocol: 'discord',
    server_id: '700',
    room_id: '701',
    agent_whitelist: ['host', 'guest'],
  };
  return c;
}

test('room policy exposes stable aliases and native IDs', () => {
  const c = configured();
  assert.equal(allowsRoom(c, 'engineering', 'host'), true);
  assert.deepEqual(roomParticipants(c, 'engineering'), ['guest', 'host']);
  assert.equal(resolveRoom(c, 'engineering'), 'engineering');
  assert.equal(resolveRoom(c, '701'), 'engineering');
  assert.deepEqual(permittedRoomTargets(c, 'host'), ['#701', '#engineering']);
  c.rooms.engineering.agent_blacklist = ['guest'];
  assert.equal(allowsRoom(c, 'engineering', 'guest'), false);
});

test('Discord room messages wake every participant except their author', () => {
  const binding = {
    room: 'engineering',
    serverId: '700',
    channelId: '701',
    agents: {
      host: { botId: '900' },
      guest: { botId: '901' },
    },
  };
  const conversation = discordRoomConversation(binding);
  const message = discordRoomHubMessage(conversation, binding, {
    id: '1000',
    channelId: '701',
    serverId: '700',
    authorId: '200',
    speaker: 'Human',
    content: '<@900> please inspect this',
    timestamp: 1,
    isDM: false,
    mentionedUserIds: ['900'],
  });
  assert.equal(message.author.kind, 'human');
  assert.deepEqual(message.wake_agents, ['guest', 'host']);

  const agent = discordRoomHubMessage(conversation, binding, {
    id: '1001',
    channelId: '701',
    serverId: '700',
    authorId: '901',
    speaker: 'Guest',
    content: 'status update',
    timestamp: 2,
    isDM: false,
    mentionedUserIds: [],
  });
  assert.equal(agent.author.id, 'guest');
  assert.deepEqual(agent.wake_agents, ['host']);
});

test('a new room agent joins without resetting existing room history', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'octagon-room-join-'));
  const path = join(dir, 'octagon.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binding = (c) => ({
    room: 'engineering',
    serverId: '700',
    channelId: '701',
    agents: Object.fromEntries(
      Object.entries(c.agents).map(([id, agent]) => [
        id,
        { botId: agent.discord_bot_id },
      ]),
    ),
  });
  const event = (conversation, sequence) => ({
    id: `discord:message:${sequence}`,
    sequence,
    conversation_id: conversation.id,
    author: humanParticipant('discord', '200', 'Human'),
    text: `Message ${sequence}`,
    timestamp: Number(sequence),
    revision: 0,
    source: { protocol: 'discord', id: sequence },
  });
  const before = configured();
  before.rooms.engineering = {
    protocol: 'discord',
    server_id: '700',
    room_id: '701',
    agent_blacklist: [],
  };
  const original = discordRoomConversation(binding(before));
  let store = new ConversationStore(path, before, () => 0, undefined, original);
  assert.equal(store.observe(event(original, '1000')), 'created');
  store.close();

  const after = config(3);
  after.rooms.engineering = before.rooms.engineering;
  const expanded = discordRoomConversation(binding(after));
  store = new ConversationStore(path, after, () => 0, undefined, expanded);
  assert.equal(store.pending('visitor').length, 0);
  assert.equal(store.observe(event(expanded, '1001')), 'created');
  assert.deepEqual(
    store.pending('visitor').map((message) => message.content),
    ['Message 1001'],
  );
  store.close();

  const changed = binding(after);
  changed.agents.host.botId = '999';
  assert.throws(
    () =>
      new ConversationStore(
        path,
        after,
        () => 0,
        undefined,
        discordRoomConversation(changed),
      ),
    /Conversation identity changed in discord:room:engineering:701/,
  );
});

test('room messages batch for every participating agent', () => {
  const c = configured();
  let now = 0;
  const conversation = roomConversation(
    { protocol: 'discord', account: 'engineering' },
    'engineering',
    [
      agentParticipant('host', 'host', { protocol: 'discord', id: '900' }),
      agentParticipant('guest', 'guest', { protocol: 'discord', id: '901' }),
    ],
    '701',
  );
  const store = new ConversationStore(
    ':memory:',
    c,
    () => now,
    undefined,
    conversation,
    {
      messageRecipients: () => ['#701', '#engineering'],
      resolveMessageTarget: (_from, to) =>
        ['#701', '#engineering'].includes(to)
          ? { type: 'room', room: 'engineering' }
          : undefined,
    },
  );
  try {
    store.observe({
      id: 'discord:message:1000',
      sequence: '1000',
      conversation_id: conversation.id,
      author: humanParticipant('discord', '200', 'Human'),
      text: 'General announcement',
      timestamp: 0,
      revision: 0,
      wake_agents: ['host', 'guest'],
      source: { protocol: 'discord', id: '1000' },
    });
    assert.equal(store.counts('host').pending, 1);
    assert.equal(store.counts('guest').pending, 1);
    assert.equal(store.nextDue('host'), 2000);
    assert.equal(store.nextDue('guest'), 2000);

    store.observe({
      id: 'discord:message:1001',
      sequence: '1001',
      conversation_id: conversation.id,
      author: humanParticipant('discord', '200', 'Human'),
      text: '<@900> please inspect this',
      timestamp: 1,
      revision: 0,
      wake_agents: ['host', 'guest'],
      source: { protocol: 'discord', id: '1001' },
    });
    assert.equal(store.nextDue('guest'), 2000);
    assert.equal(store.nextDue('host'), 2000);
    now = 2000;
    const batch = store.prepare('host');
    const payload = parse(batch.payload);
    assert.equal(payload.source.type, 'room');
    assert.equal(payload.source.name, 'engineering');
    assert.deepEqual(payload.allowed, ['#701', '#engineering']);
    assert.equal(payload.messages.length, 2);

    store.begin('batches', batch.id);
    store.confirmAgent(batch.id, {
      text: "actions:\n  - action: message\n    to: '#engineering'\n    text: Broadcast.\n",
    });
    assert.deepEqual(store.nextPublication(batch.id).destination, {
      type: 'room',
      room: 'engineering',
    });

    const guestBatch = store.prepare('guest');
    store.begin('batches', guestBatch.id);
    now = 2500;
    store.observe({
      id: 'discord:message:1002',
      sequence: '1002',
      conversation_id: conversation.id,
      author: humanParticipant('discord', '200', 'Human'),
      text: 'Update while guest is working',
      timestamp: now,
      revision: 0,
      wake_agents: ['host', 'guest'],
      source: { protocol: 'discord', id: '1002' },
    });
    store.confirmAgent(guestBatch.id, { text: 'actions: []\n' });
    assert.equal(store.nextDue('guest'), 4500);
    now = 4500;
    assert.deepEqual(
      parse(store.prepare('guest').payload).messages.map(
        (message) => message.text,
      ),
      ['Update while guest is working'],
    );
  } finally {
    store.close();
  }
});

test('a bot echo observed before its nonce is acknowledged is not sent back to it', () => {
  const c = configured();
  const conversation = discordRoomConversation({
    room: 'engineering',
    serverId: '700',
    channelId: '701',
    agents: { host: { botId: '900' }, guest: { botId: '901' } },
  });
  const store = new ConversationStore(
    ':memory:',
    c,
    () => 0,
    undefined,
    conversation,
  );
  try {
    store.expectOwnMessage('guest-nonce', 'guest');
    const event = {
      id: 'discord:message:1000',
      sequence: '1000',
      conversation_id: conversation.id,
      author: agentParticipant('guest', 'Guest', {
        protocol: 'discord',
        id: '901',
      }),
      text: 'Team update',
      timestamp: 0,
      revision: 0,
      wake_agents: ['host'],
      source: { protocol: 'discord', id: '1000' },
    };
    store.observe(event);
    assert.equal(store.counts('guest').pending, 1);
    store.observe({ ...event, nonce: 'guest-nonce' });
    assert.equal(store.counts('guest').pending, 0);
    assert.equal(store.counts('host').pending, 1);
  } finally {
    store.close();
  }
});
