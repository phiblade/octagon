const { test } = require('node:test');
const assert = require('node:assert/strict');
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
  assert.deepEqual(permittedRoomTargets(c, 'host'), [
    '#701',
    '#engineering',
  ]);
  c.rooms.engineering.agent_blacklist = ['guest'];
  assert.equal(allowsRoom(c, 'engineering', 'guest'), false);
});

test('Discord room messages map bot mentions to explicit wake targets', () => {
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
  assert.deepEqual(message.wake_agents, ['host']);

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
  assert.deepEqual(agent.wake_agents, []);
});

test('passive room messages remain unread until an agent is mentioned', () => {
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
      wake_agents: [],
      source: { protocol: 'discord', id: '1000' },
    });
    assert.equal(store.counts('host').pending, 1);
    assert.equal(store.counts('guest').pending, 1);
    assert.equal(store.nextDue('host'), null);
    assert.equal(store.nextDue('guest'), null);

    store.observe({
      id: 'discord:message:1001',
      sequence: '1001',
      conversation_id: conversation.id,
      author: humanParticipant('discord', '200', 'Human'),
      text: '<@900> please inspect this',
      timestamp: 1,
      revision: 0,
      wake_agents: ['host'],
      source: { protocol: 'discord', id: '1001' },
    });
    assert.equal(store.nextDue('guest'), null);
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
  } finally {
    store.close();
  }
});
