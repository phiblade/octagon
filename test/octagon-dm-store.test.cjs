const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parse } = require('yaml');
const { PermanentFailure } = require('../dist/native/types');
const { ConversationStore } = require('../dist/octagon/store');
const { config, fixture, message, ready } = require('./helpers/octagon.cjs');

test('DM store accepts only its allowlisted conversation and freezes prepared input', (t) => {
  const f = fixture(t);
  assert.equal(
    f.store.observe(message('100', 'public', { isDM: false })),
    'ignored',
  );
  assert.equal(
    f.store.observe(message('101', 'stranger', { authorId: '201' })),
    'ignored',
  );
  assert.equal(f.store.observe(message('102', 'private')), 'created');
  f.store.setConversationLabel('alice');
  const batch = ready(f);
  assert.deepEqual(parse(batch.payload), {
    batch: batch.id,
    source: { type: 'dm', id: '800', name: 'alice' },
    messages: [
      {
        at: '1970-01-01 00:00Z',
        from: 'Human',
        text: 'private',
      },
    ],
  });
  f.store.begin('batches', batch.id);
  f.store.observe(message('102', 'edited', { version: 1 }));
  assert.equal(f.store.prepare('host').payload, batch.payload);
});

test('reply publishes while note and ignore complete without Discord output', (t) => {
  const run = (id, response) => {
    const f = fixture(t);
    f.store.observe(message(id, 'private'));
    const batch = ready(f);
    f.store.begin('batches', batch.id);
    f.store.confirmNative(batch.id, { text: response });
    return { f, batch };
  };

  const reply = run('100', 'action: reply\ntext: Hello privately.\n');
  assert.equal(
    reply.f.store.nextChunk(reply.batch.id).content,
    'Hello privately.',
  );

  const note = run('101', 'action: note\ntext: Remember the lantern.\n');
  assert.equal(note.f.store.nextChunk(note.batch.id), undefined);
  assert.equal(
    note.f.store.privateNotes('host')[0].text,
    'Remember the lantern.',
  );

  const ignore = run('102', 'action: ignore\n');
  assert.equal(ignore.f.store.nextChunk(ignore.batch.id), undefined);
  assert.equal(ignore.f.store.exchange(ignore.batch.id).complete, true);
});

test('OpenAI fails closed on malformed actions while Kindroid keeps raw-reply compatibility', () => {
  const c = config();
  c.accounts.openai = {
    provider: 'openai',
    api_key_env: 'OPENAI_API_KEY',
  };
  c.agents.host.account = 'openai';
  let now = 2000;
  const store = new ConversationStore(':memory:', c, () => now, undefined, {
    kind: 'dm',
    userId: '200',
  });
  try {
    store.observe(message());
    now = store.schedule('host').due;
    const batch = store.prepare('host');
    store.begin('batches', batch.id);
    assert.throws(
      () => store.confirmNative(batch.id, { text: 'raw reply' }),
      (error) => error instanceof PermanentFailure,
    );
  } finally {
    store.close();
  }
});

test('durable DM progress resumes after restart without replaying completed input', (t) => {
  const f = fixture(t);
  f.store.observe(message());
  const batch = ready(f);
  f.store.begin('batches', batch.id);
  f.store.confirmNative(batch.id, { text: 'action: ignore\n' });
  assert.equal(f.store.counts('host').pending, 0);
  f.reopen();
  assert.equal(f.store.counts('host').pending, 0);
  assert.equal(f.store.nextDue('host'), null);
});

test('oversized input drains through consecutive structured actions', (t) => {
  const c = config();
  c.delivery.max_chars = 300;
  const f = fixture(t, c);
  f.store.observe(message('100', 'x'.repeat(500)));
  const first = ready(f);
  assert.equal(parse(first.payload).messages_remaining, 1);
  f.store.begin('batches', first.id);
  f.store.confirmNative(first.id, { text: 'action: ignore\n' });
  const second = f.store.prepare('host');
  assert.ok(parse(second.payload).messages[0].fragment.offset > 0);
});
