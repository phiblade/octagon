const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} = require('node:fs');
const { join, resolve } = require('node:path');
const { tmpdir } = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const { parse, stringify } = require('yaml');
const { CoordinationCore } = require('../dist/platform/core');
const { parsePlatformConfig } = require('../dist/platform/config');
const { PlatformDatabase } = require('../dist/platform/database');
const { readSettings } = require('../dist/platform/settings');

function fixture(t) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'octagon-settings-')));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const example = parse(readFileSync('platform.example.yaml', 'utf8'));
  const file = join(cwd, 'octagon.yaml');
  const database = join(cwd, 'data', 'platform.sqlite');
  const env = {
    PATH: process.env.PATH,
    OCTAGON_ALEX_TOKEN: 'test-credential-for-alex-only',
    OCTAGON_BLAIR_TOKEN: 'test-credential-for-blair-only',
    OCTAGON_CASEY_TOKEN: 'test-credential-for-casey-only',
  };

  function run(script, ...args) {
    const result = spawnSync(
      process.execPath,
      [resolve('dist', script), ...args],
      {
        cwd,
        env,
        encoding: 'utf8',
        timeout: 15000,
      },
    );
    if (result.error) throw result.error;
    return result;
  }

  function cli(...args) {
    const result = run('platform/config-cli.js', ...args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }

  function reject(...args) {
    const result = run('platform/config-cli.js', ...args);
    assert.equal(result.status, 1, result.stdout);
    return result.stderr;
  }

  return {
    cwd,
    example,
    file,
    database,
    env,
    cli,
    reject,
    get: (...args) => JSON.parse(cli('get', ...args)),
    check: () => run('octagon/main.js', '--check'),
  };
}

test('upgrade explicitly imports settings into an existing v8 inbox, without depending on YAML or storing secrets', (t) => {
  const f = fixture(t);
  writeFileSync(f.file, stringify(f.example));
  assert.match(f.check().stderr, /import-only/);
  f.reject('get');
  f.reject('set', 'server.port', '4711');
  assert.equal(existsSync(f.database), false);
  const config = parsePlatformConfig(f.example, f.file);
  const core = new CoordinationCore(config);
  const message = core.call('alex', 'send_message', {
    to: '@blair',
    text: 'preserve me',
    key: 'one',
  });
  core.close();
  assert.match(f.check().stderr, /config -- import/);
  f.cli('import', f.file);
  f.cli('set', 'participants.alex.name', 'A new name');
  assert.match(f.reject('import', f.file), /--replace/);
  assert.equal(f.get('participants.alex.name'), 'A new name');
  f.cli('import', f.file, '--replace');
  rmSync(f.file);
  assert.equal(f.check().status, 0);
  assert.equal(f.get('participants.alex.name'), 'Alex');
  const stored = readFileSync(f.database);
  for (const name of Object.keys(f.env).filter((k) => k.endsWith('_TOKEN')))
    assert.ok(!stored.includes(f.env[name]));
  const reopened = new CoordinationCore(config);
  t.after(() => reopened.close());
  const inbox = reopened.call('blair', 'check_messages', {}).messages;
  assert.equal(inbox[0].text, 'preserve me');
  assert.equal(inbox[0].id, message.id);
  assert.match(f.reject('set', 'server.port', '5000'), /Stop Octagon/);
  assert.match(f.reject('get'), /Stop Octagon/);
});

test('edits retain the original team references, support list operations and apply on restart', (t) => {
  const f = fixture(t);
  writeFileSync(f.file, stringify(f.example));
  f.cli('import', f.file);
  assert.deepEqual(f.get('rooms.workshop.members'), []);
  f.cli('subtract', 'teams.engineering', 'casey');
  f.cli('add', 'rooms.workshop.members', 'casey');
  f.cli('delete', 'rooms.workshop.members.0');
  f.cli('add', 'participants.blair.block', 'alex');
  f.cli('delete', 'participants.blair.block');
  f.cli('add', 'teams.design', 'alex');
  assert.deepEqual(f.get('teams.design'), ['alex']);
  const grant = { scope: 'team', to: ['reviewer'] };
  f.cli('add', 'roles.reviewer.steer', JSON.stringify(grant));
  assert.deepEqual(f.get('roles.reviewer.steer.0'), grant);
  f.cli(
    'subtract',
    'roles.reviewer.steer',
    '{"to":["reviewer"],"scope":"team"}',
  );
  f.cli('set', 'rooms.design', '{"name":"Design","members":["alex"]}');
  f.cli('set', 'rooms.design.mentions', 'true');
  assert.equal(f.get('rooms.design.mentions'), true);
  f.cli('delete', 'rooms.design');
  f.cli('set', 'server.port', '4500');
  f.cli('add', 'server.port', '5');
  f.cli('subtract', 'server.port', '2');
  const storage = new PlatformDatabase(f.database, 'read');
  t.after(() => storage.close());
  const { config } = readSettings(storage);
  assert.equal(config.server.port, 4503);
  assert.deepEqual(config.roles.reviewer.steer, []);
  assert.deepEqual(config.rooms.workshop.members, ['alex', 'blair']);
  assert.deepEqual(config.participants.blair.block, []);
  assert.equal(config.rooms.design, undefined);
});

test('failed edits, invalid YAML, cross-reference errors and unsafe paths leave settings intact', (t) => {
  const f = fixture(t);
  writeFileSync(f.file, stringify(f.example));
  f.cli('import', f.file);
  const old = f.get();
  for (const args of [
    ['set', 'database_path', 'other.sqlite'],
    ['delete', 'version'],
    ['delete', 'roles.engineer'],
    ['set', 'roles.engineer.wake.0.to.2', 'engineer'],
    ['set', 'roles.__proto__.wake', '[]'],
    ['delete', 'participants.constructor'],
    ['set', 'participants.blair.runtime', '{"type":bad}'],
    ['set', 'participants.blair.role', 'ghost'],
    ['set', 'server.port', '0'],
    ['add', 'teams.engineering', 'alex'],
    ['subtract', 'teams.engineering', 'missing'],
    ['subtract', 'server.port', '5000'],
    [
      'set',
      'participants.blair.runtime',
      '{"type":"manual","token":"never-print-this"}',
    ],
  ])
    assert.doesNotMatch(f.reject(...args), /never-print-this/);
  writeFileSync(f.file, 'version: 8\nversion: 7\n');
  assert.match(f.reject('import', f.file, '--replace'), /Invalid Octagon YAML/);
  writeFileSync(
    f.file,
    stringify({ ...f.example, teams: { engineering: ['ghost'] } }),
  );
  f.reject('import', f.file, '--replace');
  assert.deepEqual(f.get(), old);
  assert.equal(f.check().status, 0);
});

test('import resolves custom database and workspace paths and honors the environment file', (t) => {
  const f = fixture(t);
  const dir = join(f.cwd, 'team');
  mkdirSync(dir);
  const file = join(dir, 'input.yaml');
  f.example.database_path = 'custom.sqlite';
  f.example.participants.blair.runtime = {
    type: 'codex',
    model: 'local',
    workspace: '.',
  };
  writeFileSync(file, stringify(f.example));
  f.cli('import', file);
  assert.equal(existsSync(f.database), false);
  f.env.OCTAGON_ENV_FILE = 'team.env';
  writeFileSync(join(f.cwd, 'team.env'), 'OCTAGON_DB=team/custom.sqlite\n');
  assert.equal(f.get('database_path'), join(dir, 'custom.sqlite'));
  assert.equal(f.get('participants.blair.runtime.workspace'), dir);
  f.cli('set', 'participants.blair.runtime.workspace', '.');
  assert.equal(f.get('participants.blair.runtime.workspace'), f.cwd);
  assert.equal(f.check().status, 0);
  f.env.OCTAGON_DB = 'override.sqlite';
  f.cli('import', file);
  assert.equal(f.get('database_path'), join(f.cwd, 'override.sqlite'));
  assert.equal(f.get('participants.blair.runtime.workspace'), dir);
});

test('import refuses foreign databases and rejects changes that rebind native room history', (t) => {
  const f = fixture(t);
  writeFileSync(f.file, stringify(f.example));
  f.env.OCTAGON_DB = 'foreign.sqlite';
  const foreign = join(f.cwd, 'foreign.sqlite');
  const db = new DatabaseSync(foreign);
  db.exec('CREATE TABLE stuff(x)');
  db.close();
  const prior = readFileSync(foreign);
  assert.match(f.reject('import', f.file, '--replace'), /Not an Octagon/);
  assert.deepEqual(readFileSync(foreign), prior);
  delete f.env.OCTAGON_DB;
  const core = new CoordinationCore(parsePlatformConfig(f.example, f.file));
  core.call('alex', 'send_message', { to: '#workshop', text: 'private' });
  core.close();
  f.cli('import', f.file);
  f.cli('set', 'discord.token_env', 'BOT');
  const transport = { type: 'discord', guild_id: '10', channel_id: '11' };
  assert.match(
    f.reject(
      'set',
      'rooms.workshop',
      JSON.stringify({ transport, name: 'Workshop', members: ['alex'] }),
    ),
    /native messages/,
  );
  assert.equal(f.get('rooms.workshop.visibility'), 'private');
});

test('the configuration CLI converts a Discord guest to a linked operator without rounding the ID', (t) => {
  const f = fixture(t);
  const id = '100000000000000004';
  f.example.discord = { token_env: 'BOT' };
  f.env.BOT = 'test-only-discord-token';
  f.example.rooms.workshop.transport = {
    type: 'discord',
    guild_id: '10',
    channel_id: '11',
    roles: { [id]: 'coordinator' },
  };
  writeFileSync(f.file, stringify(f.example));
  f.cli('import', f.file);
  const path = 'rooms.workshop.transport';
  assert.match(
    f.reject('set', path + '.identities.' + id, 'alex'),
    /identities/,
  );
  f.cli('delete', path + '.roles.' + id);
  f.cli('set', path + '.identities.' + id, 'alex');
  const grant = { scope: 'team', to: ['engineer'] };
  f.cli('add', 'roles.coordinator.command', JSON.stringify(grant));
  const stored = f.get();
  assert.deepEqual(stored.rooms.workshop.transport.identities, {
    [id]: 'alex',
  });
  assert.deepEqual(stored.roles.coordinator.command, [grant]);
  assert.equal(f.check().status, 0);
});
