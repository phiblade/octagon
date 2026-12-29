const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { setImmediate } = require('node:timers/promises');
const { test } = require('node:test');
const { Scheduler } = require('../dist/platform/scheduler.js');
const { createProvider } = require('../dist/platform/providers.js');

function storeFixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE notices (
    id INTEGER PRIMARY KEY, agent TEXT NOT NULL, wake INTEGER NOT NULL, steer INTEGER NOT NULL,
    notified INTEGER NOT NULL DEFAULT 0, acked INTEGER NOT NULL DEFAULT 0
  )`);
  return {
    db,
    add(agent, wake, steer = false) {
      return Number(
        db
          .prepare('INSERT INTO notices (agent, wake, steer) VALUES (?, ?, ?)')
          .run(agent, Number(wake), Number(steer)).lastInsertRowid,
      );
    },
    ack(id) {
      db.prepare('UPDATE notices SET acked = 1 WHERE id = ?').run(id);
    },
    pending(agent) {
      return db
        .prepare(
          `SELECT id, wake, steer FROM notices
        WHERE agent = ? AND notified = 0 AND acked = 0 AND (wake = 1 OR steer = 1) ORDER BY id`,
        )
        .all(agent);
    },
    notified(agent, ids) {
      const mark = db.prepare(
        'UPDATE notices SET notified = 1 WHERE agent = ? AND id = ?',
      );
      for (const id of ids) mark.run(agent, id);
    },
    unread(agent) {
      return db
        .prepare(
          'SELECT id FROM notices WHERE agent = ? AND acked = 0 ORDER BY id',
        )
        .all(agent)
        .map(({ id }) => id);
    },
  };
}

test('wakes coalesce, active turns serialize, and a settled turn rechecks unread wakes', async (t) => {
  const store = storeFixture(t);
  const calls = [];
  const gates = [];
  const scheduler = new Scheduler(store, {
    sol: {
      async start(prompt) {
        assert.equal(prompt, 'Check your inbox on Octagon.');
        assert.equal(
          store.db
            .prepare(
              `SELECT count(*) AS count FROM platform_dispatches
          WHERE agent = 'sol' AND state = 'in_flight'`,
            )
            .get().count,
          1,
        );
        calls.push('sol');
        await new Promise((resolve) => gates.push(resolve));
      },
    },
    luna: {
      async start() {
        calls.push('luna');
      },
    },
  });
  const first = store.add('sol', true);
  const second = store.add('sol', true);
  store.add('luna', true);
  scheduler.tick();
  scheduler.tick();
  await setImmediate();
  assert.deepEqual(calls, ['sol', 'luna']);

  const acked = store.add('sol', true);
  const next = store.add('sol', true, true);
  scheduler.tick();
  store.ack(acked);
  assert.equal(gates.length, 1);
  gates.shift()();
  await setImmediate();
  assert.deepEqual(calls, ['sol', 'luna', 'sol']);
  const ackedDuringFollowup = store.add('sol', true);
  store.ack(ackedDuringFollowup);
  gates.shift()();
  await setImmediate();
  scheduler.tick();
  await setImmediate();
  assert.deepEqual(calls, ['sol', 'luna', 'sol']);
  assert.deepEqual(store.unread('sol'), [first, second, next]);

  const ackedBeforeLaunch = store.add('sol', true);
  scheduler.tick();
  store.ack(ackedBeforeLaunch);
  await setImmediate();
  assert.equal(calls.length, 3);
  await scheduler.close();
});

test('lost attachment checks the confirmed successor before launching a later wake once', async (t) => {
  const store = storeFixture(t);
  const gate = Promise.withResolvers();
  const events = [];
  const calls = [];
  const ref = { thread: 'thread', turn: 'second' };
  const scheduler = new Scheduler(
    store,
    {
      sol: {
        async start(prompt, signal, track) {
          calls.push('start');
          if (calls.length > 1) return;
          track({ thread: 'thread', turn: 'first' });
          track(ref);
          throw new Error('disconnected');
        },
        async recover(saved) {
          calls.push(saved);
          await gate.promise;
        },
        async steer() {
          calls.push('steer');
        },
      },
    },
    (name) => events.push(name),
  );
  const original = store.add('sol', true);
  scheduler.tick();
  await setImmediate();
  const later = store.add('sol', true, true);
  scheduler.tick();
  scheduler.tick();
  await setImmediate();
  const state = scheduler.inspect('sol');
  assert.ok(
    state.busy &&
      state.checking &&
      !state.active &&
      !state.steer &&
      !state.blocked,
  );
  assert.deepEqual(calls, ['start', ref]);
  assert.deepEqual(
    store.pending('sol').map((r) => r.id),
    [original, later],
  );
  gate.resolve();
  await setImmediate();
  assert.deepEqual(calls, ['start', ref, 'start']);
  assert.deepEqual(events, [
    'dispatch_started',
    'dispatch_tracking_lost',
    'dispatch_checking',
    'dispatch_recovered',
    'dispatch_started',
    'dispatch_completed',
  ]);
  assert.deepEqual(store.pending('sol'), []);
  assert.deepEqual(store.unread('sol'), [original, later]);
  assert.deepEqual(
    store.db.prepare('SELECT * FROM platform_tracked_turns').all(),
    [],
  );
  await scheduler.close();
});

test('restart verifies the original turn, including after shutdown during a status check', async (t) => {
  const store = storeFixture(t);
  const ref = { thread: 'thread', turn: 'one' };
  const calls = [];
  const waitForShutdown = (signal) =>
    new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), {
        once: true,
      });
    });
  const runtimes = {
    sol: {
      async start(prompt, signal, track) {
        calls.push('start');
        track(ref);
        await waitForShutdown(signal);
      },
      async recover(saved, signal) {
        calls.push(saved);
        if (calls.length === 2) await waitForShutdown(signal);
      },
    },
  };
  store.add('sol', true);
  for (let i = 0; i < 3; i++) {
    const scheduler = new Scheduler(store, runtimes);
    scheduler.tick();
    await setImmediate();
    await scheduler.close();
  }
  assert.deepEqual(calls, ['start', ref, ref]);
  assert.deepEqual(store.pending('sol'), []);
  assert.equal(
    store.db.prepare('SELECT state FROM platform_dispatches').get().state,
    'completed',
  );
});

test('a failed check stays in review across ticks and restarts until resolved', async (t) => {
  const store = storeFixture(t);
  const calls = [];
  const runtimes = {
    sol: {
      async start(prompt, signal, track) {
        calls.push('start');
        track({ thread: 'thread', turn: 'one' });
        throw new Error('lost');
      },
      async recover() {
        calls.push('check');
        throw new Error('failed');
      },
    },
  };
  store.add('sol', true);
  let scheduler = new Scheduler(store, runtimes);
  scheduler.tick();
  await setImmediate();
  await scheduler.close();
  scheduler = new Scheduler(store, runtimes);
  scheduler.tick();
  await setImmediate();
  assert.deepEqual(calls, ['start', 'check']);
  assert.equal(scheduler.review().length, 1);
  assert.ok(scheduler.resolve(scheduler.review()[0].id));
  assert.deepEqual(store.pending('sol'), []);
  await scheduler.close();
});

test('a lost steer receipt cannot be confirmed from the tracked start', async (t) => {
  const store = storeFixture(t);
  const gate = Promise.withResolvers();
  const calls = [];
  const scheduler = new Scheduler(store, {
    sol: {
      async start(prompt, signal, track) {
        track({ thread: 'thread', turn: 'one' });
        await gate.promise;
      },
      async steer() {
        gate.reject(new Error('lost start'));
        throw new Error('lost receipt');
      },
      async recover() {
        calls.push('check');
      },
    },
  });
  store.add('sol', true);
  scheduler.tick();
  await setImmediate();
  store.add('sol', true, true);
  scheduler.tick();
  await setImmediate();
  assert.deepEqual(
    scheduler.review().map((row) => row.kind),
    ['start', 'steer'],
  );
  assert.deepEqual(calls, []);
  assert.equal(store.pending('sol').length, 2);
  await scheduler.close();
});

test('start-or-steer providers require both grants on the same pending receipt', async (t) => {
  const store = storeFixture(t);
  const starts = [];
  const steers = [];
  const scheduler = new Scheduler(store, {
    worker: {
      steerRequiresWake: true,
      start: () => new Promise((resolve) => starts.push(resolve)),
      async steer(prompt) {
        steers.push(prompt);
      },
    },
  });
  t.after(() => scheduler.close());
  store.add('worker', true, true);
  scheduler.tick();
  await setImmediate();
  assert.equal(scheduler.inspect('worker').steer, true);
  assert.equal(scheduler.inspect('worker').steerRequiresWake, true);
  const passive = store.add('worker', false);
  const steerOnly = store.add('worker', false, true);
  const wakeOnly = store.add('worker', true, false);
  scheduler.tick();
  await setImmediate();
  assert.deepEqual(steers, []);
  const alreadyHandled = store.add('worker', true, true);
  scheduler.tick();
  store.ack(alreadyHandled);
  await setImmediate();
  assert.deepEqual(steers, []);
  scheduler.pause('worker', true);
  const both = store.add('worker', true, true);
  scheduler.tick();
  await setImmediate();
  assert.deepEqual(steers, []);
  scheduler.pause('worker', false);
  scheduler.tick();
  await setImmediate();
  assert.deepEqual(steers, ['Check your inbox on Octagon.']);
  assert.deepEqual(
    store.pending('worker').map((n) => n.id),
    [1, steerOnly, wakeOnly],
  );
  assert.ok(store.unread('worker').includes(both));
  starts[0]();
  await setImmediate();
  assert.equal(starts.length, 2);
  starts[1]();
  await setImmediate();
  assert.deepEqual(store.pending('worker'), []);
  assert.ok(store.unread('worker').includes(passive));
  assert.ok(store.unread('worker').includes(steerOnly));
  assert.deepEqual(scheduler.review(), []);
});

test('steering covers new eligible receipts while the next start waits for the steer to settle', async (t) => {
  const store = storeFixture(t);
  const calls = [];
  const finish = {};
  const scheduler = new Scheduler(store, {
    sol: {
      start(prompt) {
        calls.push(['start', prompt]);
        return new Promise((resolve) => {
          finish.start = resolve;
        });
      },
      steer(prompt) {
        calls.push(['steer', prompt]);
        return new Promise((resolve) => {
          finish.steer = resolve;
        });
      },
    },
  });
  const before = store.add('sol', false, true);
  scheduler.tick();
  await setImmediate();
  assert.deepEqual(calls, []);
  const start = store.add('sol', true, true);
  scheduler.tick();
  scheduler.tick();
  await setImmediate();
  assert.deepEqual(
    calls.map(([event]) => event),
    ['start'],
  );

  const during = store.add('sol', false, true);
  const another = store.add('sol', true, true);
  const followup = store.add('sol', true);
  scheduler.tick();
  scheduler.tick();
  await setImmediate();
  assert.deepEqual(
    calls.map(([event]) => event),
    ['start', 'steer'],
  );
  assert.equal(calls[0][1], calls[1][1]);

  finish.start();
  await setImmediate();
  assert.equal(calls.length, 2);
  finish.steer();
  await setImmediate();
  assert.deepEqual(
    calls.map(([event]) => event),
    ['start', 'steer', 'start'],
  );
  finish.start();
  await setImmediate();
  assert.deepEqual(
    store.db
      .prepare('SELECT receipt_ids FROM platform_dispatches ORDER BY id')
      .all()
      .map(({ receipt_ids }) => JSON.parse(receipt_ids)),
    [[before, start], [during, another], [followup]],
  );
  await scheduler.close();
});

test('failed or interrupted dispatches block automatic replay until an operator resolves them', async (t) => {
  const store = storeFixture(t);
  const failed = store.add('sol', true);
  let turns = 0;
  const scheduler = new Scheduler(store, {
    sol: {
      async start() {
        turns += 1;
        if (turns === 1) throw new Error('Connection lost');
      },
    },
  });
  scheduler.tick();
  await setImmediate();
  const queued = store.add('sol', true);
  scheduler.tick();
  await setImmediate();
  assert.equal(turns, 1);
  const [review] = scheduler.review();
  assert.deepEqual(review.receiptIds, [failed]);
  assert.equal(review.agent, 'sol');
  assert.equal(review.kind, 'start');
  assert.equal(scheduler.resolve(review.id), true);
  assert.equal(scheduler.resolve(review.id), false);
  await setImmediate();
  assert.equal(turns, 2);
  assert.deepEqual(store.unread('sol'), [failed, queued]);
  await scheduler.close();

  const interrupted = store.add('sol', true);
  store.db
    .prepare(
      `INSERT INTO platform_dispatches (agent, kind, receipt_ids, state)
    VALUES ('sol', 'start', ?, 'in_flight')`,
    )
    .run(`[${interrupted}]`);
  const offline = new Scheduler(store, {});
  const [recovered] = offline.review();
  assert.deepEqual(recovered.receiptIds, [interrupted]);
  assert.equal(offline.resolve(recovered.id, true), true);
  assert.deepEqual(
    store.pending('sol').map(({ id }) => id),
    [interrupted],
  );
  await offline.close();

  const restarted = new Scheduler(store, {
    sol: {
      async start() {
        turns += 1;
      },
    },
  });
  restarted.tick();
  await setImmediate();
  assert.equal(turns, 3);
  assert.deepEqual(restarted.review(), []);
  await restarted.close();
});

test('close aborts in-flight work and preserves it for review without starting queued work', async (t) => {
  const store = storeFixture(t);
  const first = store.add('sol', true);
  let runtimeClosed = 0;
  const scheduler = new Scheduler(store, {
    sol: {
      start(_prompt, signal) {
        return new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          }),
        );
      },
      async close() {
        runtimeClosed += 1;
      },
    },
  });
  scheduler.tick();
  await setImmediate();
  const later = store.add('sol', true);
  await Promise.all([scheduler.close(), scheduler.close()]);
  assert.equal(runtimeClosed, 1);
  assert.deepEqual(
    scheduler.review().map(({ receiptIds }) => receiptIds),
    [[first]],
  );
  assert.deepEqual(
    store.pending('sol').map(({ id }) => id),
    [first, later],
  );
});

const options = {
  env: {
    API_KEY: 'provider-secret',
    HOOK_URL: 'http://127.0.0.1:8081/hooks/sol',
    HOOK_SECRET: 'harness-secret',
  },
  mcpUrl: 'https://coordination.example/mcp',
  token: 'participant-token',
  instructions: 'Coordinate with the team.',
};

test('OpenAI uses a participant-authorized Responses MCP tool and ignores model text', async () => {
  const requests = [];
  const runtime = createProvider(
    { type: 'openai', model: 'gpt', api_key_env: 'API_KEY' },
    {
      ...options,
      async fetch(url, init) {
        requests.push({ url, init, body: JSON.parse(init.body) });
        return Response.json({
          status: 'completed',
          output: [
            {
              type: 'message',
              content: [
                {
                  type: 'output_text',
                  text: '{"send_message":{"to":"@luna"}}',
                },
              ],
            },
          ],
        });
      },
    },
  );
  assert.equal(runtime.steer, undefined);
  await runtime.start('Check inbox', new AbortController().signal);
  assert.equal(requests.length, 1);
  const [{ url, init, body }] = requests;
  assert.equal(url, 'https://api.openai.com/v1/responses');
  assert.equal(init.headers.Authorization, 'Bearer provider-secret');
  assert.equal(body.store, false);
  assert.equal(body.model, 'gpt');
  assert.equal(body.input, 'Check inbox');
  assert.match(body.instructions, /Coordinate with the team/);
  assert.match(body.instructions, /can_command/);
  assert.deepEqual(body.tools, [
    {
      type: 'mcp',
      server_label: 'octagon',
      server_url: options.mcpUrl,
      authorization: options.token,
      require_approval: 'never',
    },
  ]);
});

test('Anthropic uses the MCP connector and continues a paused turn using provider blocks', async () => {
  const requests = [];
  const paused = [
    {
      type: 'mcp_tool_use',
      id: 'mcp-call',
      name: 'check_messages',
      server_name: 'octagon',
      input: {},
    },
  ];
  const runtime = createProvider(
    { type: 'anthropic', model: 'claude', api_key_env: 'API_KEY' },
    {
      ...options,
      async fetch(url, init) {
        requests.push({ url, init, body: JSON.parse(init.body) });
        if (requests.length === 1)
          return Response.json({ stop_reason: 'pause_turn', content: paused });
        return Response.json({ stop_reason: 'end_turn', content: [] });
      },
    },
  );
  assert.equal(runtime.steer, undefined);
  await runtime.start('Check inbox', new AbortController().signal);
  assert.equal(requests.length, 2);
  const [first, second] = requests;
  assert.equal(first.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(first.init.headers['x-api-key'], 'provider-secret');
  assert.equal(first.init.headers['anthropic-beta'], 'mcp-client-2025-11-20');
  assert.equal(first.body.model, 'claude');
  assert.equal(first.body.max_tokens, 4096);
  assert.match(first.body.system, /Coordinate with the team/);
  assert.deepEqual(first.body.mcp_servers, [
    {
      type: 'url',
      url: options.mcpUrl,
      name: 'octagon',
      authorization_token: options.token,
    },
  ]);
  assert.deepEqual(first.body.tools, [
    { type: 'mcp_toolset', mcp_server_name: 'octagon' },
  ]);
  assert.deepEqual(second.body, {
    ...first.body,
    messages: [
      { role: 'user', content: 'Check inbox' },
      { role: 'assistant', content: paused },
    ],
  });
});

test('Claude truncation leaves messages unread, avoids replaying partial tools and allows another wake', async (t) => {
  const store = storeFixture(t);
  const requests = [];
  let limited = 0;
  const runtime = createProvider(
    {
      type: 'anthropic',
      model: 'claude',
      api_key_env: 'API_KEY',
      max_tokens: 16384,
    },
    {
      ...options,
      onTokenLimit: () => limited++,
      async fetch(url, init) {
        requests.push(JSON.parse(init.body));
        return Response.json(
          requests.length === 1
            ? {
                stop_reason: 'max_tokens',
                content: [{ type: 'mcp_tool_use', name: 'send_message' }],
              }
            : { stop_reason: 'end_turn', content: [] },
        );
      },
    },
  );
  const scheduler = new Scheduler(store, { sol: runtime });
  const first = store.add('sol', true);
  scheduler.tick();
  await setImmediate();
  assert.equal(limited, 1);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].max_tokens, 16384);
  assert.deepEqual(scheduler.review(), []);
  assert.deepEqual(store.unread('sol'), [first]);
  store.add('sol', true);
  scheduler.tick();
  await setImmediate();
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].messages, requests[0].messages);
  assert.deepEqual(store.pending('sol'), []);
  assert.deepEqual(scheduler.review(), []);
  await scheduler.close();
});

test('managed adapters reject discovery and incomplete turn failures even on HTTP 200', async () => {
  const { signal } = new AbortController();
  const openai = createProvider(
    { type: 'openai', model: 'gpt', api_key_env: 'API_KEY' },
    {
      ...options,
      async fetch() {
        return Response.json({
          status: 'completed',
          output: [{ type: 'mcp_list_tools', error: 'Unauthorized' }],
        });
      },
    },
  );
  const anthropic = createProvider(
    { type: 'anthropic', model: 'claude', api_key_env: 'API_KEY' },
    {
      ...options,
      async fetch() {
        return Response.json({ stop_reason: 'pause_turn' });
      },
    },
  );
  await assert.rejects(openai.start('Check inbox', signal), /did not complete/);
  await assert.rejects(
    anthropic.start('Check inbox', signal),
    /did not complete/,
  );
});

test('webhook steering targets the running turn and asynchronous acceptance is insufficient', async () => {
  const requests = [];
  let complete;
  const runtime = createProvider(
    {
      type: 'webhook',
      url_env: 'HOOK_URL',
      secret_env: 'HOOK_SECRET',
      steer: true,
    },
    {
      ...options,
      async fetch(url, init) {
        const body = JSON.parse(init.body);
        requests.push({ url, init, body });
        if (body.event === 'start')
          return new Promise((resolve) => {
            complete = resolve;
          });
        return new Response(null, { status: 204 });
      },
    },
  );
  const { signal } = new AbortController();
  const turn = runtime.start('Check inbox', signal);
  await runtime.steer('Check inbox', signal);
  const [start, steer] = requests;
  assert.equal(start.url.href, options.env.HOOK_URL);
  assert.equal(start.init.headers.Authorization, 'Bearer harness-secret');
  assert.equal(start.init.redirect, 'error');
  assert.deepEqual(Object.keys(start.body), ['event', 'turn_id', 'prompt']);
  assert.deepEqual(steer.body, { ...start.body, event: 'steer' });
  complete(new Response(null, { status: 202 }));
  await assert.rejects(turn, /HTTP 204/);
  await assert.rejects(runtime.steer('Check inbox', signal), /No active/);
});

test('a webhook turn that definitively rejects a late steer can receive a follow-up wake', async (t) => {
  const store = storeFixture(t);
  const events = [];
  const finish = [];
  const sol = createProvider(
    {
      type: 'webhook',
      url_env: 'HOOK_URL',
      secret_env: 'HOOK_SECRET',
      steer: true,
    },
    {
      ...options,
      async fetch(_url, init) {
        const { event } = JSON.parse(init.body);
        events.push(event);
        if (event === 'steer') return new Response(null, { status: 409 });
        return new Promise((resolve) =>
          finish.push(() => resolve(new Response(null, { status: 204 }))),
        );
      },
    },
  );
  const scheduler = new Scheduler(store, { sol });
  store.add('sol', true);
  scheduler.tick();
  await setImmediate();
  store.add('sol', true, true);
  scheduler.tick();
  await setImmediate();
  scheduler.tick();
  assert.deepEqual(events, ['start', 'steer']);
  finish.shift()();
  await setImmediate();
  assert.deepEqual(events, ['start', 'steer', 'start']);
  finish.shift()();
  await setImmediate();
  assert.deepEqual(scheduler.review(), []);
  await scheduler.close();
});
