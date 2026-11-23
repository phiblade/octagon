const { test } = require('node:test');
const assert = require('node:assert/strict');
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
    assert.match(batch.payload, /^[^\n]+\n800 @alice\n/);
    assert.match(batch.payload, /0 \| 0$/);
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
