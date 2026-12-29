const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { setImmediate: flush } = require('node:timers/promises');
const {
  createCodexRuntime,
  resetCodexThread,
} = require('../dist/platform/codex');
const { Scheduler } = require('../dist/platform/scheduler');

function fixture(t, onSteer) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const settings = {
    type: 'codex',
    workspace: '/work',
    command: 'codex',
    model: 'test',
  };
  const token = 'mock-participant-token';
  const requests = [];
  const processes = [];

  function spawnProcess(command, args, options) {
    assert.equal(options.env.OCTAGON_MCP_TOKEN, token);
    assert.equal(options.env.OPENAI_API_KEY, undefined);
    assert.equal(args.join(' ').includes(token), false);
    assert.match(args.join(' '), /mcp_servers.octagon=.*127.0.0.1:4318\/mcp/);
    assert.match(
      args.join(' '),
      /send_message = \{ approval_mode = "approve" \}/,
    );
    assert.match(
      args.join(' '),
      /acknowledge_messages = \{ approval_mode = "approve" \}/,
    );
    assert.doesNotMatch(args.join(' '), /default_tools_approval_mode/);
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {
      child.killed = true;
      return true;
    };
    child.emitRpc = (message) =>
      child.stdout.write(JSON.stringify(message) + '\n');
    child.stdin.on('data', (data) => {
      const rpc = JSON.parse(data.toString());
      requests.push(rpc);
      if (rpc.id === undefined) return;
      if (rpc.method === 'turn/steer' && onSteer) return onSteer(child, rpc);
      if (rpc.method === 'thread/resume' && rpc.params.threadId === 'missing')
        return child.emitRpc({
          id: rpc.id,
          error: { code: -32600, message: 'unknown thread' },
        });
      const result = rpc.method.startsWith('thread/')
        ? { thread: { id: 'thread-1' } }
        : rpc.method === 'turn/start'
          ? { turn: { id: 'turn-' + processes.length } }
          : {};
      queueMicrotask(() => child.emitRpc({ id: rpc.id, result }));
    });
    processes.push(child);
    return child;
  }

  const create = () =>
    createCodexRuntime(db, 'blair', settings, {
      mcpUrl: 'http://127.0.0.1:4318/mcp',
      token,
      instructions: 'Be helpful.',
      spawnProcess,
    });
  return { db, create, settings, token, requests, processes };
}

function complete(child, id) {
  child.emitRpc({
    method: 'turn/completed',
    params: { turn: { id, status: 'completed', items: [] } },
  });
}

test('resetting a missing Codex thread starts a fresh one on the next wake', async (t) => {
  const { db, create, settings, requests, processes } = fixture(t);
  create();
  db.prepare('INSERT INTO platform_threads VALUES (?, ?, ?)').run(
    'blair',
    'missing',
    settings.workspace,
  );
  const signal = new AbortController().signal;
  await assert.rejects(
    create().start('Check inbox', signal),
    /thread\/resume failed/,
  );
  assert.equal(
    requests.some(({ method }) => method === 'thread/start'),
    false,
  );
  resetCodexThread(db, 'blair');
  const next = create().start('Check inbox', signal);
  await flush();
  complete(processes[1], 'turn-2');
  await next;
  assert.deepEqual(
    requests
      .filter(({ method }) => method.startsWith('thread/'))
      .map(({ method }) => method),
    ['thread/resume', 'thread/start'],
  );
  assert.equal(
    db.prepare('SELECT thread FROM platform_threads WHERE actor=?').get('blair')
      .thread,
    'thread-1',
  );
});

test('managed local Codex binds its own MCP token, steers the active turn, resumes and accepts a tool-only completion', async (t) => {
  const { db, create, settings, token, requests, processes } = fixture(t);
  const agent = create();
  const signal = new AbortController().signal;
  const first = agent.start('Check your inbox.', signal);
  await agent.steer('More messages.', signal);
  const steer = requests.find((r) => r.method === 'turn/steer').params;
  assert.equal(steer.expectedTurnId, 'turn-1');
  assert.equal(steer.threadId, 'thread-1');
  assert.equal(steer.input[0].text, 'More messages.');
  assert.ok(!JSON.stringify(requests).includes(token));
  assert.match(
    requests.find((r) => r.method === 'thread/start').params
      .developerInstructions,
    /check_messages.*can_command/,
  );
  complete(processes[0], 'turn-1');
  await first;
  assert.ok(processes[0].killed);
  await assert.rejects(agent.steer('stale', signal), /No active/);
  const shutdown = new AbortController();
  const next = create().start('Check again.', shutdown.signal);
  await flush();
  assert.equal(
    requests.find((r) => r.method === 'thread/resume').params.threadId,
    'thread-1',
  );
  shutdown.abort();
  await assert.rejects(next);
  assert.ok(processes[1].killed);
  assert.throws(
    () =>
      createCodexRuntime(
        db,
        'blair',
        { ...settings, workspace: '/different' },
        { instructions: '' },
      ),
    /different workspace/,
  );
});

for (const failure of [
  'closed',
  'no active turn to steer',
  'turn is not active',
  'invalid parameters',
]) {
  test(`Codex steering during turn completion handles "${failure}"`, async (t) => {
    const { db, create, processes } = fixture(t, (child, rpc) => {
      if (failure !== 'closed')
        child.emitRpc({
          id: rpc.id,
          error: { code: -32600, message: failure },
        });
      // With no RPC response the completing turn closes the client mid-steer.
      complete(child, 'turn-1');
    });
    let pending = [{ id: 1, wake: true, steer: false }];
    const scheduler = new Scheduler(
      {
        db,
        pending: () => pending,
        notified: (_, ids) => {
          pending = pending.filter(({ id }) => !ids.includes(id));
        },
      },
      { blair: create() },
    );
    scheduler.tick();
    await flush();
    pending.push({ id: 2, wake: true, steer: true });
    scheduler.tick();
    await flush();
    assert.ok(processes[0].killed);
    assert.deepEqual(
      pending.map(({ id }) => id),
      [2],
    );
    if (failure === 'invalid parameters') {
      assert.equal(processes.length, 1);
      assert.deepEqual(
        scheduler.review().map(({ kind }) => kind),
        ['steer'],
      );
    } else {
      assert.deepEqual(scheduler.review(), []);
      assert.equal(processes.length, 2);
      complete(processes[1], 'turn-2');
      await flush();
      assert.deepEqual(pending, []);
      assert.deepEqual(scheduler.review(), []);
    }
    await scheduler.close();
  });
}
