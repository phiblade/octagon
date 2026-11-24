const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { parse } = require('yaml');
const {
  CodexCloudCli,
  GptPlanCloudPool,
  OctagonGptPlanCloud,
} = require('../dist/octagon/gpt-plan-cloud');
const { config, fixture, message, ready } = require('./helpers/octagon.cjs');

function cloudConfig() {
  const c = config();
  c.accounts.plan = {
    provider: 'openai-plan',
    codex_command: '/usr/local/bin/codex',
  };
  c.agents.host.account = 'plan';
  c.agents.host.agent = {
    type: 'gpt-plan-cloud',
    id: 'ccarenv_worker',
    environment: 'ccarenv_worker',
    branch: 'main',
    attempts: 1,
    poll_seconds: 1,
    instructions: 'Work in Codex Cloud.',
  };
  return c;
}

test('gpt-plan-cloud persists the accepted task and reports completion', async (t) => {
  const f = fixture(t, cloudConfig());
  const calls = [];
  const client = {
    async check(environment) {
      calls.push({ type: 'check', environment });
    },
    async submit(input) {
      calls.push({ type: 'submit', input });
      return {
        id: 'task_cloud_1',
        url: 'https://chatgpt.com/codex/tasks/task_cloud_1',
      };
    },
    async status(taskId) {
      calls.push({ type: 'status', taskId });
      return 'ready';
    },
  };
  const signal = new AbortController().signal;
  const pool = new GptPlanCloudPool(f.c, f.store, {
    signal,
    timeoutMs: 1000,
    createClient: () => client,
  });
  await pool.initialize();
  assert.deepEqual(calls[0], {
    type: 'check',
    environment: 'ccarenv_worker',
  });

  f.store.observe(message('100', 'Please fix the issue.'));
  const batch = ready(f);
  f.store.begin('batches', batch.id);
  const transport = new OctagonGptPlanCloud(
    f.store,
    'host',
    pool.client('host'),
    signal,
  );
  const response = await transport.send('ccarenv_worker', batch);
  assert.equal(response.nativeId, 'task_cloud_1');
  assert.equal(f.store.exchange(batch.id).native_id, 'task_cloud_1');
  assert.match(calls[1].input.prompt, /Work in Codex Cloud/);
  assert.match(calls[1].input.prompt, /Please fix the issue/);
  assert.deepEqual(parse(response.text), {
    action: 'reply',
    text: [
      'Codex Cloud task completed.',
      'https://chatgpt.com/codex/tasks/task_cloud_1',
      '',
      "The public cloud CLI does not expose the task's final narrative; open the task to review its result.",
    ].join('\n'),
  });
  assert.equal(
    (await transport.reconcile('ccarenv_worker', f.store.exchange(batch.id)))
      .status,
    'found',
  );
});

test('gpt-plan-cloud reconciles an accepted task after observer loss and restart', async (t) => {
  const f = fixture(t, cloudConfig());
  const signal = new AbortController().signal;
  const interrupted = {
    async check() {},
    async submit() {
      return {
        id: 'task_survives_restart',
        url: 'https://chatgpt.com/codex/tasks/task_survives_restart',
      };
    },
    async status() {
      throw new Error('status observer lost');
    },
  };
  const firstPool = new GptPlanCloudPool(f.c, f.store, {
    signal,
    timeoutMs: 1000,
    createClient: () => interrupted,
  });
  await firstPool.initialize();
  f.store.observe(message('101', 'Keep working after restart.'));
  const batch = ready(f);
  f.store.begin('batches', batch.id);
  const first = new OctagonGptPlanCloud(
    f.store,
    'host',
    firstPool.client('host'),
    signal,
  );
  await assert.rejects(first.send('ccarenv_worker', batch), /observer lost/);
  assert.equal(f.store.exchange(batch.id).native_id, 'task_survives_restart');

  f.reopen();
  const recovered = {
    async check() {},
    async submit() {
      throw new Error('must not resubmit');
    },
    async status() {
      return 'ready';
    },
  };
  const secondPool = new GptPlanCloudPool(f.c, f.store, {
    signal,
    timeoutMs: 1000,
    createClient: () => recovered,
  });
  await secondPool.initialize();
  const second = new OctagonGptPlanCloud(
    f.store,
    'host',
    secondPool.client('host'),
    signal,
  );
  const result = await second.reconcile(
    'ccarenv_worker',
    f.store.exchange(batch.id),
  );
  assert.equal(result.status, 'found');
  assert.equal(result.result.nativeId, 'task_survives_restart');
});

test('Codex Cloud CLI submits prompts over stdin and accepts pending status', async () => {
  const invocations = [];
  const spawnProcess = (command, args, options) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {
      queueMicrotask(() => child.emit('exit', 143));
      return true;
    };
    let input = '';
    child.stdin.on('data', (chunk) => (input += chunk.toString()));
    child.stdin.on('finish', () => {
      invocations.push({ command, args, options, input });
      let output = '';
      let code = 0;
      if (args[1] === 'list') output = '{"tasks":[]}\n';
      if (args[1] === 'exec')
        output = 'https://chatgpt.com/codex/tasks/task_cli_1\n';
      if (args[1] === 'status') {
        output = '[PENDING] Cloud task\n';
        code = 1;
      }
      queueMicrotask(() => {
        child.stdout.write(output);
        child.stdout.end();
        child.emit('exit', code);
      });
    });
    return child;
  };
  const client = new CodexCloudCli({
    command: '/usr/local/bin/codex',
    cwd: '/workspace/octagon',
    timeoutMs: 1000,
    signal: new AbortController().signal,
    spawnProcess,
  });
  await client.check('ccarenv_worker');
  assert.deepEqual(
    await client.submit({
      environment: 'ccarenv_worker',
      branch: 'main',
      attempts: 1,
      prompt: 'private task input',
    }),
    {
      id: 'task_cli_1',
      url: 'https://chatgpt.com/codex/tasks/task_cli_1',
    },
  );
  assert.equal(await client.status('task_cli_1'), 'pending');
  assert.equal(invocations[1].input, 'private task input');
  assert.equal(invocations[1].args.at(-1), '-');
  assert.equal(invocations[1].args.includes('private task input'), false);
  assert.equal(invocations[1].options.env.OPENAI_API_KEY, undefined);
});
