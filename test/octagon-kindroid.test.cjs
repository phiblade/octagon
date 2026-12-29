const { test } = require('node:test');
const assert = require('node:assert/strict');
const { OctagonKindroid } = require('../dist/octagon/kindroid');
const { PermanentFailure } = require('../dist/native/types');
const { fixture } = require('./helpers/octagon.cjs');

const batch = {
  id: 'batch-1',
  bridge_id: 'host',
  payload: 'source:\n  type: dm\nmessages:\n  - text: Hello\n',
};

test('Kindroid adapter routes the normalized payload to its configured target', async (t) => {
  const f = fixture(t);
  let request;
  const api = new OctagonKindroid(f.store, 'host', 'kn-private', {
    fetch: async (url, init) => {
      request = { url, init };
      return new Response('action: ignore\n');
    },
  });
  assert.deepEqual(await api.send('host', batch), { text: 'action: ignore\n' });
  assert.equal(request.url, 'https://api.kindroid.ai/v1/send-message');
  assert.equal(request.init.headers.Authorization, 'Bearer kn-private');
  assert.deepEqual(JSON.parse(request.init.body), {
    ai_id: 'host',
    message: batch.payload,
    stream: false,
  });
  await assert.rejects(
    api.send('wrong-target', batch),
    (error) => error instanceof PermanentFailure,
  );
});
