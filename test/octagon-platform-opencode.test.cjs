const { test } = require('node:test');
const assert = require('node:assert/strict');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} = require('node:fs');
const { execFileSync } = require('node:child_process');
const { setImmediate: flush } = require('node:timers/promises');
const { parsePlatformConfig } = require('../dist/platform/config');
const { CoordinationCore } = require('../dist/platform/core');
const { Scheduler } = require('../dist/platform/scheduler');
const {
  openCodeConfig,
  OpenCodeTurn,
  checkOpenCode,
  openCodeLaunch,
  createOpenCodeRuntime,
  runOpenCode,
} = require('../dist/platform/opencode');

const model = 'ollama/local/example:Q4';
const options = {
  actor: 'builder',
  token: 'fake-private-builder-token',
  tokenEnv: 'OCTAGON_BUILDER_TOKEN',
  mcpUrl: 'http://127.0.0.1:4318/mcp',
  instructions: 'Build and test locally.',
};
const runtime = {
  type: 'opencode',
  model,
  directory: '/opt/worker',
  command: '/opt/homebrew/bin/opencode',
};

function fixture() {
  const message = [{ scope: 'team', to: ['*'] }];
  const grant = [{ scope: 'team', to: ['agent'] }];
  return {
    version: 8,
    roles: {
      agent: { message, wake: grant, steer: grant },
      owner: { message, wake: grant, command: grant },
    },
    participants: {
      alex: {
        name: 'Alex',
        kind: 'human',
        role: 'owner',
        token_env: 'OCTAGON_ALEX_TOKEN',
      },
      builder: {
        name: 'Builder',
        role: 'agent',
        token_env: options.tokenEnv,
        runtime: { ...runtime },
      },
      peer: { name: 'Peer', role: 'agent', token_env: 'OCTAGON_PEER_TOKEN' },
    },
    teams: { engineering: ['alex', 'peer'], workshop: ['alex', 'builder'] },
    channels: {
      lab: {
        name: 'Lab',
        teams: ['engineering', 'workshop'],
        visibility: 'private',
        mentions: true,
      },
      elsewhere: {
        name: 'Elsewhere',
        teams: ['engineering'],
        visibility: 'private',
      },
    },
  };
}

test('OpenCode requires Ollama, an absolute executable and the local Octagon endpoint', () => {
  const source = fixture();
  const cfg = parsePlatformConfig(source, 'test.yaml');
  assert.equal(cfg.participants.builder.runtime.model, model);
  assert(!cfg.channels.elsewhere.members.includes('builder'));
  source.participants.builder.runtime.model = 'other/remote';
  assert.throws(() => parsePlatformConfig(source, 'test.yaml'), /runtime/);
  source.participants.builder.runtime = { ...runtime, command: 'opencode' };
  assert.throws(() => parsePlatformConfig(source, 'test.yaml'), /runtime/);
  source.participants.builder.runtime = { ...runtime };
  source.server = {
    host: '::1',
    public_url: 'https://example.org',
    allowed_hosts: ['example.org'],
  };
  assert.throws(() => parsePlatformConfig(source, 'test.yaml'), /loopback/);
});

test('V2 configuration references only the participant token and the local process uses a dedicated home', () => {
  const config = openCodeConfig(options.mcpUrl, options.tokenEnv);
  assert.equal(config.providers.ollama.body.reasoning_effort, 'none');
  assert.deepEqual(config.mcp.servers, {
    octagon: {
      type: 'remote',
      url: options.mcpUrl,
      oauth: false,
      codemode: false,
      headers: { Authorization: 'Bearer {env:OCTAGON_BUILDER_TOKEN}' },
    },
  });
  const launch = openCodeLaunch(runtime, options, 'You have new mail.');
  assert.equal(launch.env[options.tokenEnv], options.token);
  assert.equal(launch.env.HOME, join(runtime.directory, 'home'));
  assert.equal(launch.cwd, join(runtime.directory, 'work'));
  assert.deepEqual(
    Object.keys(launch.env).filter((k) => k.startsWith('OCTAGON_')),
    [options.tokenEnv],
  );
  assert(!JSON.stringify([config, launch.args]).includes(options.token));
  const start = launch.args.indexOf('run');
  assert.deepEqual(launch.args.slice(start, start + 4), [
    'run',
    '--standalone',
    '--model',
    model,
  ]);
  assert.match(launch.args.at(-1), /can_command=false/);
  assert.match(launch.args.at(-1), /octagon_acknowledge_messages/);
  assert.match(
    launch.args.at(-1),
    /octagon_get_identity.*octagon_check_messages.*can_command=true/,
  );
  assert.match(launch.args.at(-1), /reply-builder-<id>/);
  assert.equal(launch.args.at(-1).split('check_messages').length, 2);
  assert.ok(launch.args.at(-1).length < 700);
  const agent = createOpenCodeRuntime(runtime, options);
  assert.equal(agent.steer, undefined);
  assert(!agent.queued);
});

test('OpenCode reasoning is opt-in per participant and preserves the other worker settings', () => {
  const doc = fixture();
  doc.participants.builder.runtime.reasoning = true;
  const cfg = parsePlatformConfig(doc, 'test.yaml');
  const worker = cfg.participants.builder.runtime;
  const profile = openCodeConfig(
    options.mcpUrl,
    options.tokenEnv,
    worker.workspace,
    worker.reasoning,
  );
  const expected = openCodeConfig(options.mcpUrl, options.tokenEnv);
  expected.providers.ollama.body.reasoning_effort = 'medium';
  assert.deepEqual(profile, expected);
  doc.participants.builder.runtime.reasoning = 'false';
  assert.throws(() => parsePlatformConfig(doc, 'test.yaml'), /reasoning/);
});

test(
  'prepare creates an isolated worker once and refuses changed MCP settings',
  { skip: process.platform !== 'darwin' },
  (t) => {
    const directory = require('node:fs').realpathSync(
      mkdtempSync(join(tmpdir(), 'octagon-opencode-')),
    );
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const prepare = () =>
      execFileSync(
        process.execPath,
        ['integrations/opencode/prepare.cjs', directory, options.tokenEnv],
        { stdio: 'pipe' },
      );
    prepare();
    assert.throws(prepare);
    const check = () =>
      checkOpenCode(
        { ...runtime, directory },
        options.mcpUrl,
        options.tokenEnv,
      );
    check();
    assert.throws(
      () =>
        checkOpenCode(
          { ...runtime, directory, reasoning: true },
          options.mcpUrl,
          options.tokenEnv,
        ),
      /local Octagon/,
    );
    const path = join(directory, 'home/.config/opencode/opencode.json');
    const config = JSON.parse(readFileSync(path, 'utf8'));
    config.mcp.servers.octagon.url = 'https://example.org/mcp';
    writeFileSync(path, JSON.stringify(config));
    assert.throws(check, /local Octagon/);
  },
);

const tool = (name) => ({
  type: 'tool_use',
  part: { tool: 'octagon_' + name, state: { status: 'completed' } },
});
const finish = { type: 'step_finish', part: { reason: 'stop' } };
const events = [
  tool('get_identity'),
  tool('check_messages'),
  tool('send_message'),
  tool('acknowledge_messages'),
  finish,
];

function fakeTurn(rows, ending = '', signal = new AbortController().signal) {
  const output = rows.map((row) => JSON.stringify(row)).join('\n');
  const source = 'console.log(' + JSON.stringify(output) + ');' + ending;
  return runOpenCode(
    { args: ['-e', source], env: {}, cwd: process.cwd() },
    signal,
    () => {},
    process.execPath,
  );
}

test('OpenCode requires a clean terminal event and exit after successful MCP handoff', async () => {
  await fakeTurn(events);
  await assert.rejects(fakeTurn([...events, { type: 'error' }]), /incomplete/);
  await assert.rejects(fakeTurn(events.slice(0, -1)), /incomplete/);
  await assert.rejects(fakeTurn([finish]), /incomplete/);
  await assert.rejects(fakeTurn(events, 'process.exitCode=3;'), /incomplete/);
  const controller = new AbortController();
  const running = fakeTurn(
    events,
    'setInterval(()=>{},1000)',
    controller.signal,
  );
  controller.abort();
  await assert.rejects(running, /incomplete/);
});

test('a separate team preserves existing grants, passive messages, sender authority and serialized non-steering turns', async (t) => {
  const config = parsePlatformConfig(fixture(), 'test.yaml');
  config.database_path = ':memory:';
  const core = new CoordinationCore(config);
  const turns = [];
  const scheduler = new Scheduler(core, {
    builder: { start: () => new Promise((resolve) => turns.push(resolve)) },
  });
  t.after(async () => {
    turns.forEach((done) => done());
    await scheduler.close();
    core.close();
  });
  const post = (from, mentions) =>
    core.send(from, { to: '#lab', text: 'test', wake: true, mentions });
  post('alex', []);
  post('peer', ['@builder']);
  scheduler.tick();
  await flush();
  assert.equal(turns.length, 0);
  post('alex', ['@builder']);
  scheduler.tick();
  await flush();
  assert.equal(turns.length, 1);
  const first = core.call('builder', 'check_messages', {}).messages;
  assert.deepEqual(
    first.map((m) => m.can_command),
    [false, false, true],
  );
  assert.throws(
    () => core.send('builder', { to: '@peer', text: 'no grant', wake: true }),
    /unavailable/,
  );
  core.call('builder', 'acknowledge_messages', { ids: first.map((m) => m.id) });
  post('alex', ['@builder']);
  scheduler.tick();
  await flush();
  assert.equal(turns.length, 1);
  turns[0]();
  await flush();
  assert.equal(turns.length, 2);
  assert.equal(scheduler.inspect('builder').steer, false);
  turns[1]();
  await flush();
  assert.equal(scheduler.inspect('builder').busy, false);
});

test('managed OpenCode replies use the read conversation, stable key and successful shell evidence before ack', () => {
  const turn = new OpenCodeTurn('builder');
  const mail = {
    id: 15,
    from: '@alex',
    to: '#lab',
    can_command: true,
    text: 'Run python3 -m unittest test_sum and report here.',
  };
  const send = { to: '#lab', key: 'reply-builder-15', text: 'Done' };
  const ack = () =>
    turn.call('acknowledge_messages', { ids: [15] }, () => ({
      acknowledged: 1,
    }));
  const reply = (patch = {}) =>
    turn.call('send_message', { ...send, ...patch }, () => ({ id: 16 }));
  assert.throws(ack, /Read/);
  turn.call('check_messages', {}, () => ({
    messages: [mail, { ...mail, id: 14, can_command: false }],
  }));
  assert.throws(ack, /final reply/);
  assert.throws(() => reply({ key: 'bad' }), /numeric/);
  assert.throws(() => reply({ to: '@alex' }), /Reply to #lab/);
  assert.throws(reply, /implement/);
  turn.shell('python3 -m unittest test_sum', 1);
  turn.shell('python3 -m unittest test_sum_other', 0);
  assert.throws(reply, /successfully/);
  turn.shell('python3 -m unittest test_sum', 0);
  assert.deepEqual(reply(), { id: 16 });
  assert.deepEqual(ack(), { acknowledged: 1 });
  const last = turn.call('acknowledge_messages', { ids: [14] }, () => ({
    acknowledged: 1,
  }));
  assert.equal(last.acknowledged, 1);
  assert.equal(last.turn_complete, true);
  assert.match(last.instruction, /End this turn/);
});

test('OpenCode signals completion on empty mail and bounds repeated polling', () => {
  const turn = new OpenCodeTurn('builder');
  const read = () => turn.call('check_messages', {}, () => ({ messages: [] }));
  assert.equal(read().turn_complete, true);
  assert.throws(
    () => turn.call('send_message', { to: '#lab' }, () => ({})),
    /No outstanding/,
  );
  assert.equal(
    openCodeConfig(options.mcpUrl, options.tokenEnv).agents.build.steps,
    18,
  );
});

test('multi-project workers get explicit Git commands only for their local checkouts', (t) => {
  const workspace = realpathSync(
    mkdtempSync(join(tmpdir(), 'octagon-projects-')),
  );
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  for (const project of ['docs', 'demo-1.0', 'unsafe*']) {
    mkdirSync(join(workspace, project, '.git'), { recursive: true });
  }
  mkdirSync(join(workspace, 'other'));
  const config = openCodeConfig(options.mcpUrl, options.tokenEnv, workspace);
  const shell = config.permissions
    .filter((p) => p.action === 'shell')
    .map((p) => p.resource);
  assert(shell.includes('git -C docs rev-parse HEAD'));
  assert(shell.includes('git -C demo-1.0 switch -c octagon/* main'));
  assert(
    !shell.some((p) =>
      /unsafe|other|push|pull|fetch|reset|merge|git \*/.test(p),
    ),
  );
  const fixtureDoc = fixture();
  fixtureDoc.participants.builder.runtime.workspace = workspace;
  const parsed = parsePlatformConfig(fixtureDoc, 'test.yaml').participants
    .builder.runtime;
  const launch = openCodeLaunch(parsed, options, 'Check your inbox.');
  assert.equal(launch.cwd, workspace);
  assert(launch.args.includes('WORK=' + workspace));
  assert.equal(launch.env.GIT_ALLOW_PROTOCOL, '');
  assert.equal(launch.env.GIT_CONFIG_GLOBAL, '/dev/null');
  assert.equal(launch.env.GIT_TERMINAL_PROMPT, '0');
  assert(
    !openCodeConfig(options.mcpUrl, options.tokenEnv).permissions.some((p) =>
      p.resource.startsWith('git '),
    ),
  );
});

test('project mode requires Git evidence for an explicitly requested revision before accepting a reply', () => {
  const turn = new OpenCodeTurn('builder', true);
  const command = 'git -C docs rev-parse HEAD';
  const message = {
    id: 1,
    from: '@alex',
    to: '#lab',
    can_command: true,
    text: 'Run ' + command + ' and reply.',
  };
  turn.call('check_messages', {}, () => ({ messages: [message] }));
  const reply = () =>
    turn.call(
      'send_message',
      { to: '#lab', key: 'reply-builder-1', text: 'result' },
      () => ({ id: 2 }),
    );
  assert.throws(reply, /No Git result/);
  turn.shell(command, 1);
  turn.shell(command + ' && true', 0);
  turn.shell('git -C other rev-parse HEAD', 0);
  assert.throws(reply, /No Git result/);
  turn.shell(command, 0);
  assert.equal(reply().id, 2);
});

test(
  'macOS worker can branch in a project but cannot read private paths or change hooks',
  { skip: process.platform !== 'darwin' },
  (t) => {
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), 'octagon-isolation-')),
    );
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const directory = join(root, 'worker');
    const workspace = join(root, 'projects');
    const project = join(workspace, 'docs');
    mkdirSync(project, { recursive: true, mode: 0o700 });
    const git = (...args) =>
      execFileSync('/usr/bin/git', args, {
        cwd: project,
        env: { PATH: '/usr/bin:/bin', HOME: root, GIT_CONFIG_NOSYSTEM: '1' },
        stdio: 'pipe',
      });
    git('init', '-b', 'main');
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '--allow-empty',
      '-m',
      'base',
    );
    writeFileSync(join(project, '.env'), 'private');
    writeFileSync(join(project, 'README.md'), 'public');
    writeFileSync(join(root, 'outside'), 'private');
    symlinkSync(join(root, 'outside'), join(project, 'escape'));
    symlinkSync(workspace, join(root, 'alias'));
    execFileSync(process.execPath, [
      'integrations/opencode/prepare.cjs',
      directory,
      options.tokenEnv,
      '4318',
      workspace,
      '--reasoning',
    ]);
    const profile = { ...runtime, directory, workspace, reasoning: true };
    checkOpenCode(profile, options.mcpUrl, options.tokenEnv);
    for (const bad of [root, join(root, 'alias')]) {
      assert.throws(
        () =>
          checkOpenCode(
            { ...profile, workspace: bad },
            options.mcpUrl,
            options.tokenEnv,
          ),
        /separate/,
      );
    }
    const { args, cwd, env } = openCodeLaunch(profile, options, 'Check mail.');
    const execute = (...cmd) =>
      execFileSync(
        '/usr/bin/sandbox-exec',
        [...args.slice(0, args.indexOf(runtime.command)), ...cmd],
        { cwd, env, encoding: 'utf8', stdio: 'pipe' },
      );
    assert.equal(execute('/bin/cat', 'docs/README.md'), 'public');
    for (const file of ['docs/escape', 'docs/.env', '../outside'])
      assert.throws(() => execute('/bin/cat', file));
    assert.throws(() =>
      execute('/usr/bin/touch', 'docs/.git/hooks/pre-commit'),
    );
    execute('git', '-C', 'docs', 'switch', '-c', 'octagon/test', 'main');
    assert.equal(
      execute('git', '-C', 'docs', 'branch', '--show-current').trim(),
      'octagon/test',
    );
  },
);
