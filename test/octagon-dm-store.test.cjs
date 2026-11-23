const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parse } = require('yaml');
const { PermanentFailure } = require('../dist/native/types');
const { RoomStore } = require('../dist/octagon/store');
const { config, message } = require('./helpers/octagon.cjs');

test('DM store rejects other authors and conversation types, freezes source-labelled payload, and has no quiet follow-ups', () => {
  const c = config(1);
  let now = 10000;
  const store = new RoomStore(
    ':memory:',
    c,
    () => now,
    () => 0.5,
    undefined,
    { kind: 'dm', userId: '200' },
  );
  try {
    assert.equal(store.observe(message('100', 'room message')), 'ignored');
    assert.equal(
      store.observe(
        message('101', 'stranger', { isDM: true, authorId: '201' }),
      ),
      'ignored',
    );
    assert.equal(
      store.observe(message('102', 'private message', { isDM: true })),
      'created',
    );
    now = store.cycle('host').due;
    store.setRoomLabel('alice');
    const batch = store.prepare('host');
    assert.deepEqual(parse(batch.payload), {
      batch: batch.id,
      source: { type: 'dm', id: '800', name: 'alice' },
      messages: [
        {
          at: '1970-01-01 00:00Z',
          from: 'Human',
          text: 'private message',
        },
      ],
    });
    store.begin('batches', batch.id);
    store.observe(
      message('102', 'edited private message', { isDM: true, version: 1 }),
    );
    assert.equal(store.prepare('host').payload, batch.payload);
    store.confirmNative(batch.id, { text: 'next.' });
    assert.equal(store.cycle('host').due, null);
  } finally {
    store.close();
  }
});

test('DM reply actions publish text while notes and ignores complete privately', () => {
  const run = (response) => {
    const c = config(1);
    let now = 10000;
    const store = new RoomStore(
      ':memory:',
      c,
      () => now,
      () => 0.5,
      undefined,
      { kind: 'dm', userId: '200' },
    );
    store.observe(message('102', 'private message', { isDM: true }));
    now = store.cycle('host').due;
    store.setRoomLabel('alice');
    const batch = store.prepare('host');
    store.begin('batches', batch.id);
    store.confirmNative(batch.id, { text: response });
    return { store, batch };
  };

  const reply = run('action: reply\ntext: |-\n  Hello privately.\n');
  try {
    assert.equal(reply.store.exchange(reply.batch.id).response_action, 'reply');
    assert.equal(
      reply.store.nextChunk(reply.batch.id).content,
      'Hello privately.',
    );
    assert.deepEqual(reply.store.privateNotes('host'), []);
  } finally {
    reply.store.close();
  }

  const note = run('action: note\ntext: |-\n  Ask about the lantern.\n');
  try {
    assert.equal(note.store.exchange(note.batch.id).complete, true);
    assert.equal(note.store.nextChunk(note.batch.id), undefined);
    assert.deepEqual(note.store.privateNotes('host'), [
      {
        id: note.batch.id,
        agent: 'host',
        text: 'Ask about the lantern.',
        created_at: 15000,
      },
    ]);
  } finally {
    note.store.close();
  }

  const ignore = run('action: ignore\n');
  try {
    assert.equal(ignore.store.exchange(ignore.batch.id).complete, true);
    assert.equal(ignore.store.nextChunk(ignore.batch.id), undefined);
    assert.deepEqual(ignore.store.privateNotes('host'), []);
  } finally {
    ignore.store.close();
  }
});

test('OpenAI DMs fail closed on malformed responses while Kindroid remains compatible', () => {
  const c = config(1);
  c.accounts.primary.provider = 'openai';
  let now = 10000;
  const store = new RoomStore(
    ':memory:',
    c,
    () => now,
    () => 0.5,
    undefined,
    { kind: 'dm', userId: '200' },
  );
  try {
    store.observe(message('102', 'private message', { isDM: true }));
    now = store.cycle('host').due;
    const batch = store.prepare('host');
    store.begin('batches', batch.id);
    assert.throws(
      () => store.confirmNative(batch.id, { text: 'raw reply' }),
      (error) => error instanceof PermanentFailure,
    );
    assert.equal(store.exchange(batch.id).state, 'in_flight');
  } finally {
    store.close();
  }
});

test('structured DM actions automatically drain input that exceeded one batch', () => {
  const c = config(1);
  c.delivery.max_chars = 300;
  let now = 10000;
  const store = new RoomStore(
    ':memory:',
    c,
    () => now,
    () => 0.5,
    undefined,
    { kind: 'dm', userId: '200' },
  );
  try {
    store.observe(message('102', 'x'.repeat(500), { isDM: true }));
    now = store.cycle('host').due;
    const first = store.prepare('host');
    assert.equal(parse(first.payload).messages_remaining, 1);
    store.begin('batches', first.id);
    store.confirmNative(first.id, { text: 'action: ignore\n' });
    assert.equal(store.cycle('host').due, now);
    const second = store.prepare('host');
    assert.ok(second);
    assert.ok(parse(second.payload).messages[0].fragment.offset > 0);
  } finally {
    store.close();
  }
});
