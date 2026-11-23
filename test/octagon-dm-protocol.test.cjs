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
  );
  assert.deepEqual(parse(result.payload), {
    batch: 'batch-1',
    source: { type: 'dm', id: '900200', name: 'Riley' },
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

test('DM responses accept reply, note and ignore and reject ambiguous output', () => {
  assert.deepEqual(
    parseDMResponse('action: reply\ntext: |-\n  Hello there.\n'),
    { action: 'reply', text: 'Hello there.' },
  );
  assert.deepEqual(
    parseDMResponse('action: note\ntext: |-\n  Ask about the lantern.\n'),
    { action: 'note', text: 'Ask about the lantern.' },
  );
  assert.deepEqual(parseDMResponse('action: ignore\n'), { action: 'ignore' });
  assert.throws(() => parseDMResponse('action: ignore\ntext: nope\n'));
  assert.throws(() => parseDMResponse('action: reply\ntext: ""\n'));
  assert.throws(() =>
    parseDMResponse('action: reply\ntext: hi\nunexpected: true\n'),
  );
  assert.throws(() =>
    parseDMResponse('action: reply\naction: note\ntext: hi\n'),
  );
});
