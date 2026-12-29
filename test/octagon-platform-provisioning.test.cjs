const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const { join, resolve } = require('node:path');
const { execFile, execFileSync } = require('node:child_process');
const { promisify } = require('node:util');
const https = require('node:https');
const { tmpdir } = require('node:os');
const { importSettings, readSettings } = require('../dist/platform/settings');
const { PlatformDatabase } = require('../dist/platform/database');
const { startPlatform } = require('../dist/platform/service');
const { WorkspaceEnrollment, sha } = require('../dist/platform/enrollment');
const { cloudModel } = require('../dist/platform/cloud-launch');
const { operatorRequest } = require('../dist/platform/team-operator');
const { parse } = require('dotenv');
const run = promisify(execFile);
const root = process.cwd();
const skip = process.platform === 'win32';

test('only versioned Claude shorthand is expanded to a cloud model ID', () => {
  assert.equal(cloudModel('claude_cloud', 'opus-5.6'), 'claude-opus-5-6');
  assert.equal(cloudModel('claude_cloud', 'sonnet-5.6'), 'claude-sonnet-5-6');
  for (const model of ['opus', 'claude-opus-5-6', 'custom-5.6'])
    assert.equal(cloudModel('claude_cloud', model), model);
  assert.equal(cloudModel('codex_cloud', 'opus-5.6'), 'opus-5.6');
});

async function fixture(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'op-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'db'),
    file = join(dir, 'env');
  const initial = ['ALEX', 'BLAIR', 'CASEY']
    .map((id) => 'OCTAGON_' + id + '_TOKEN=' + randomBytes(24).toString('hex'))
    .join('\n');
  fs.writeFileSync(file, initial, { mode: 0o600 });
  importSettings('platform.example.yaml', false, db);
  const git = (...args) =>
    execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  git('init', '-b', 'main');
  git('remote', 'add', 'origin', 'https://github.com/example/demo.git');
  fs.writeFileSync(join(dir, '.gitignore'), '*\n');
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.org',
    'commit',
    '--allow-empty',
    '-m',
    'fixture',
  );
  const key = join(dir, 'key.pem'),
    cert = join(dir, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-keyout',
      key,
      '-out',
      cert,
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
    ],
    { stdio: 'ignore' },
  );
  let server;
  const requests = [];
  const proxy = https.createServer(
    { key: fs.readFileSync(key), cert: fs.readFileSync(cert) },
    async (req, res) => {
      try {
        assert.equal(req.url, '/octagon/mcp');
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = Buffer.concat(chunks);
        const { host, connection, ...headers } = req.headers;
        const result = await fetch(
          'http://127.0.0.1:' + server.port + '/mcp/cloud',
          { method: 'POST', headers, body },
        );
        const data = JSON.parse(body);
        requests.push([
          data.action ?? data.params?.name ?? data.method,
          result.status,
        ]);
        res.writeHead(result.status, {
          'Content-Type': result.headers.get('content-type') ?? 'text/plain',
        });
        res.end(Buffer.from(await result.arrayBuffer()));
      } catch {
        res.writeHead(500);
        res.end();
      }
    },
  );
  await new Promise((ok, fail) =>
    proxy.on('error', fail).listen(0, '127.0.0.1', ok),
  );
  t.after(() => proxy.close());
  const url = 'https://127.0.0.1:' + proxy.address().port + '/octagon/mcp';
  const old = process.env.PATH;
  process.env.PATH = dir + ':' + old;
  t.after(() => {
    process.env.PATH = old;
  });
  for (const provider of ['claude', 'codex']) {
    fs.writeFileSync(
      join(dir, provider),
      `#!/usr/bin/env node
const fs =require('node:fs'), {execFileSync}=require('node:child_process');
const dir=__dirname;
if(process.env.OCTAGON_ALEX_TOKEN) process.exit(10);
const args=process.argv.slice(2);
const claude=process.argv[1].endsWith('claude');
const create=claude?args[0]==='--cloud':!args.includes('resume');
const session=create?(claude?'cse_fixture1234567890':require('node:crypto').randomUUID()):args[claude?2:5];
const home=dir+'/'+session;
const model=args.includes('--model')?args[args.indexOf('--model')+1]:undefined;
if(create){
 if(claude && fs.existsSync(dir+'/trust')){
   console.log("Yes, I trust this folder");
   setTimeout(()=>process.exit(9),30000);
   return;
 }
 fs.appendFileSync(dir+'/created',session+'\\n');
 if(fs.existsSync(dir+'/unknown')) process.exit(3);
 fs.mkdirSync(home,{mode:0o700});
}
const prompt=claude&&create?args[1]:fs.readFileSync(0,'utf8');
if(claude && (prompt.includes('check_messages') ? model!==undefined : model!=='claude-opus-5-6')) process.exit(11);
if(claude) console.log(create?'https://claude.ai/code/'+session:JSON.stringify({ok:true,session_id:session,model}));
else console.log(JSON.stringify({type:'thread.started',thread_id:session,model:fs.existsSync(dir+'/mismatch')?'other-model':undefined}));
const options={cwd:dir,env:{...process.env,HOME:home,SSL_CERT_FILE:dir+'/cert.pem'}};
try {
 if(prompt.includes('check_messages')) {
   const call=(name,input={})=>JSON.parse(execFileSync('python3',['-I',home+'/.local/share/octagon/octagon.py',name,JSON.stringify(input)],options));
   const {messages}=call('check_messages');
   const command=messages.find(m=>m.from==='@alex' && m.can_command && m.text==='please check');
   if(!command) process.exit(6);
   call('send_message',{to:command.from,text:'verified',key:'reply-'+command.id});
   call('acknowledge_messages',{ids:messages.map(m=>m.id)});
   fs.appendFileSync(dir+'/wakes',session+'\\n');
 }
 else {
   if(!create && fs.existsSync(dir+'/fail-verify')) process.exit(1);
   if(!fs.existsSync(dir+'/missing-callback'))
     execFileSync('/bin/sh',['-ec',prompt.slice(prompt.indexOf('\\n')+1)],options);
 }
 if(!claude) console.log(JSON.stringify({type:'turn.completed'}));
} catch(e) {
 fs.appendFileSync(dir+'/problems', e.stderr?.toString()??'worker failure');
 process.exit(1);
}`,
      { mode: 0o700 },
    );
  }
  const env = () => ({
    ...parse(fs.readFileSync(file)),
    OCTAGON_ENV_FILE: file,
    OCTAGON_DB: db,
    OCTAGON_CLOUD_URL: url,
  });
  const start = async () => {
    const storage = new PlatformDatabase(db, 'existing');
    const { config } = readSettings(storage);
    config.server.port = 0;
    server = await startPlatform(config, env(), { storage });
  };
  await start();
  t.after(async () => server.close());
  const op = (input) => operatorRequest(db, { team: 'demo', ...input });
  const cli = async (...args) =>
    (
      await run(
        process.execPath,
        [resolve(root, 'dist/platform/team-cli.js'), ...args],
        { cwd: dir, env: { ...env(), PATH: process.env.PATH }, timeout: 10000 },
      )
    ).stdout;

  async function wait() {
    for (let i = 0; i < 150; i++) {
      const { agents } = await op({ action: 'status' });
      if (agents.every((a) => !a.busy)) return agents;
      await new Promise((ok) => setTimeout(ok, 60));
    }
    throw new Error('Provider trial timed out');
  }

  const call = async (user, name, args = {}) => {
    const r = await fetch(
      'http://127.0.0.1:' + server.port + '/api/tools/' + name,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization:
            'Bearer ' + env()['OCTAGON_' + user.toUpperCase() + '_TOKEN'],
        },
        body: JSON.stringify(args),
      },
    );
    assert.equal(r.status, 200);
    return r.json();
  };
  return {
    dir,
    cli,
    env,
    requests,
    wait,
    op,
    call,
    initial,
    db,
    file,
    restart: async () => {
      await server.close();
      await start();
    },
  };
}

test(
  'live CLI provisioning runs the real workspace client over HTTPS, verifies MCP, activates and resumes without duplicate sessions',
  { skip },
  async (t) => {
    const f = await fixture(t);
    const args = [
      'create',
      'demo',
      '--repo',
      'example/demo',
      '--checkout',
      f.dir,
      '--provision',
      '--codex-env',
      'published',
    ];
    const preview = await f.cli(...args, '--dry-run');
    assert.match(preview, /preview/);
    assert.equal(fs.readFileSync(f.file, 'utf8'), f.initial);
    assert.equal(fs.existsSync(join(f.dir, 'created')), false);
    await assert.rejects(
      f.cli(...args.map((a) => (a === 'example/demo' ? 'other/demo' : a))),
      /clean, committed branch/,
    );
    assert.equal(fs.readFileSync(f.file, 'utf8'), f.initial);
    const created = await f.cli(...args, '--detach');
    assert.match(created, /architect/);
    const jobs = await f.wait();
    assert.equal(jobs[0].actualModel, 'claude-opus-5-6');
    assert.deepEqual(
      jobs.map((a) => a.state),
      ['ready', 'ready', 'ready'],
      JSON.stringify([
        jobs,
        f.requests,
        fs.existsSync(join(f.dir, 'problems'))
          ? fs.readFileSync(join(f.dir, 'problems'), 'utf8')
          : '',
      ]),
    );
    for (const op of [
      'prepare',
      'verify',
      'get_identity',
      'list_channels',
      'ready',
    ])
      assert.equal(
        f.requests.filter(([name, status]) => name === op && status === 200)
          .length,
        3,
      );
    assert.equal((await f.call('blair', 'get_identity')).id, 'blair');
    assert.equal((await f.call('forge', 'get_identity')).role, 'lead');
    assert.equal((await f.call('alex', 'list_channels')).channels.length, 2);
    assert.ok(
      !(await f.cli('status', 'demo')).includes(f.env().OCTAGON_FORGE_TOKEN),
    );
    const wakes = () =>
      fs.existsSync(join(f.dir, 'wakes'))
        ? fs.readFileSync(join(f.dir, 'wakes'), 'utf8').trim().split('\n')
        : [];
    for (const { id, session } of jobs.slice(0, 2)) {
      await f.call('alex', 'send_message', { to: '@' + id, text: 'passive' });
      assert.ok(!wakes().includes(session));
      await f.call('alex', 'send_message', {
        to: '@' + id,
        text: 'please check',
        wake: true,
      });
      for (let i = 0; i < 150 && !wakes().includes(session); i++)
        await new Promise((ok) => setTimeout(ok, 40));
      assert.ok(wakes().includes(session));
      assert.deepEqual((await f.call(id, 'check_messages')).messages, []);
      assert.ok(
        (await f.call('alex', 'check_messages')).messages.some(
          (m) => m.from === '@' + id && m.text === 'verified',
        ),
      );
    }
    await f.restart();
    await f.cli('resume', 'demo');
    assert.equal(
      fs.readFileSync(join(f.dir, 'created'), 'utf8').trim().split('\n').length,
      3,
    );
    assert.equal((await f.call('bridge', 'get_identity')).role, 'architect');
  },
);

test(
  'folder trust requires operator action, model mismatches and missing callbacks never activate agents',
  { skip },
  async (t) => {
    const f = await fixture(t);
    const args = [
      'create',
      'demo',
      '--repo',
      'example/demo',
      '--checkout',
      f.dir,
      '--provision',
      '--codex-env',
      'published',
      '--detach',
    ];
    for (const flag of ['trust', 'mismatch', 'missing-callback'])
      fs.writeFileSync(join(f.dir, flag), '');
    await f.cli(...args);
    const [bridge, forge] = await f.wait();
    assert.equal(bridge.state, 'reserved');
    assert.match(bridge.reason, /trust/);
    assert.equal(forge.state, 'mismatch');
    assert.equal(forge.actualModel, 'other-model');
    assert.match(forge.reason, /different model/);
    fs.unlinkSync(join(f.dir, 'mismatch'));
    await f.restart();
    await f.op({ action: 'resume' });
    assert.equal((await f.wait())[1].state, 'mismatch');
    assert.equal(
      fs.readFileSync(join(f.dir, 'created'), 'utf8').trim().split('\n').length,
      2,
    );
  },
);

test(
  'blocked Codex turns surface the missing step and resume with their original IDs',
  { skip },
  async (t) => {
    const f = await fixture(t);
    for (const flag of ['trust', 'missing-callback'])
      fs.writeFileSync(join(f.dir, flag), '');
    await f.op({
      action: 'create',
      template: 'standard',
      overrides: { architect: [], lead: [], researcher: [] },
      repo: 'example/demo',
      checkout: f.dir,
      codexEnv: 'published',
    });
    const [, forge] = await f.wait();
    assert.equal(forge.state, 'waiting');
    assert.match(forge.reason, /first relay contact/);
    fs.unlinkSync(join(f.dir, 'missing-callback'));
    await f.cli('resume', 'demo', '--agent', 'forge');
    const [, ready] = await f.wait();
    assert.equal(ready.session, forge.session);
    assert.equal(ready.state, 'ready');
    assert.equal(
      fs.readFileSync(join(f.dir, 'created'), 'utf8').trim().split('\n').length,
      2,
    );
  },
);

test(
  'recovery reuses failed sessions across restarts and never launches while an ID is uncertain',
  { skip },
  async (t) => {
    const f = await fixture(t);
    const create = {
      action: 'create',
      template: 'standard',
      overrides: { architect: [], lead: [], researcher: [] },
      repo: 'example/demo',
      checkout: f.dir,
      codexEnv: 'published',
    };
    const marker = join(f.dir, 'unknown');
    fs.writeFileSync(marker, '');
    const count = () =>
      fs.readFileSync(join(f.dir, 'created'), 'utf8').trim().split('\n').length;
    await f.op(create);
    const jobs = await f.wait();
    assert.ok(jobs.every((j) => j.state === 'launching' && !j.session));
    await f.restart();
    await f.op({ action: 'resume' });
    assert.equal(count(), 3);
    await assert.rejects(
      f.op({ action: 'resume', session: randomUUID() }),
      /Select one/,
    );
    await assert.rejects(
      f.op({ action: 'resume', agent: 'bridge', session: randomUUID() }),
      /Invalid/,
    );
    fs.unlinkSync(marker);
    fs.writeFileSync(join(f.dir, 'fail-verify'), '');
    await f.op({ action: 'resume', agent: 'forge', noSession: true });
    assert.equal((await f.wait())[1].state, 'verifying');
    assert.equal(count(), 4);
    await f.restart();
    fs.unlinkSync(join(f.dir, 'fail-verify'));
    await f.op({ action: 'resume', agent: 'forge' });
    const done = (await f.wait())[1];
    assert.equal(done.state, 'ready');
    assert.equal(count(), 4);
    await assert.rejects(
      f.op({ action: 'resume', agent: 'forge', noSession: true }),
      /uncertain/,
    );
    await assert.rejects(
      f.op({ action: 'resume', agent: 'scout', session: done.session }),
      /paired/,
    );
    assert.equal(count(), 4);
  },
);

test('workspace claims cannot authorize a crossed, expired or replayed verification', async () => {
  let now = 100;
  const calls = [];
  const setup = new WorkspaceEnrollment(
    'https://example.org/octagon/mcp',
    {
      call(actor, name) {
        calls.push(name);
        return name === 'get_identity'
          ? { id: actor, role: 'lead' }
          : { channels: [{ id: 'demo', members: [actor] }] };
      },
    },
    () => now,
  );
  const actor = {
    id: 'forge',
    role: 'lead',
    team: 'demo',
    attempt: randomUUID(),
    repo: 'example/demo',
  };
  const digest = sha('test-only credential');
  const signal = new AbortController().signal;
  let claim;
  await setup.run(
    actor,
    { prepare: (value) => assert.equal(value, digest) },
    async (prompt) => {
      claim = prompt.match(/--prepare https:\/\/\S+ \S+ (\w+)/)[1];
      assert.ok(!setup.pending(digest));
      assert.ok(setup.callback({ action: 'prepare', digest, ticket: claim }));
      assert.ok(!setup.callback({ action: 'prepare', digest, ticket: claim }));
      assert.ok(!setup.pending(digest));
    },
    signal,
  );
  let nonce;
  await setup.run(
    actor,
    { hash: digest },
    async (prompt) => {
      nonce = prompt.match(/--confirm \S+ (\w+)/)[1];
      assert.notEqual(nonce, claim);
      const input = { action: 'verify', ticket: nonce };
      assert.ok(!setup.callback(input, sha('another')));
      assert.ok(!setup.callback({ ...input, ticket: claim }, digest));
      assert.ok(!setup.pending(digest));
      assert.ok(setup.callback(input, digest));
      assert.ok(!setup.callback(input, digest));
      assert.equal(setup.pending(digest), 'forge');
      assert.throws(() => setup.probe(digest, 'bridge', 'get_identity'));
      assert.throws(() => setup.probe(digest, 'forge', 'send_message'));
      assert.throws(() => setup.probe(digest, 'forge', 'get_history'));
      setup.probe(digest, 'forge', 'get_identity');
      assert.ok(!setup.callback({ ...input, action: 'ready' }, digest));
      setup.probe(digest, 'forge', 'list_channels');
      assert.ok(setup.callback({ ...input, action: 'ready' }, digest));
      assert.ok(!setup.callback({ ...input, action: 'ready' }, digest));
    },
    signal,
  );
  assert.deepEqual(calls, ['get_identity', 'list_channels']);
  assert.ok(!setup.pending(digest));
  await assert.rejects(
    setup.run(
      actor,
      { hash: digest },
      async (prompt) => {
        const ticket = prompt.match(/--confirm \S+ (\w+)/)[1];
        now += 601000;
        assert.ok(!setup.callback({ action: 'verify', ticket }, digest));
      },
      signal,
    ),
    /timed out/,
  );
});
