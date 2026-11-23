const { test } = require('node:test');
const assert = require('node:assert/strict');
const { OctagonKindroid } = require('../dist/octagon/kindroid');
const { OctagonRoom } = require('../dist/octagon/runtime');
const {
  config,
  fixture,
  message,
  ready,
  transports,
} = require('./helpers/octagon.cjs');
const { tick } = require('./helpers/octagon-discord.cjs');

const history = (id, sender, text, timestamp) => ({
  id,
  sender,
  sender_type: sender === 'user' ? 'user' : 'ai',
  message: text,
  timestamp,
});
const page = (messages, hasMore = false) =>
  Response.json({
    messages,
    pagination: { hasMore, lastTimestamp: messages.at(-1)?.timestamp ?? null },
  });

function wire(f, fetch, options = {}) {
  const apis = transports(f.c, f.clock);
  for (const [id, k] of Object.entries(f.c.agents))
    apis[id].agent = new OctagonKindroid(f.store, id, 'kn-' + k.account, {
      now: () => f.clock.now(),
      fetch,
      ...options,
    });
  return apis;
}

function uncertain(f) {
  const op = ready(f);
  f.store.begin('batches', op.id);
  f.store.defer(
    'batches',
    op.id,
    'uncertain',
    f.clock.now(),
    'outcome unknown',
  );
  return op;
}

test('real send routing uses each agent ID and reserves one shared-account slot per HTTP request', async (t) => {
  const f = fixture(t, config(2)),
    requests = [];
  const apis = wire(f, async (url, init) => {
    assert.equal(url, 'https://api.kindroid.ai/v1/send-message');
    assert.equal(init.headers.Authorization, 'Bearer kn-primary');
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal);
    const body = JSON.parse(init.body);
    assert.equal(body.stream, false);
    requests.push(body);
    return new Response('done.');
  });
  const room = new OctagonRoom(f.store, apis, f.clock);
  try {
    room.ingest(message());
    await room.settled();
    f.clock.advance(5000);
    await room.settled();
    assert.deepEqual(requests.map((b) => b.ai_id).sort(), ['guest', 'host']);
    assert.ok(requests.every((b) => b.message.includes('Hello')));
    for (let i = 0; i < 8; i++)
      assert.equal(f.store.reserve('primary', false), null);
    assert.equal(f.store.reserve('primary', false), 35000);
  } finally {
    await room.stop();
  }
});

test('different accounts have independent credentials and request budgets; cross-agent batches are refused', async (t) => {
  const c = config(2);
  c.accounts.other = { api_key_env: 'OTHER_KEY' };
  c.agents.guest.account = 'other';
  const f = fixture(t, c),
    seen = [];
  const apis = wire(f, async (_url, init) => {
    seen.push([JSON.parse(init.body).ai_id, init.headers.Authorization]);
    return new Response('done.');
  });
  const room = new OctagonRoom(f.store, apis, f.clock);
  try {
    room.ingest(message());
    await room.settled();
    f.clock.advance(5000);
    await room.settled();
    assert.deepEqual(seen, [
      ['host', 'Bearer kn-primary'],
      ['guest', 'Bearer kn-other'],
    ]);
    for (let i = 0; i < 9; i++)
      assert.equal(f.store.reserve('primary', false), null);
    assert.ok(f.store.reserve('primary', false));
    assert.equal(f.store.reserve('other', false), null);
    await assert.rejects(
      apis.host.agent.send('guest', { bridge_id: 'guest' }),
      /identity/,
    );
    assert.equal(seen.length, 2);
  } finally {
    await room.stop();
  }
});

test('accepted native send with lost acknowledgement recovers after restart and publishes saved chunks without regeneration', async (t) => {
  const f = fixture(t, config(1));
  let sends = 0,
    payload;
  const text = 'a'.repeat(4200);
  const fetch = async (_url, init) => {
    if (init.method === 'POST') {
      sends++;
      payload = JSON.parse(init.body).message;
      throw Error('accepted, connection lost');
    }
    return page([
      history('u', 'user', payload, 1),
      history('a', 'host', text, 2),
    ]);
  };
  let apis = wire(f, fetch),
    room = new OctagonRoom(f.store, apis, f.clock);
  room.ingest(message());
  await room.settled();
  f.clock.advance(5000);
  await room.settled();
  assert.equal(f.store.active('host').state, 'uncertain');
  await room.stop();
  f.reopen();
  f.clock.advance(10);
  apis = wire(f, fetch);
  room = new OctagonRoom(f.store, apis, f.clock);
  try {
    room.start();
    await room.settled();
    assert.equal(sends, 1);
    assert.equal(f.store.active('host'), undefined);
    assert.equal(apis.host.discord.posts.length, 3);
    assert.equal(apis.host.discord.posts.map((p) => p.content).join(''), text);
    assert.equal(f.store.counts('host').pending, 0);
  } finally {
    await room.stop();
  }
});

test('matched history cursor persists across pages and restart; resumed scans do not resubmit the batch', async (t) => {
  const f = fixture(t, config(1));
  f.store.observe(message());
  const op = uncertain(f);
  let requests = 0;
  let room = new OctagonRoom(
    f.store,
    wire(f, async (_url, init) => {
      assert.equal(init.method, 'GET');
      if (++requests === 1)
        return page([history('u', 'user', op.payload, 123)], true);
      throw Error('history interrupted');
    }),
    f.clock,
  );
  room.start();
  await room.settled();
  await room.stop();
  assert.deepEqual(f.store.nativeRecovery(op.id), {
    cursor: 123,
    matched_id: 'u',
  });
  f.reopen();
  f.clock.advance(10);
  room = new OctagonRoom(
    f.store,
    wire(f, async (url, init) => {
      assert.equal(init.method, 'GET');
      assert.equal(
        new URL(url).searchParams.get('start_after_timestamp'),
        '123',
      );
      return page([history('a', 'host', 'done.', 124)]);
    }),
    f.clock,
  );
  try {
    room.start();
    await room.settled();
    assert.equal(f.store.exchange(op.id).native_id, 'a');
    assert.equal(f.store.counts('host').pending, 0);
  } finally {
    await room.stop();
  }
});

test('every history page consumes quota once, and continuation waits do not consume uncertainty checks', async (t) => {
  const f = fixture(t, config(1));
  f.store.observe(message());
  const op = uncertain(f);
  let pages = 0;
  const room = new OctagonRoom(
    f.store,
    wire(f, async (_url, init) => {
      assert.equal(init.method, 'GET');
      return page(
        [history(String(++pages), 'user', 'old conversation', pages)],
        true,
      );
    }),
    f.clock,
  );
  try {
    room.start();
    await room.settled();
    assert.equal(pages, 10);
    assert.equal(f.store.nativeRecovery(op.id).cursor, 10);
    assert.equal(f.store.active('host').checks, 0);
    assert.equal(f.store.reserve('primary', false), f.clock.now() + 30000);
    f.clock.advance(30000);
    await room.settled();
    assert.equal(pages, 20);
    assert.equal(f.store.active('host').checks, 0);
  } finally {
    await room.stop();
  }
});

test('daily history exhaustion during pagination leaves normal sends on the same account available', async (t) => {
  const f = fixture(t, config(2));
  f.store.observe(message());
  const op = uncertain(f);
  for (let i = 0; i < 599; i++) {
    assert.equal(f.store.reserve('primary', true), null);
    f.clock.advance(31000);
  }
  let historyCalls = 0,
    sends = 0;
  const room = new OctagonRoom(
    f.store,
    wire(f, async (_url, init) => {
      if (init.method === 'GET') {
        historyCalls++;
        return page([history('old', 'user', 'older conversation', 1)], true);
      }
      sends++;
      assert.equal(JSON.parse(init.body).ai_id, 'guest');
      return new Response('done.');
    }),
    f.clock,
  );
  try {
    room.start();
    await room.settled();
    assert.equal(historyCalls, 1);
    assert.equal(sends, 1);
    assert.equal(f.store.active('host').checks, 0);
    assert.equal(f.store.nativeRecovery(op.id).cursor, 1);
    assert.equal(f.store.reserve('primary', false), null);
    assert.ok(f.store.reserve('primary', true) > f.clock.now());
  } finally {
    await room.stop();
  }
});

test('provider 429 cooldown is shared by account and excludes unrelated accounts', async (t) => {
  const c = config(3);
  c.accounts.other = { api_key_env: 'OTHER_KEY' };
  c.agents.visitor.account = 'other';
  const f = fixture(t, c),
    calls = [],
    logs = [];
  const room = new OctagonRoom(
    f.store,
    wire(f, async (_url, init) => {
      const id = JSON.parse(init.body).ai_id;
      calls.push(id);
      return id === 'host'
        ? new Response('private provider details', {
            status: 429,
            headers: { 'retry-after': '42' },
          })
        : new Response('done.');
    }),
    f.clock,
    (event, detail) => logs.push([event, detail]),
  );
  try {
    room.ingest(message());
    await room.settled();
    f.clock.advance(5000);
    await room.settled();
    const primary = calls.filter((id) => id !== 'visitor').length;
    room.ingest(message('101'));
    await room.settled();
    f.clock.advance(5000);
    await room.settled();
    assert.equal(calls.filter((id) => id !== 'visitor').length, primary);
    assert.equal(calls.filter((id) => id === 'visitor').length, 2);
    assert.equal(f.store.reserve('primary', false), 47000);
    assert.ok(!JSON.stringify(logs).includes('private provider'));
    assert.ok(!JSON.stringify(logs).includes('kn-primary'));
  } finally {
    await room.stop();
  }
});

test('absent native history eventually blocks without resending an uncertain message', async (t) => {
  const c = config(1);
  c.delivery.max_reconcile_checks = 2;
  const f = fixture(t, c);
  f.store.observe(message());
  uncertain(f);
  let gets = 0;
  const room = new OctagonRoom(
    f.store,
    wire(f, async (_url, init) => {
      assert.equal(init.method, 'GET');
      gets++;
      return page([]);
    }),
    f.clock,
  );
  try {
    room.start();
    await room.settled();
    f.clock.advance(10);
    await room.settled();
    assert.equal(gets, 2);
    assert.equal(f.store.active('host').state, 'blocked');
    assert.equal(f.store.counts('host').pending, 1);
  } finally {
    await room.stop();
  }
});

test('shutdown abort leaves native work uncertain and recoverable', async (t) => {
  const f = fixture(t, config(1)),
    abort = new AbortController();
  let requests = 0;
  const room = new OctagonRoom(
    f.store,
    wire(
      f,
      async (_url, init) => {
        requests++;
        return new Promise((_resolve, reject) =>
          init.signal.addEventListener(
            'abort',
            () => reject(Error('aborted private transport')),
            { once: true },
          ),
        );
      },
      { signal: abort.signal },
    ),
    f.clock,
  );
  room.ingest(message());
  await room.settled();
  f.clock.advance(5000);
  await tick();
  assert.equal(f.store.active('host').state, 'in_flight');
  abort.abort();
  await room.stop();
  assert.equal(requests, 1);
  f.reopen();
  assert.equal(f.store.active('host').state, 'uncertain');
});
