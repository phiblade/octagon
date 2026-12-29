const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHash, randomBytes } = require('node:crypto');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const {
  Client,
  StreamableHTTPClientTransport,
} = require('@modelcontextprotocol/client');
const { createCloudRuntime } = require('../dist/platform/cloud');
const { parsePlatformConfig } = require('../dist/platform/config');
const { startPlatform } = require('../dist/platform/service');
const { SteerUnavailableError } = require('../dist/platform/scheduler');

const sessions = {
  claude_cloud: 'session_abcdefghijklmnopqrstuv1234',
  codex_cloud: '01234567-89ab-cdef-1234-567890abcdef',
};
const hash = (s) => createHash('sha256').update(s).digest('hex');

function agent(type, credential) {
  return {
    name: type,
    role: 'worker',
    token_env: type.toUpperCase(),
    runtime: {
      type,
      session_id: sessions[type],
      token_sha256: hash(credential),
    },
  };
}

function cloudHelper(t, onReminder, onStatus) {
  const dir = mkdtempSync(join(tmpdir(), 'octagon-attached-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const steer_command = join(dir, 'cloud');
  writeFileSync(
    steer_command,
    `#!/usr/bin/env node
const assert=require('node:assert/strict');
if (process.argv[2] === '--status') {
  const request = JSON.parse(require('node:fs').readFileSync(0,'utf8'));
  assert.deepEqual(request, {thread:${JSON.stringify(sessions.codex_cloud)},turn:'t1'});
  ${onStatus ?? "throw new Error('unsupported')"}
  return;
}
const lines = require('node:readline').createInterface({input:process.stdin});
let thread;
function emit(event) { console.log(JSON.stringify({thread,turn:'t1',...event})); }
function complete(turn='t1') { emit({type:'completed',turn}); lines.close(); process.stdin.destroy(); }
lines.on('line',line=>{
  const input=JSON.parse(line);
  assert.equal(process.argv.length,2);
  assert.equal(process.env.OCTAGON_MCP_TOKEN,undefined);
  assert.match(input.prompt,/check_messages/);
  assert.match(input.prompt,/can_command=true/);
  assert.match(input.prompt,/role instructions/);
  assert.doesNotMatch(input.prompt,/private-test-message/);
  if(!thread){
    assert.equal(input.thread,${JSON.stringify(sessions.codex_cloud)});
    thread=input.thread;
    process.stdout.write('{"type":"star');
    console.log('ted","thread":"'+thread+'","turn":"t1","canCheck":${!!onStatus}}');
    return;
  }
  assert.equal(input.expected,'t1');
  assert.match(input.id,/^[0-9a-f-]{36}$/);
  const id=input.id;
  ${onReminder}
});
`,
    { mode: 0o700 },
  );
  return steer_command;
}

function attached(t, events, onReminder, onStatus) {
  const raw = agent('codex_cloud', 'private-digest');
  raw.runtime.steer_command = cloudHelper(t, onReminder, onStatus);
  const config = parsePlatformConfig(
    {
      version: 8,
      roles: { worker: {} },
      participants: { worker: raw },
    },
    'test.yaml',
  );
  return createCloudRuntime(
    config.participants.worker.runtime,
    'role instructions',
    (e) => events.push(e),
  );
}

test(
  'a wake-enabled chat DM steers a running Cloud worker without sending message bodies to the helper',
  { skip: process.platform === 'win32', timeout: 10000 },
  async (t) => {
    const { OctagonClient } = await import('../dist/chat/client/octagon.js');
    const worker = agent('codex_cloud', 'private-cloud');
    const grant = [{ scope: 'team', to: ['worker'] }];
    const raw = {
      version: 8,
      roles: {
        worker: { instructions: 'role instructions' },
        sender: { message: grant, wake: grant, steer: grant },
      },
      participants: {
        worker,
        alex: {
          kind: 'human',
          role: 'sender',
          name: 'Alex',
          token_env: 'ALEX_TOKEN',
        },
      },
      teams: { engineering: ['alex', 'worker'] },
    };
    worker.runtime.steer_command = 'relative';
    assert.throws(() => parsePlatformConfig(raw, 'test.yaml'), /steer_command/);
    worker.runtime.steer_command = cloudHelper(
      t,
      "emit({type:'steered',id}); complete();",
    );
    const config = parsePlatformConfig(raw, 'test.yaml');
    config.database_path = ':memory:';
    config.server.port = 0;
    const env = {
      ALEX_TOKEN: randomBytes(26).toString('hex'),
      CODEX_CLOUD: randomBytes(26).toString('hex'),
    };
    const events = [];
    const done = Promise.withResolvers();
    const app = await startPlatform(config, env, {
      log(event, actor) {
        assert.equal(actor, 'worker');
        events.push(event);
        if (
          event === 'dispatch_review' ||
          events.filter((e) => e === 'dispatch_completed').length === 2
        )
          done.resolve();
      },
    });
    const alex = new OctagonClient(
      'http://127.0.0.1:' + app.port,
      env.ALEX_TOKEN,
    );
    t.after(async () => {
      alex.close();
      await app.close();
    });
    for (const wake of [true, false, true]) {
      await alex.send({ to: '@worker', text: 'private-test-message', wake });
    }
    await done.promise;
    assert.deepEqual(app.review(), []);
    assert.deepEqual(events, [
      'dispatch_started',
      'dispatch_steering',
      'cloud_turn_steered',
      'dispatch_completed',
      'dispatch_completed',
    ]);
  },
);

test(
  'attached cloud steers the selected turn and follows an authorized start race',
  { skip: process.platform === 'win32' },
  async (t) => {
    for (const [response, event] of [
      ["emit({type:'steered',id}); complete();", 'cloud_turn_steered'],
      [
        "emit({type:'continued',id,previous:'t1',turn:'t2'}); complete('t2');",
        'cloud_follow_up_started',
      ],
    ]) {
      const events = [];
      const runtime = attached(t, events, response, 'assert.fail()');
      assert.ok(runtime.steerRequiresWake);
      const signal = AbortSignal.timeout(5000);
      const tracked = [];
      const start = runtime.start('wake', signal, (ref) => tracked.push(ref));
      await assert.rejects(runtime.start('second', signal), /already running/);
      await Promise.all([start, runtime.steer('steer', signal)]);
      assert.deepEqual(events, [event]);
      assert.deepEqual(
        tracked.map((ref) => ref.turn),
        event === 'cloud_follow_up_started' ? ['t1', 't2'] : ['t1'],
      );
      await assert.rejects(
        runtime.steer('late', signal),
        SteerUnavailableError,
      );
    }
  },
);

test(
  'attached cloud safely skips reminders overtaken by completion',
  { skip: process.platform === 'win32' },
  async (t) => {
    for (const response of [
      "emit({type:'inactive',id}); complete();",
      'complete();',
    ]) {
      const runtime = attached(t, [], response);
      const signal = AbortSignal.timeout(5000);
      await Promise.all([
        runtime.start('wake', signal),
        assert.rejects(runtime.steer('steer', signal), SteerUnavailableError),
      ]);
    }
  },
);

test(
  'attached cloud never confirms ambiguous turns or leaks helper output',
  { skip: process.platform === 'win32' },
  async (t) => {
    for (const response of [
      "emit({type:'steered',id,turn:'different'});",
      "emit({type:'steered',id,thread:'different'});",
      "emit({type:'steered',id:'different'});",
      "console.log('private-data');",
      'process.exit(0);',
    ]) {
      const runtime = attached(t, [], response);
      const signal = AbortSignal.timeout(5000);
      const results = await Promise.allSettled([
        runtime.start('wake', signal),
        runtime.steer('steer', signal),
      ]);
      for (const result of results) {
        assert.equal(result.status, 'rejected');
        assert.equal(
          result.reason.message,
          'Codex Cloud dispatch not confirmed',
        );
      }
    }
  },
);

test(
  'attached cloud abort settles start and pending steer without a retry',
  { skip: process.platform === 'win32' },
  async (t) => {
    const events = [];
    const runtime = attached(t, events, '');
    const ctrl = new AbortController();
    const work = Promise.allSettled([
      runtime.start('wake', ctrl.signal),
      runtime.steer('steer', ctrl.signal),
    ]);
    ctrl.abort();
    assert.ok((await work).every((r) => r.status === 'rejected'));
    assert.deepEqual(events, []);
  },
);

test(
  'a disconnected helper can prove completion via a read-only status request',
  { skip: process.platform === 'win32' },
  async (t) => {
    const events = [];
    const runtime = attached(
      t,
      events,
      "emit({type:'steered',id}); process.exitCode=20; lines.close(); process.stdin.destroy();",
      "console.log(JSON.stringify({...request,type:'completed'}));",
    );
    const signal = AbortSignal.timeout(5000);
    const tracked = [];
    const start = runtime.start('wake', signal, (ref) => tracked.push(ref));
    await Promise.all([
      assert.rejects(start, /not confirmed/),
      runtime.steer('steer', signal),
    ]);
    assert.deepEqual(tracked, [{ thread: sessions.codex_cloud, turn: 't1' }]);
    await runtime.recover(tracked[0], signal);
    assert.deepEqual(events, [
      'cloud_turn_steered',
      'cloud_stream_disconnected',
    ]);
    await assert.rejects(
      runtime.recover({ thread: 'reassigned', turn: 't1' }, signal),
      /could not be verified/,
    );
  },
);

test(
  'recovery waits through an outage and a running turn without a second prompt',
  { skip: process.platform === 'win32' },
  async (t) => {
    const delays = [];
    t.mock.method(require('node:timers/promises'), 'setTimeout', async (ms) => {
      delays.push(ms);
      assert.ok(delays.length <= 3);
    });
    const events = [];
    const runtime = attached(
      t,
      events,
      'assert.fail()',
      `
      const fs=require('node:fs');
      const path=__filename+'.checks';
      fs.appendFileSync(path,'x');
      const attempt=fs.statSync(path).size;
      if(attempt<=2) process.exit(1);
      console.log(JSON.stringify({...request,type:attempt===3?'running':'completed'}));
    `,
    );
    await runtime.recover(
      { thread: sessions.codex_cloud, turn: 't1' },
      AbortSignal.timeout(5000),
    );
    assert.deepEqual(delays, [5000, 10000, 15000]);
    assert.deepEqual(events, ['cloud_check_unavailable']);
  },
);

test(
  'recovery rejects unrelated, missing, failed or malformed turn results without logging provider data',
  { skip: process.platform === 'win32' },
  async (t) => {
    for (const fields of [
      { type: 'completed', thread: 'other' },
      { type: 'completed', turn: 'newer' },
      { type: 'missing' },
      { type: 'failed' },
      { type: 'private-data' },
      null,
    ]) {
      const events = [];
      const runtime = attached(
        t,
        events,
        '',
        fields
          ? `console.log(JSON.stringify({...request,...${JSON.stringify(fields)}}));`
          : "console.log('private-data');",
      );
      await assert.rejects(
        runtime.recover(
          { thread: sessions.codex_cloud, turn: 't1' },
          AbortSignal.timeout(5000),
        ),
        /could not be verified/,
      );
      assert.deepEqual(events, [
        'cloud_check_' +
          (['failed', 'missing'].includes(fields?.type)
            ? fields.type
            : 'invalid'),
      ]);
    }
  },
);

test(
  'a confirmed failure or request for input stops automatic recovery',
  { skip: process.platform === 'win32' },
  async (t) => {
    for (const code of [23, 24]) {
      const runtime = attached(
        t,
        [],
        `emit({type:'steered',id}); process.exitCode=${code}; lines.close(); process.stdin.destroy();`,
        'assert.fail()',
      );
      const refs = [];
      const signal = AbortSignal.timeout(5000);
      const start = runtime.start('wake', signal, (ref) => refs.push(ref));
      await Promise.all([
        assert.rejects(start, /not confirmed/),
        runtime.steer('steer', signal),
      ]);
      assert.deepEqual(refs, [
        { thread: sessions.codex_cloud, turn: 't1' },
        undefined,
      ]);
    }
  },
);

test('cloud sessions bind to distinct agent identities, independent of local credentials', async (t) => {
  const raw = {
    version: 8,
    roles: { worker: {} },
    participants: {
      first: agent('claude_cloud', 'first-cloud-test-secret'),
      second: agent('codex_cloud', 'second-cloud-test-secret'),
    },
  };
  const config = parsePlatformConfig(raw, 'test.yaml');
  const env = {
    CLAUDE_CLOUD: randomBytes(25).toString('hex'),
    CODEX_CLOUD: randomBytes(25).toString('hex'),
  };
  config.database_path = ':memory:';
  config.server.port = 0;
  const server = await startPlatform(config, env);
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.port;
  for (const [id, token] of [
    ['first', 'first-cloud-test-secret'],
    ['second', 'second-cloud-test-secret'],
  ]) {
    const client = new Client({ name: 'test', version: '1' });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(url + '/mcp/cloud'), {
          requestInit: { headers: { authorization: 'Bearer ' + token } },
        }),
      );
      const result = await client.callTool({
        name: 'get_identity',
        arguments: {},
      });
      assert.equal(result.structuredContent.id, id);
    } finally {
      await client.close();
    }
  }
  for (const [path, token] of [
    ['/mcp/cloud', env.CLAUDE_CLOUD],
    ['/mcp/cloud', 'unknown'],
    ['/mcp', 'first-cloud-test-secret'],
    ['/api/tools/get_identity', 'second-cloud-test-secret'],
    ['/api/command', 'second-cloud-test-secret'],
  ]) {
    const result = await fetch(url + path, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token },
    });
    assert.equal(result.status, 401);
  }
  raw.participants.second.runtime.token_sha256 =
    raw.participants.first.runtime.token_sha256;
  assert.throws(() => parsePlatformConfig(raw, 'test.yaml'), /unique/);
  raw.participants.second = agent('claude_cloud', 'different credential');
  assert.throws(() => parsePlatformConfig(raw, 'test.yaml'), /unique/);
  raw.participants.second.runtime.session_id = '--invalid';
  assert.throws(() => parsePlatformConfig(raw, 'test.yaml'), /session_id/);
});

for (const type of Object.keys(sessions)) {
  test(
    type +
      ' sends the generic reminder on stdin to the selected provider session and checks delivery',
    { skip: process.platform === 'win32' },
    async (t) => {
      const dir = mkdtempSync(join(tmpdir(), 'octagon-cloud-'));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const command = join(dir, 'provider');
      const session = sessions[type];
      const expected =
        type === 'claude_cloud'
          ? ['-p', '--cloud', session, '--output-format', 'json']
          : [
              'exec',
              '--cloud',
              '--skip-git-repo-check',
              '--json',
              'resume',
              session,
              '-',
            ];
      const install = (output) =>
        writeFileSync(
          command,
          `#!/usr/bin/env node
const assert = require('node:assert/strict');
const input=require('node:fs').readFileSync(0,'utf8');
assert.deepEqual(process.argv.slice(2),${JSON.stringify(expected)});
assert.ok(!process.env.OCTAGON_MCP_TOKEN);
assert.match(input,/Test role/);
assert.match(input,/Test reminder/);
assert.match(input,/octagon.py" check_messages/);
assert.match(input,/can_command=true/);
assert.match(input,/send_message.*stable key.*acknowledge_messages/);
assert.equal(input.split('check_messages').length,2);
assert.ok(input.length < 400);
process.stdout.write(${JSON.stringify(output)});
`,
          { mode: 0o700 },
        );
      const valid =
        type === 'claude_cloud'
          ? JSON.stringify({ ok: true, session_id: session })
          : [
              JSON.stringify({ type: 'thread.started', thread_id: session }),
              JSON.stringify({ type: 'turn.completed' }),
            ].join('\n');
      const runtime = createCloudRuntime(
        { ...agent(type, 'unused').runtime, command },
        'Test role',
      );
      const wake = () =>
        runtime.start('Test reminder', new AbortController().signal);
      install(valid);
      await wake();
      for (const invalid of [
        'credentials must never reach logs',
        valid.replace(session, 'wrong'),
        valid
          .replace('"ok":true', '"ok":false')
          .replace('turn.completed', 'turn.failed'),
      ]) {
        install(invalid);
        await assert.rejects(wake(), {
          message: 'Cloud session dispatch failed',
        });
      }
      await assert.rejects(
        runtime.start('Test reminder', AbortSignal.abort()),
        { name: 'AbortError' },
      );
    },
  );
}
