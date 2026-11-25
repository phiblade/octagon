const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parse } = require('yaml');
const {
  assembleDMBatch,
  parseDMResponse,
} = require('../dist/octagon/dm-protocol');

const stored = (id, content, extra = {}) => ({
  bridge_id: 'host',
  id,
  author_id: '200',
  speaker: 'Riley',
  content,
  timestamp: Date.parse('2026-11-23T09:30:00Z'),
  version: 0,
  observed_version: 0,
  offset: 0,
  state: 'pending',
  ...extra,
});

test('DM batches use compact indented YAML without decorative blank lines', () => {
  const result = assembleDMBatch(
    'batch-1',
    '900200',
    'Riley',
    [stored('100', 'Are you around?'), stored('101', 'One\n\nTwo')],
    4000,
    false,
    ['@guest'],
  );
  assert.deepEqual(parse(result.payload), {
    batch: 'batch-1',
    source: { type: 'dm', id: '900200', name: 'Riley' },
    allowed: ['@guest'],
    messages: [
      {
        at: '2026-11-23 09:30Z',
        from: 'Riley',
        text: 'Are you around?',
      },
      {
        at: '2026-11-23 09:30Z',
        from: 'Riley',
        text: 'One\n\nTwo',
      },
    ],
  });
  assert.match(result.payload, /text: \|-\n      Are you around\?/);
  assert.ok(!result.payload.includes('{}'));
  assert.ok(!result.payload.includes('\n\n  - at:'));
  assert.equal(result.members.length, 2);
});

test('DM batches expose only real truncation and continuation metadata', () => {
  const result = assembleDMBatch(
    'batch-2',
    '900200',
    'Riley',
    [stored('100', 'x'.repeat(500))],
    300,
  );
  const value = parse(result.payload);
  assert.ok(result.payload.length <= 300);
  assert.equal(value.messages_remaining, 1);
  assert.deepEqual(value.messages[0].fragment, {
    offset: 0,
    more: true,
  });
  assert.ok(value.messages[0].text.length > 0);
  assert.ok(value.messages[0].text.length < 500);
});

test('DM responses accept transactional action lists and version-1 replies', () => {
  assert.deepEqual(
    parseDMResponse('action: reply\ntext: |-\n  Hello there.\n'),
    { actions: [{ action: 'reply', text: 'Hello there.' }] },
  );
  assert.deepEqual(
    parseDMResponse(`actions:
  - action: reply
    text: Hello there.
  - action: message
    to: '@worker_two'
    text: Please inspect this.
  - action: note
    text: Remember the lantern.
`),
    {
      actions: [
        { action: 'reply', text: 'Hello there.' },
        {
          action: 'message',
          to: '@worker_two',
          text: 'Please inspect this.',
        },
        { action: 'note', text: 'Remember the lantern.' },
      ],
    },
  );
  assert.deepEqual(
    parseDMResponse(
      "actions:\n  - action: message\n    to: '@1064347961309540424'\n    text: Hello.\n",
    ),
    {
      actions: [
        {
          action: 'message',
          to: '@1064347961309540424',
          text: 'Hello.',
        },
      ],
    },
  );
  assert.deepEqual(
    parseDMResponse(
      "actions:\n  - action: message\n    to: '#engineering'\n    text: Broadcast.\n",
    ),
    {
      actions: [
        {
          action: 'message',
          to: '#engineering',
          text: 'Broadcast.',
        },
      ],
    },
  );
  assert.deepEqual(parseDMResponse('actions: []\n'), { actions: [] });
  assert.deepEqual(parseDMResponse('action: ignore\n'), { actions: [] });
});

test('DM responses reject ambiguous or malformed action lists', () => {
  assert.throws(() => parseDMResponse('action: ignore\ntext: nope\n'));
  assert.throws(() => parseDMResponse('action: reply\ntext: ""\n'));
  assert.throws(() =>
    parseDMResponse('action: reply\ntext: hi\nunexpected: true\n'),
  );
  assert.throws(() =>
    parseDMResponse('action: reply\naction: note\ntext: hi\n'),
  );
  assert.throws(() => parseDMResponse('actions:\n  - action: ignore\n'));
  assert.throws(() =>
    parseDMResponse(
      'actions:\n  - action: message\n    to: Bad Alias\n    text: hi\n',
    ),
  );
  assert.throws(() =>
    parseDMResponse(
      'actions:\n  - action: message\n    to: worker_two\n    text: hi\n',
    ),
  );
  assert.throws(() =>
    parseDMResponse(
      'actions:\n  - action: message\n    to: 1064347961309540424\n    text: hi\n',
    ),
  );
  assert.throws(() => parseDMResponse('actions: []\naction: ignore\n'));
});
