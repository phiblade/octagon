const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const {
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} = require('node:fs');
const { join, resolve } = require('node:path');
const { tmpdir } = require('node:os');
const { parse, stringify } = require('yaml');
const { createCodexRuntime } = require('../dist/platform/codex');
const {
  parsePlatformConfig,
  participantTokens,
} = require('../dist/platform/config');
const { CoordinationCore } = require('../dist/platform/core');
const { importSettings } = require('../dist/platform/settings');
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
  config.channels.workshop.members = ['alex'];
  const c = parseConfig(config);
  assert.equal(c.database_path, '/settings/data/platform.sqlite');
  assert.deepEqual(c.channels.workshop.members, ['alex', 'blair', 'casey']);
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

test('only Anthropic runtimes accept a positive integer token budget', () => {
  const config = sample();
  config.server.public_url = 'https://octagon.example.org';
  config.server.allowed_hosts = ['octagon.example.org'];
  const runtime = {
    type: 'anthropic',
    model: 'claude',
    api_key_env: 'KEY',
    max_tokens: 16384,
  };
  config.participants.casey.runtime = runtime;
  assert.equal(
    parseConfig(config).participants.casey.runtime.max_tokens,
    16384,
  );
  for (const invalid of [0, -1, 1.5, '8192']) {
    runtime.max_tokens = invalid;
    assert.throws(() => parseConfig(config), /max_tokens/);
  }
  runtime.type = 'openai';
  runtime.max_tokens = 8192;
  assert.throws(() => parseConfig(config), /unrecognized_keys/);
});

test('configuration failures reject invalid grants, cross-references, binds and credentials without leaking values', () => {
  const reject = (mutate, pattern) => {
    const c = sample();
    mutate(c);
    assert.throws(() => parseConfig(c), pattern);
  };
  reject(
    (c) => (c.channels.workshop.members = ['ghost']),
    /channels.workshop.members/,
  );
  reject(
    (c) => (c.channels.workshop.teams = ['unknown']),
    /channels.workshop.teams/,
  );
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

test('offline check detects moved workspaces and reset detaches only the named Codex thread', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'octagon-reset-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const path = join(cwd, 'octagon.yaml');
  const document = sample();
  for (const actor of ['blair', 'casey'])
    document.participants[actor].runtime = {
      type: 'codex',
      model: 'test',
      workspace: '.',
    };
  writeFileSync(path, stringify(document));
  const run = (...args) =>
    spawnSync(process.execPath, [resolve('dist/octagon/main.js'), ...args], {
      cwd,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, OCTAGON_CONFIG: path, ...env },
    });
  const config = parsePlatformConfig(document, path);
  importSettings(path, false, config.database_path);
  assert.equal(run('--check').status, 0);
  assert.equal(existsSync(config.database_path), true);
  const core = new CoordinationCore(config);
  const runtime = config.participants.blair.runtime;
  createCodexRuntime(core.db, 'blair', runtime, { instructions: '' });
  core.db
    .prepare('INSERT INTO platform_threads VALUES (?, ?, ?), (?, ?, ?)')
    .run(
      'blair',
      'missing-thread',
      join(cwd, 'old'),
      'casey',
      'keep-thread',
      cwd,
    );
  core.call('alex', 'send_message', {
    to: '@blair',
    text: 'pending',
    wake: true,
  });
  new Scheduler(core, {});
  core.db.exec(
    "INSERT INTO platform_dispatches(agent,kind,receipt_ids,state) VALUES ('blair','start','[1]','review')",
  );
  core.close();
  const check = run('--check');
  assert.equal(check.status, 1);
  assert.match(check.stderr, /--reset-thread blair/);
  for (const alias of ['alex', 'missing', 'constructor'])
    assert.equal(run('--reset-thread', alias).status, 1);
  assert.equal(run('--reset-thread', 'blair').status, 0);
  assert.equal(run('--reset-thread', 'blair').status, 1);
  assert.equal(run('--check').status, 0);
  assert.equal(JSON.parse(run('--review').stdout)[0].agent, 'blair');
  const reopened = new CoordinationCore(config);
  t.after(() => reopened.close());
  assert.equal(
    reopened.db
      .prepare('SELECT thread FROM platform_threads WHERE actor=?')
      .get('casey').thread,
    'keep-thread',
  );
  assert.equal(
    reopened.call('blair', 'check_messages', {}).messages[0].text,
    'pending',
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
  assert.equal(existsSync(join(cwd, 'octagon.yaml')), false);
  assert.deepEqual(JSON.parse(run('--review').stdout), []);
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
  assert.equal(run('--check').status, 0);
  renameSync(config.database_path, config.database_path + '.backup');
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

function discordExample() {
  const config = sample();
  config.discord = { token_env: 'ROOM_BOT' };
  config.channels.commons = {
    name: 'Commons',
    teams: ['engineering'],
    mentions: true,
    transport: {
      type: 'discord',
      guild_id: '100000000000000001',
      channel_id: '200000000000000002',
      targets: { blair: '300000000000000003' },
      roles: { '400000000000000004': 'coordinator' },
    },
  };
  return config;
}

test('Discord channels default to public visibility, require distinct credentials and opt in to broadcast wakes separately', () => {
  const raw = discordExample();
  const c = parseConfig(raw);
  assert.equal(c.channels.commons.visibility, 'public');
  assert.equal(c.channels.commons.transport.everyone, false);
  assert.equal(c.channels.commons.transport.here, false);
  assert.equal(c.discord.poll_seconds, 5);
  assert.throws(() => participantTokens(c, env), /ROOM_BOT/);
  assert.throws(
    () => participantTokens(c, { ...env, ROOM_BOT: env.OCTAGON_ALEX_TOKEN }),
    /reuse/,
  );
  assert.equal(
    participantTokens(c, { ...env, ROOM_BOT: 'mock-bot-token' }).size,
    3,
  );
  const invalid = (mutate, error) => {
    const value = discordExample();
    mutate(value, value.channels.commons);
    assert.throws(() => parseConfig(value), error);
  };
  invalid((c) => delete c.discord, /token_env/);
  invalid((c) => (c.discord.poll_seconds = 0), /poll_seconds/);
  raw.channels.commons.visibility = 'private';
  raw.channels.commons.transport.identities = { 42: 'alex' };
  const linked = parseConfig(raw).channels.commons;
  assert.equal(linked.visibility, 'private');
  assert.deepEqual(linked.transport.identities, { 42: 'alex' });
  assert.deepEqual(c.roles.coordinator.command, []);
  invalid(
    (c) => (c.roles.coordinator.command = [{ scope: 'team', to: ['missing'] }]),
    /coordinator.command/,
  );
  for (const identities of [
    { 42: 'missing' },
    { 42: 'alex', 43: 'alex' },
    { 42: 'blair' },
    { '300000000000000003': 'alex' },
    { '400000000000000004': 'alex' },
    { not_an_id: 'alex' },
  ])
    invalid(
      (_, r) => (r.transport.identities = identities),
      /transport.identities/,
    );
  invalid((_, r) => (r.transport.roles['42'] = 'unknown'), /transport.roles/);
  invalid((_, r) => (r.transport.targets.unknown = '42'), /transport.targets/);
  invalid(
    (_, r) => (r.transport.targets.casey = r.transport.targets.blair),
    /transport.targets/,
  );
  invalid((_, r) => (r.transport.guild_id = 123), /guild_id/);
  invalid(
    (_, r) => (r.transport.channel_id = '18446744073709551616'),
    /channel_id/,
  );
  invalid((_, r) => (r.transport.here = 'false'), /here/);
  invalid((c, r) => (c.channels.mirror = r), /only back one/);
  invalid(
    (c) => (c.participants.guest_mallory = c.participants.alex),
    /guest_/,
  );
});

test('operator checks and startup reject publishing a native conversation under an external binding', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'octagon-migration-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const path = join(cwd, 'octagon.yaml');
  const raw = discordExample();
  const external = parsePlatformConfig(raw, path);
  delete raw.channels.commons.transport;
  delete raw.discord;
  const local = new CoordinationCore(parsePlatformConfig(raw, path));
  local.call('alex', 'send_message', {
    to: '#commons',
    text: 'private native message',
  });
  local.close();
  const { checkPlatform } = require('../dist/platform/service');
  assert.throws(
    () => checkPlatform(external, { ...env, ROOM_BOT: 'bot-secret' }),
    /native messages/,
  );
  assert.throws(() => new CoordinationCore(external), /native messages/);
});
