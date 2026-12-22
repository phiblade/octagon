const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createCodexRuntime } = require('../dist/platform/codex');

test('managed local Codex binds its own MCP token, steers the active turn, resumes and accepts a tool-only completion', async (t) => {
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
    /check_messages/,
  );
  processes[0].emitRpc({
    method: 'turn/completed',
    params: { turn: { id: 'turn-1', status: 'completed', items: [] } },
  });
  await first;
  assert.ok(processes[0].killed);
  await assert.rejects(agent.steer('stale', signal), /No active/);
  const shutdown = new AbortController();
  const next = create().start('Check again.', shutdown.signal);
  await new Promise((r) => setImmediate(r));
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
