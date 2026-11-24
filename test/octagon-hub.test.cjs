const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  discordDirectConversation,
  discordHubMessage,
  discordMessageReference,
} = require('../dist/octagon/discord');
const {
  agentParticipant,
  directConversation,
  humanParticipant,
} = require('../dist/octagon/hub');

const binding = {
  agent: 'worker',
  botId: '900',
  channelId: '800',
  userId: '200',
};

test('direct conversations use stable hub-neutral participant identities', () => {
  const conversation = discordDirectConversation(binding);
  assert.deepEqual(conversation, {
    id: 'discord:direct:worker:200',
    kind: 'direct',
    hub: { protocol: 'discord', account: 'worker' },
    participants: [
      {
        id: 'worker',
        kind: 'agent',
        display_name: 'worker',
        address: { protocol: 'discord', id: '900' },
      },
      {
        id: 'discord:user:200',
        kind: 'human',
        display_name: '200',
        address: { protocol: 'discord', id: '200' },
      },
    ],
  });
  assert.throws(() =>
    directConversation(
      { protocol: 'invalid|hub', account: 'worker' },
      agentParticipant('worker'),
      humanParticipant('invalid', '200'),
      '200',
    ),
  );
});

test('Discord events normalize IDs, authors, ordering and deletion references', () => {
  const conversation = discordDirectConversation(binding);
  const event = discordHubMessage(conversation, binding, {
    id: '123',
    channelId: '800',
    authorId: '200',
    speaker: 'Ada',
    content: 'Please inspect the issue.',
    timestamp: 456,
    version: 789,
    isDM: true,
  });
  assert.deepEqual(event, {
    id: 'discord:message:123',
    sequence: '123',
    conversation_id: conversation.id,
    author: {
      id: 'discord:user:200',
      kind: 'human',
      display_name: 'Ada',
      address: { protocol: 'discord', id: '200' },
    },
    text: 'Please inspect the issue.',
    timestamp: 456,
    revision: 789,
    source: { protocol: 'discord', id: '123' },
  });
  assert.deepEqual(discordMessageReference(conversation, '123'), {
    id: event.id,
    sequence: event.sequence,
    conversation_id: conversation.id,
  });

  const own = discordHubMessage(conversation, binding, {
    id: '124',
    channelId: '800',
    authorId: '900',
    speaker: 'Worker Bot',
    content: 'Done.',
    timestamp: 500,
    isDM: true,
  });
  assert.equal(own.author.kind, 'agent');
  assert.equal(own.author.id, 'worker');
  assert.throws(() =>
    discordHubMessage(conversation, binding, {
      id: '125',
      channelId: 'different-channel',
      authorId: '200',
      speaker: 'Ada',
      content: 'Wrong conversation.',
      timestamp: 600,
      isDM: true,
    }),
  );
});

test('the core participant identity cannot be changed by a normalized event', (t) => {
  const { fixture, message } = require('./helpers/octagon.cjs');
  const f = fixture(t);
  assert.throws(() =>
    f.store.observe(
      message('126', 'Forged participant.', {
        author: {
          id: 'host',
          kind: 'human',
          display_name: 'Not the agent',
        },
      }),
    ),
  );
});
