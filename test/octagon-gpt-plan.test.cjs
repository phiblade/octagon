const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const {
  CodexAppServer,
  GptPlanLocalPool,
  OctagonGptPlanLocal,
} = require('../dist/octagon/gpt-plan');
const { config, fixture } = require('./helpers/octagon.cjs');

function planConfig() {
  const c = config();
  c.accounts.plan = { provider: 'openai-plan' };
  c.secrets.github = {
    value_env: 'BANANA_GITHUB_TOKEN',
    expose_as: 'GITHUB_TOKEN',
    allowed_hosts: ['github.com', 'api.github.com'],
  };
  c.agents.host.account = 'plan';
  c.agents.host.role = 'engineer';
  c.agents.host.agent = {
    type: 'gpt-plan-local',
    id: 'gpt-6.1',
    effort: 'high',
    workspace: '/workspace/repository',
    sandbox: 'danger-full-access',
    fast: true,
  };
  c.agents.host.secrets = ['github'];
  return c;
}

test('gpt-plan-local starts and durably resumes one app-server thread', async (t) => {
  const f = fixture(t, planConfig());
  const calls = [];
  const createClient = (input) => {
    calls.push({ type: 'client', input });
    return {
      async startThread(settings) {
        calls.push({ type: 'start', settings });
        return '019_plan_thread';
      },
      async resumeThread(settings) {
        calls.push({ type: 'resume', settings });
        return settings.threadId;
      },
      async runTurn(threadId, input, batchId, instructions, effort) {
        calls.push({
          type: 'turn',
          threadId,
          input,
          batchId,
          instructions,
          effort,
        });
        return { text: 'action: reply\nmessage: hello', turnId: 'turn-1' };
      },
      async findTurn() {
        return { text: 'action: reply\nmessage: hello', turnId: 'turn-1' };
      },
      async close() {},
    };
  };
  const options = {
    signal: new AbortController().signal,
    timeoutMs: 1000,
    secretValues: { host: { github: 'github-secret' } },
    createClient,
  };
  const pool = new GptPlanLocalPool(f.c, f.store, options);
  await pool.initialize();
  assert.equal(f.store.providerState('host').remote_id, '019_plan_thread');
  assert.deepEqual(calls[0].input.secrets, { GITHUB_TOKEN: 'github-secret' });
  assert.match(calls[1].settings.instructions, /^You are an engineer/);
  assert.match(calls[1].settings.instructions, /action: reply/);
  assert.equal(calls[1].settings.sandbox, 'danger-full-access');
  assert.equal(calls[1].settings.fast, true);

  const transport = new OctagonGptPlanLocal(
    f.store,
    'host',
    pool.client('host'),
    1000,
  );
  const batch = {
    id: 'batch-1',
    bridge_id: 'host',
    payload: 'type: dm',
  };
  assert.deepEqual(await transport.send('gpt-6.1', batch), {
    text: 'action: reply\nmessage: hello',
    nativeId: 'turn-1',
  });
  assert.match(calls.at(-1).instructions, /^You are an engineer/);
  assert.match(calls.at(-1).instructions, /allowed_recipients/);
  assert.equal((await transport.reconcile('gpt-6.1', batch)).status, 'found');
  await pool.close();

  f.reopen();
  const resumed = new GptPlanLocalPool(f.c, f.store, options);
  await resumed.initialize();
  assert.equal(calls.at(-1).type, 'resume');
  assert.equal(calls.at(-1).settings.threadId, '019_plan_thread');
  await resumed.close();
});

test('Codex app-server client speaks JSON-RPC and keeps secrets scoped', async () => {
  const requests = [];
  let spawnInput;
  const spawnProcess = (command, args, options) => {
    spawnInput = { command, args, options };
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {
      queueMicrotask(() => child.emit('exit', 0));
      return true;
    };
    let buffer = '';
    child.stdin.on('data', (chunk) => {
      buffer += chunk.toString();
      while (buffer.includes('\n')) {
        const index = buffer.indexOf('\n');
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        const message = JSON.parse(line);
        requests.push(message);
        if (message.id === undefined) continue;
        let result = {};
        if (
          message.method === 'thread/start' ||
          message.method === 'thread/resume'
        )
          result = { thread: { id: '019_rpc_thread' } };
        if (message.method === 'turn/start')
          result = {
            turn: { id: 'turn-rpc', status: 'inProgress', items: [] },
          };
        if (message.method === 'thread/read')
          result = {
            thread: {
              id: '019_rpc_thread',
              turns: [
                {
                  id: 'turn-rpc',
                  status: 'completed',
                  items: [
                    { type: 'userMessage', clientId: 'batch-rpc' },
                    { type: 'agentMessage', text: 'action: ignore' },
                  ],
                },
              ],
            },
          };
        queueMicrotask(() => {
          child.stdout.write(`${JSON.stringify({ id: message.id, result })}\n`);
          if (message.method === 'turn/start')
            child.stdout.write(
              `${JSON.stringify({
                method: 'turn/completed',
                params: {
                  threadId: '019_rpc_thread',
                  turn: {
                    id: 'turn-rpc',
                    status: 'completed',
                    items: [{ type: 'agentMessage', text: 'action: ignore' }],
                  },
                },
              })}\n`,
            );
        });
      }
    });
    return child;
  };
  const abort = new AbortController();
  const app = new CodexAppServer({
    command: '/usr/local/bin/codex',
    workspace: '/workspace/repository',
    secrets: { GITHUB_TOKEN: 'github-secret' },
    signal: abort.signal,
    timeoutMs: 1000,
    spawnProcess,
  });
  assert.equal(
    await app.startThread({
      model: 'gpt-6.1',
      instructions: 'Be useful.',
      workspace: '/workspace/repository',
      sandbox: 'danger-full-access',
      fast: true,
    }),
    '019_rpc_thread',
  );
  assert.equal(spawnInput.options.env.GITHUB_TOKEN, 'github-secret');
  assert.equal(spawnInput.options.env.OPENAI_API_KEY, undefined);
  await app.resumeThread({
    threadId: '019_rpc_thread',
    model: 'gpt-6.1',
    instructions: 'Be useful.',
    workspace: '/workspace/repository',
    sandbox: 'danger-full-access',
    fast: true,
  });
  const start = requests.find((request) => request.method === 'thread/start');
  assert.equal(start.params.sandbox, 'danger-full-access');
  assert.equal(start.params.serviceTier, 'priority');
  assert.deepEqual(
    await app.runTurn(
      '019_rpc_thread',
      'type: dm',
      'batch-rpc',
      'Current instructions.',
      'high',
      AbortSignal.timeout(1000),
    ),
    { text: 'action: ignore', turnId: 'turn-rpc' },
  );
  const turn = requests.find((request) => request.method === 'turn/start');
  assert.equal(turn.params.developerInstructions, 'Current instructions.');
  assert.deepEqual(await app.findTurn('019_rpc_thread', 'batch-rpc'), {
    text: 'action: ignore',
    turnId: 'turn-rpc',
  });
  assert.ok(requests.some((request) => request.method === 'initialized'));
  await app.close();
});
