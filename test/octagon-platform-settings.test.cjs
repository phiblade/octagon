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
const { Scheduler } = require('../dist/platform/scheduler');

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

test('legacy room imports, stored settings and CLI paths converge on channels without changing membership', (t) => {
  const f = fixture(t);
  const { channels, ...rest } = f.example;
  const legacy = { ...rest, rooms: channels };
  writeFileSync(f.file, stringify(legacy));
  f.cli('import', f.file);
  assert.equal(f.get('channels.workshop.name'), 'Workshop');
  assert.ok(!('rooms' in f.get()));
  assert.throws(
    () => parsePlatformConfig({ ...legacy, channels }, f.file),
    /channels or rooms/,
  );
  const db = new DatabaseSync(f.database);
  db.prepare('UPDATE platform_config SET document=?').run(
    JSON.stringify(legacy),
  );
  db.close();
  f.cli('set', 'rooms.workshop.name', 'New name');
  f.cli('set', 'channels.design', '{"name":"Design","members":["alex"]}');
  f.cli('add', 'channels.design.members', 'blair');
  assert.equal(f.get('channels.workshop.name'), 'New name');
  assert.deepEqual(f.get('rooms.design.members'), ['alex', 'blair']);
  assert.deepEqual(f.get('channels.workshop.teams'), ['engineering']);
  assert.ok(!('rooms' in f.get()));
});

test('role rename preserves grants, participants and channel mappings in one edit', (t) => {
  const f = fixture(t);
  const doc = f.example;
  doc.roles.arch = { instructions: 'You are an architect.' };
  doc.participants.casey.role = 'arch';
  doc.discord = { token_env: 'BOT' };
  doc.channels.workshop.transport = {
    type: 'discord',
    channel_id: '12',
    guild_id: '34',
    roles: { 56: 'arch' },
  };
  const actions = ['message', 'wake', 'steer', 'command', 'admin'];
  for (const action of actions)
    doc.roles.coordinator[action] = [
      { scope: 'team', to: ['arch', 'engineer'] },
    ];
  writeFileSync(f.file, stringify(doc));
  f.cli('import', f.file);
  const before = f.get();
  f.reject('rename-role', 'arch', 'engineer');
  f.reject('rename-role', 'arch', 'constructor');
  f.reject('rename-role', 'unknown', 'architect');
  assert.deepEqual(f.get(), before);
  f.cli('rename-role', 'arch', 'architect');
  const after = f.get();
  assert.equal(after.roles.arch, undefined);
  assert.deepEqual(after.roles.architect, before.roles.arch);
  assert.equal(after.participants.casey.role, 'architect');
  assert.equal(after.channels.workshop.transport.roles[56], 'architect');
  for (const action of actions)
    assert.deepEqual(after.roles.coordinator[action], [
      { scope: 'team', to: ['architect', 'engineer'] },
    ]);
});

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

test('participant rename moves native DMs, receipts, mentions, grants and runtime state together', (t) => {
  const f = fixture(t);
  f.example.channels.workshop.members = ['blair'];
  f.example.participants.alex.block = ['blair'];
  f.example.roles.coordinator.command = structuredClone(
    f.example.roles.coordinator.wake,
  );
  writeFileSync(f.file, stringify(f.example));
  f.cli('import', f.file);
  const core = new CoordinationCore(parsePlatformConfig(f.example, f.file));
  const scheduler = new Scheduler(core, {});
  scheduler.pause('blair', true);
  core.db.exec(`
    CREATE TABLE platform_threads(actor TEXT PRIMARY KEY, thread TEXT, workspace TEXT);
    INSERT INTO platform_threads VALUES ('blair','thread','workspace');
    INSERT INTO platform_dispatches(agent,kind,receipt_ids,state) VALUES ('blair','start','[]','completed');
  `);
  const dm = core.send('casey', { to: '@blair', text: 'ready?' });
  const reply = core.send('blair', { to: '@casey', text: 'yes', key: 'reply' });
  core.call('blair', 'acknowledge_messages', { ids: [dm.id] });
  const post = {
    to: '#workshop',
    text: 'For @blair and @casey',
    mentions: ['@blair', '@casey'],
    wake: true,
    key: 'assignment',
  };
  const room = core.send('alex', post);
  assert.ok(core.requestWake('blair', 'alex', 'workshop'));
  core.close();

  f.reject('rename-participant', 'blair', 'casey');
  f.reject('rename-participant', 'blair', 'Invalid!');
  f.reject('rename-participant', 'blair', '__proto__');
  f.reject('rename-participant', 'blair', 'river', ' ');
  f.reject('rename-participant', 'unknown', 'river');
  f.cli('rename-participant', 'blair', 'river', 'River');
  const settings = f.get();
  assert.equal(settings.participants.blair, undefined);
  assert.equal(settings.participants.river.name, 'River');
  assert.equal(settings.participants.river.token_env, 'OCTAGON_BLAIR_TOKEN');
  assert.deepEqual(settings.participants.alex.block, ['river']);
  assert.deepEqual(settings.channels.workshop.members, ['river']);
  assert.deepEqual(settings.teams.engineering, ['alex', 'river', 'casey']);
  const reopened = new CoordinationCore(parsePlatformConfig(settings, f.file));
  t.after(() => reopened.close());
  const history = reopened.call('river', 'get_history', {
    with: '@casey',
  }).messages;
  assert.deepEqual(
    history.map((m) => [m.id, m.from, m.to]),
    [
      [reply.id, '@river', '@casey'],
      [dm.id, '@casey', '@river'],
    ],
  );
  const inbox = reopened.call('river', 'check_messages', {}).messages;
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].id, room.id);
  assert.equal(inbox[0].text, post.text);
  assert.equal(inbox[0].can_command, true);
  assert.deepEqual(inbox[0].mentions, ['@casey', '@river']);
  assert.deepEqual(
    reopened.send('alex', { ...post, mentions: ['@river', '@casey'] }),
    room,
  );
  assert.deepEqual(
    reopened.send('river', { to: '@casey', text: 'yes', key: 'reply' }),
    reply,
  );
  assert.deepEqual(reopened.db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(
    reopened.db.prepare('SELECT recipient FROM platform_inbox_wakes').get()
      .recipient,
    'river',
  );
  assert.equal(
    reopened.db.prepare('SELECT actor FROM platform_threads').get().actor,
    'river',
  );
  assert.equal(
    reopened.db.prepare('SELECT agent FROM platform_dispatches').get().agent,
    'river',
  );
  assert.equal(new Scheduler(reopened, {}).inspect('river').paused, true);
});

test('a rename cannot take over a deleted participant’s inbox or history', (t) => {
  const f = fixture(t);
  writeFileSync(f.file, stringify(f.example));
  f.cli('import', f.file);
  const core = new CoordinationCore(parsePlatformConfig(f.example, f.file));
  core.send('alex', { to: '@casey', text: 'private' });
  core.close();
  f.cli('subtract', 'teams.engineering', 'casey');
  f.cli('delete', 'participants.casey');
  assert.match(
    f.reject('rename-participant', 'blair', 'casey'),
    /saved history/,
  );
  assert.equal(f.get('participants.blair.name'), 'Blair');
});

test('rename keeps bridge mappings and refuses to invalidate published attribution', (t) => {
  const f = fixture(t);
  f.example.discord = { token_env: 'BOT' };
  f.example.channels.workshop.transport = {
    type: 'discord',
    guild_id: '10',
    channel_id: '11',
    identities: { 42: 'blair' },
    targets: { blair: '42' },
    relay_targets: ['blair'],
  };
  writeFileSync(f.file, stringify(f.example));
  f.cli('import', f.file);
  f.cli('rename-participant', 'blair', 'river');
  const settings = f.get();
  const bridge = settings.channels.workshop.transport;
  assert.deepEqual(bridge.identities, { 42: 'river' });
  assert.deepEqual(bridge.targets, { river: '42' });
  assert.deepEqual(bridge.relay_targets, ['river']);
  const core = new CoordinationCore(parsePlatformConfig(settings, f.file));
  core.send('river', { to: '#workshop', text: 'post' });
  core.close();
  assert.match(
    f.reject('rename-participant', 'river', 'lake'),
    /Discord publications/,
  );
  assert.deepEqual(f.get(), settings);
});

test('edits retain the original team references, support list operations and apply on restart', (t) => {
  const f = fixture(t);
  writeFileSync(f.file, stringify(f.example));
  f.cli('import', f.file);
  assert.deepEqual(f.get('channels.workshop.members'), []);
  f.cli('subtract', 'teams.engineering', 'casey');
  f.cli('add', 'channels.workshop.members', 'casey');
  f.cli('delete', 'channels.workshop.members.0');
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
  f.cli('set', 'channels.design', '{"name":"Design","members":["alex"]}');
  f.cli('set', 'channels.design.mentions', 'true');
  assert.equal(f.get('channels.design.mentions'), true);
  f.cli('delete', 'channels.design');
  f.cli('set', 'server.port', '4500');
  f.cli('add', 'server.port', '5');
  f.cli('subtract', 'server.port', '2');
  const storage = new PlatformDatabase(f.database, 'read');
  t.after(() => storage.close());
  const { config } = readSettings(storage);
  assert.equal(config.server.port, 4503);
  assert.deepEqual(config.roles.reviewer.steer, []);
  assert.deepEqual(config.channels.workshop.members, ['alex', 'blair']);
  assert.deepEqual(config.participants.blair.block, []);
  assert.equal(config.channels.design, undefined);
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
      'channels.workshop',
      JSON.stringify({ transport, name: 'Workshop', members: ['alex'] }),
    ),
    /native messages/,
  );
  assert.equal(f.get('channels.workshop.visibility'), 'private');
});

test('the configuration CLI converts a Discord guest to a linked operator without rounding the ID', (t) => {
  const f = fixture(t);
  const id = '100000000000000004';
  f.example.discord = { token_env: 'BOT' };
  f.env.BOT = 'test-only-discord-token';
  f.example.channels.workshop.transport = {
    type: 'discord',
    guild_id: '10',
    channel_id: '11',
    roles: { [id]: 'coordinator' },
  };
  writeFileSync(f.file, stringify(f.example));
  f.cli('import', f.file);
  const path = 'channels.workshop.transport';
  assert.match(
    f.reject('set', path + '.identities.' + id, 'alex'),
    /identities/,
  );
  f.cli('delete', path + '.roles.' + id);
  f.cli('set', path + '.identities.' + id, 'alex');
  const grant = { scope: 'team', to: ['engineer'] };
  f.cli('add', 'roles.coordinator.command', JSON.stringify(grant));
  const stored = f.get();
  assert.deepEqual(stored.channels.workshop.transport.identities, {
    [id]: 'alex',
  });
  assert.deepEqual(stored.roles.coordinator.command, [grant]);
  assert.equal(f.check().status, 0);
});
