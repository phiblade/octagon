const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ConversationIngestion } = require('../dist/octagon/ingestion');
const { fixture, message } = require('./helpers/octagon.cjs');

test('generic ingestion recovers and deletes by canonical message references', async (t) => {
  const f = fixture(t);
  let history = [];
  let fetches = 0;
  const intake = new ConversationIngestion(f.store, {
    async fetch() {
      fetches++;
      return history;
    },
  });

  await intake.ready();
  assert.equal(fetches, 0);
  intake.create(message('100', 'first'));
  assert.equal(f.store.counts('host').pending, 1);

  intake.disconnect();
  history = [message('101', 'missed'), message('100', 'first')];
  await intake.ready();
  assert.equal(fetches, 1);
  assert.equal(f.store.state().cursor, '101');
  assert.equal(f.store.counts('host').pending, 2);

  intake.delete([
    {
      id: 'test:message:101',
      sequence: '101',
      conversation_id: 'test:direct:host:200',
    },
  ]);
  assert.equal(f.store.counts('host').pending, 1);
  await intake.stop();
});
