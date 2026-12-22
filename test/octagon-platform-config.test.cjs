const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} = require('node:fs');
const { join, resolve } = require('node:path');
const { tmpdir } = require('node:os');
const { parse } = require('yaml');
const {
  parsePlatformConfig,
  participantTokens,
} = require('../dist/platform/config');
const { CoordinationCore } = require('../dist/platform/core');
const { Scheduler } = require('../dist/platform/scheduler');

const sample = () => parse(readFileSync('platform.example.yaml', 'utf8'));
const parseConfig = (value) =>
  parsePlatformConfig(value, '/settings/agents.yaml');
const env = {
  OCTAGON_ALEX_TOKEN: 'a'.repeat(30),
  OCTAGON_BLAIR_TOKEN: 'b'.repeat(30),
  OCTAGON_CASEY_TOKEN: 'c'.repeat(30),
};

test('the example runs without providers or Discord, resolves paths and expands teams', () => {
  const config = sample();
  config.rooms.workshop.members = ['alex'];
  const c = parseConfig(config);
  assert.equal(c.database_path, '/settings/data/platform.sqlite');
  assert.deepEqual(c.rooms.workshop.members, ['alex', 'blair', 'casey']);
  assert.equal(c.participants.blair.runtime.type, 'manual');
  assert.equal(participantTokens(c, env).size, 3);
  delete config.server;
  config.participants.blair.runtime = {
    type: 'codex',
    model: 'sample',
    workspace: '../worker',
  };
  assert.equal(
    parseConfig(config).participants.blair.runtime.workspace,
    '/worker',
  );
  assert.equal(parseConfig(config).server.host, '127.0.0.1');
});

test('configuration failures reject invalid grants, cross-references, binds and credentials without leaking values', () => {
  const reject = (mutate, pattern) => {
    const c = sample();
    mutate(c);
    assert.throws(() => parseConfig(c), pattern);
  };
  reject(
    (c) => (c.rooms.workshop.members = ['ghost']),
    /rooms.workshop.members/,
  );
  reject((c) => (c.rooms.workshop.teams = ['unknown']), /rooms.workshop.teams/);
  reject((c) => c.teams.engineering.push('missing'), /teams.engineering/);
  reject((c) => (c.participants.blair.block = ['missing']), /blair.block/);
  reject((c) => (c.participants.casey.role = 'missing'), /casey.role/);
  reject((c) => (c.roles.engineer.wake[0].to = ['ghost']), /engineer.wake/);
  reject((c) => (c.roles.engineer.wake[0].scope = 'all'), /engineer.wake/);
  reject(
    (c) => (c.participants.constructor = c.participants.alex),
    /participants/,
  );
  reject((c) => (c.server.host = '0.0.0.0'), /allowed_hosts/);
  reject(
    (c) => (c.server.public_url = 'https://localhost/something'),
    /HTTPS origin/,
  );
  reject(
    (c) => (c.server.public_url = 'https://not-listed.example'),
    /allowed_hosts/,
  );
  reject(
    (c) =>
      (c.participants.blair.runtime = {
        type: 'openai',
        model: 'x',
        api_key_env: 'KEY',
      }),
    /public_url/,
  );
  reject(
    (c) =>
      (c.participants.blair.runtime = {
        type: 'webhook',
        url_env: 'X',
        secret_env: 'Y',
        secret: 'never-show-this',
      }),
    (error) => !error.message.includes('never-show-this'),
  );
  for (const host of ['::1', '192.0.2.1']) {
    reject((c) => {
      c.server.host = host;
      c.server.allowed_hosts = ['127.0.0.1'];
      c.participants.blair.runtime = {
        type: 'codex',
        model: 'x',
        workspace: '.',
      };
    }, /loopback/);
  }
  const c = parseConfig(sample());
  assert.throws(() => participantTokens(c, {}), /OCTAGON_ALEX_TOKEN/);
  assert.throws(
    () =>
      participantTokens(c, {
        ...env,
        OCTAGON_BLAIR_TOKEN: env.OCTAGON_ALEX_TOKEN,
      }),
    /distinct/,
  );
  assert.throws(
    () => participantTokens(c, { ...env, OCTAGON_CASEY_TOKEN: 'unsafe' }),
    /24 characters/,
  );
  c.participants.casey.runtime = {
    type: 'webhook',
    url_env: 'HOOK',
    secret_env: 'SECRET',
    steer: true,
  };
  assert.throws(
    () =>
      participantTokens(c, {
        ...env,
        HOOK: 'http://unsafe.example.org',
        SECRET: 'test',
      }),
    /HTTPS/,
  );
  assert.throws(
    () =>
      participantTokens(c, {
        ...env,
        HOOK: 'https://server.example.org',
        SECRET: env.OCTAGON_ALEX_TOKEN,
      }),
    /reuse/,
  );
});

test('init, offline validation, and the operator dispatch commands use the versioned CLI', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'octagon-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));

  function cli(path, ...args) {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [resolve(path), ...args],
      { cwd, encoding: 'utf8', env: { PATH: process.env.PATH } },
    );
    return { status, stdout, stderr };
  }

  const init = () => cli('scripts/init-platform.cjs');
  const run = (...args) => cli('dist/octagon/main.js', ...args);
  assert.equal(init().status, 0);
  const dotenv = readFileSync(join(cwd, '.env'), 'utf8');
  assert.equal(init().status, 1);
  assert.equal(readFileSync(join(cwd, '.env'), 'utf8'), dotenv);
  assert.equal(run('--check').status, 0);
  assert.equal(existsSync(join(cwd, 'data')), false);
  assert.equal(run('--review').status, 1);
  assert.equal(existsSync(join(cwd, 'data')), false);
  const config = parsePlatformConfig(sample(), join(cwd, 'octagon.yaml'));
  const core = new CoordinationCore(config);
  const scheduler = new Scheduler(core, {
    blair: {
      async start() {
        throw new Error('unknown');
      },
    },
  });
  core.call('alex', 'send_message', {
    to: '@blair',
    wake: true,
    text: 'Private body',
  });
  scheduler.tick();
  await new Promise((r) => setImmediate(r));
  await scheduler.close();
  core.close();
  const review = run('--review');
  assert.equal(review.status, 0, review.stderr);
  assert.ok(!review.stdout.includes('Private body'));
  const [entry] = JSON.parse(review.stdout);
  assert.equal(entry.agent, 'blair');
  assert.equal(run('--resolve', String(entry.id)).status, 0);
  assert.deepEqual(JSON.parse(run('--review').stdout), []);
  assert.equal(run('--retry', String(entry.id)).status, 1);
  writeFileSync(join(cwd, 'octagon.yaml'), 'version: 8\nversion: 7\n');
  assert.match(run('--check').stderr, /Invalid Octagon YAML/);
  writeFileSync(
    join(cwd, 'octagon.yaml'),
    readFileSync('octagon.example.yaml'),
  );
  writeFileSync(
    join(cwd, '.env'),
    'KINDROID_API_KEY=test\nAGENT_DISCORD_BOT_TOKEN=test-token\n',
  );
  assert.equal(run('--check').status, 0);
});
