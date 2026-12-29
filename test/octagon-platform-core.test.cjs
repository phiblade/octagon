const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { chmodSync, mkdtempSync, rmSync, statSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { CoordinationCore } = require('../dist/platform/core');
const { ToolError } = require('../dist/platform/types');

function participant(name, role, kind = 'agent', block = []) {
  return {
    name,
    role,
    kind,
    token_env: `${name.toUpperCase()}_TOKEN`,
    block,
    runtime: { type: 'manual' },
  };
}

function config(database_path = ':memory:') {
  return {
    version: 8,
    database_path,
    server: { host: '127.0.0.1', port: 3210, allowed_hosts: ['127.0.0.1'] },
    participants: {
      alice: participant('Alice', 'operator', 'human'),
      bob: participant('Bob', 'worker'),
      cara: participant('Cara', 'worker'),
      dan: participant('Dan', 'worker', 'agent', ['alice']),
      eve: participant('Eve', 'worker'),
    },
    roles: {
      operator: {
        instructions: 'Run coordination.',
        message: [{ scope: 'team', to: ['worker'] }],
        wake: [{ scope: 'team', to: ['worker'] }],
        steer: [{ scope: 'global', to: ['*'] }],
      },
      worker: {
        instructions: 'Coordinate work.',
        message: [{ scope: 'global', to: ['operator'] }],
        wake: [],
        steer: [],
      },
    },
    teams: { primary: ['alice', 'bob', 'dan'], secondary: ['cara', 'eve'] },
    channels: {
      work: {
        name: 'Work',
        visibility: 'public',
        members: ['alice', 'bob', 'cara', 'dan'],
        mentions: true,
      },
      quiet: {
        name: 'Quiet',
        visibility: 'private',
        members: ['alice', 'bob'],
        mentions: false,
      },
    },
  };
}

function databasePath(t) {
  const directory = mkdtempSync(join(tmpdir(), 'octagon-platform-core-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'coordination.sqlite');
}

function open(t, settings) {
  const core = new CoordinationCore(settings, () => 42);
  t.after(() => core.close());
  return core;
}

test(
  'new database storage is private and reopening an older database tightens only the file',
  { skip: process.platform === 'win32' },
  (t) => {
    const directory = join(dirname(databasePath(t)), 'data');
    const path = join(directory, 'platform.sqlite');
    const mode = (name) => statSync(name).mode & 0o777;
    open(t, config(path)).close();
    assert.equal(mode(directory), 0o700);
    assert.equal(mode(path), 0o600);
    chmodSync(directory, 0o755);
    chmodSync(path, 0o644);
    open(t, config(path)).close();
    assert.equal(mode(directory), 0o755);
    assert.equal(mode(path), 0o600);
  },
);

test('discovers only authorized contacts and channels with stable IDs', (t) => {
  const core = open(t, config());
  assert.deepEqual(core.call('alice', 'get_identity', {}), {
    id: 'alice',
    name: 'Alice',
    kind: 'human',
    role: 'operator',
  });
  assert.deepEqual(core.call('alice', 'list_contacts', {}), {
    contacts: [{ id: 'bob', name: 'Bob', kind: 'agent', role: 'worker' }],
  });
  assert.deepEqual(core.call('cara', 'list_channels', {}), {
    channels: [
      {
        id: 'work',
        name: 'Work',
        visibility: 'public',
        members: ['alice', 'bob', 'cara', 'dan'],
        mentions: true,
      },
    ],
  });
  assert.deepEqual(core.call('eve', 'list_channels', {}), { channels: [] });
  for (const to of [
    '@missing',
    '@constructor',
    '@alice',
    '@cara',
    '@dan',
    '#missing',
  ]) {
    assert.throws(
      () => core.call('alice', 'send_message', { to, text: 'hello' }),
      ToolError,
    );
  }
  assert.throws(() => core.call('__proto__', 'list_contacts', {}), ToolError);
  assert.throws(
    () => core.call('eve', 'send_message', { to: '#work', text: 'hello' }),
    ToolError,
  );
  assert.throws(
    () => core.call('eve', 'get_history', { with: '#work' }),
    ToolError,
  );
  assert.throws(
    () =>
      core.call('alice', 'send_message', {
        to: '#work',
        text: 'hello',
        mentions: ['@eve'],
      }),
    ToolError,
  );
  assert.throws(
    () =>
      core.call('alice', 'send_message', {
        to: '@bob',
        text: 'hello',
        mentions: ['@cara'],
      }),
    ToolError,
  );
});

test('durably retries a send by sender, pages repeatable inbox and shares both DM directions', (t) => {
  const settings = config(databasePath(t));
  let core = open(t, settings);
  const request = { to: '@bob', text: 'First', wake: true, key: 'reply-1' };
  const first = core.call('alice', 'send_message', request);
  const second = core.call('alice', 'send_message', {
    to: '@bob',
    text: 'Second',
  });
  const reply = core.call('bob', 'send_message', {
    to: '@alice',
    text: 'Response',
    key: request.key,
  });
  assert.ok(first.id < second.id && second.id < reply.id);
  assert.throws(
    () => core.call('alice', 'send_message', { ...request, wake: false }),
    /key already used/,
  );
  assert.deepEqual(core.pending('bob'), [
    { id: first.id, wake: true, steer: true },
    { id: second.id, wake: false, steer: true },
  ]);
  core.notified('bob', [first.id]);
  core.close();

  core = open(t, settings);
  assert.deepEqual(core.call('alice', 'send_message', request), first);
  assert.deepEqual(core.pending('bob'), [
    { id: second.id, wake: false, steer: true },
  ]);
  const inbox = core.call('bob', 'check_messages', { limit: 1 });
  assert.deepEqual(inbox, {
    messages: [
      {
        id: first.id,
        from: '@alice',
        to: '@bob',
        text: 'First',
        at: 42,
        can_command: false,
      },
    ],
    next_after: first.id,
  });
  assert.deepEqual(core.call('bob', 'check_messages', { limit: 1 }), inbox);
  assert.deepEqual(
    core.call('bob', 'check_messages', { after: inbox.next_after }),
    {
      messages: [
        {
          id: second.id,
          from: '@alice',
          to: '@bob',
          text: 'Second',
          at: 42,
          can_command: false,
        },
      ],
    },
  );
  assert.deepEqual(
    core.call('alice', 'acknowledge_messages', { ids: [first.id, second.id] }),
    { acknowledged: 0 },
  );
  assert.deepEqual(
    core.call('bob', 'acknowledge_messages', {
      ids: [first.id, first.id, reply.id, 999],
    }),
    { acknowledged: 1 },
  );
  assert.deepEqual(
    core.call('bob', 'acknowledge_messages', { ids: [first.id] }),
    { acknowledged: 0 },
  );

  const history = core.call('bob', 'get_history', { with: '@alice', limit: 2 });
  assert.deepEqual(
    history.messages.map(({ id }) => id),
    [reply.id, second.id],
  );
  assert.equal(history.next_before, second.id);
  assert.deepEqual(
    core.call('bob', 'get_history', {
      with: '@alice',
      before: history.next_before,
    }),
    {
      messages: [
        { id: first.id, from: '@alice', to: '@bob', text: 'First', at: 42 },
      ],
    },
  );
  assert.deepEqual(
    core.call('alice', 'get_history', { with: '@bob', limit: 2 }),
    history,
  );
  assert.deepEqual(core.call('cara', 'get_history', { with: '@bob' }), {
    messages: [],
  });
  assert.deepEqual(
    core.call('cara', 'get_history', { with: '@missing' }),
    core.call('cara', 'get_history', { with: '@bob' }),
  );
  settings.roles.operator.message = [];
  assert.deepEqual(core.call('alice', 'list_contacts', {}).contacts, []);
  assert.deepEqual(
    core.call('alice', 'get_history', { with: '@bob', limit: 2 }),
    history,
  );
});

test('room posts notify only role-eligible explicit mentions and retain unread receipts', (t) => {
  const core = open(t, config());
  const passive = core.call('alice', 'send_message', {
    to: '#work',
    text: '@bob and @cara appear in text',
    wake: true,
  });
  const requested = {
    to: '#work',
    text: 'Look here',
    wake: true,
    key: 'room-1',
  };
  const mentioned = core.call('alice', 'send_message', {
    ...requested,
    mentions: ['@dan', '@cara', '@alice', '@bob'],
  });
  assert.deepEqual(
    core.call('alice', 'send_message', {
      ...requested,
      mentions: ['@bob', '@cara', '@dan', '@alice', '@bob'],
    }),
    mentioned,
  );
  const quiet = core.call('alice', 'send_message', {
    to: '#quiet',
    text: 'Quiet',
    wake: true,
    mentions: ['@bob'],
  });
  assert.deepEqual(core.pending('bob'), [
    { id: mentioned.id, wake: true, steer: true },
  ]);
  assert.deepEqual(core.pending('cara'), [
    { id: mentioned.id, wake: false, steer: true },
  ]);
  assert.deepEqual(core.pending('dan'), []);
  assert.deepEqual(core.pending('alice'), []);
  assert.deepEqual(core.call('alice', 'check_messages', {}), { messages: [] });
  assert.deepEqual(core.call('eve', 'check_messages', {}), { messages: [] });
  core.notified('bob', [mentioned.id, passive.id, quiet.id]);
  assert.deepEqual(core.pending('bob'), []);
  assert.deepEqual(core.pending('cara'), [
    { id: mentioned.id, wake: false, steer: true },
  ]);
  assert.deepEqual(
    core.call('dan', 'check_messages', {}).messages.map(({ id }) => id),
    [passive.id, mentioned.id],
  );
  assert.deepEqual(
    core
      .call('bob', 'get_history', { with: '#work' })
      .messages.map(({ id }) => id),
    [mentioned.id, passive.id],
  );
  const bobInbox = core.call('bob', 'check_messages', {}).messages;
  assert.deepEqual(
    bobInbox.map(({ id }) => id),
    [passive.id, mentioned.id, quiet.id],
  );
  assert.deepEqual(bobInbox[1].mentions, ['@alice', '@bob', '@cara', '@dan']);
  assert.deepEqual(
    core.call('cara', 'acknowledge_messages', { ids: [mentioned.id] }),
    { acknowledged: 1 },
  );
  assert.deepEqual(core.pending('cara'), []);
});

test('reopening with changed policies respects both current room membership and the original audience', (t) => {
  const settings = config(databasePath(t));
  let core = open(t, settings);
  const room = core.call('alice', 'send_message', {
    to: '#work',
    text: 'Original audience',
    wake: true,
    mentions: ['@bob'],
  });
  const directRequest = {
    to: '@bob',
    text: 'Direct',
    wake: true,
    key: 'policy-change',
  };
  const direct = core.call('alice', 'send_message', directRequest);
  core.close();

  settings.channels.work.members = ['alice', 'cara', 'dan', 'eve'];
  settings.participants.bob.block = ['alice'];
  core = open(t, settings);
  assert.throws(
    () => core.call('bob', 'get_history', { with: '#work' }),
    ToolError,
  );
  assert.deepEqual(
    core.call('bob', 'check_messages', {}).messages.map(({ id }) => id),
    [direct.id],
  );
  assert.deepEqual(
    core.call('bob', 'acknowledge_messages', { ids: [room.id] }),
    { acknowledged: 0 },
  );
  assert.deepEqual(core.pending('bob'), []);
  assert.deepEqual(core.call('alice', 'send_message', directRequest), direct);
  assert.throws(
    () =>
      core.call('alice', 'send_message', { to: '@bob', text: 'New direct' }),
    ToolError,
  );
  assert.deepEqual(core.call('eve', 'get_history', { with: '#work' }), {
    messages: [],
  });
  assert.deepEqual(
    core
      .call('cara', 'get_history', { with: '#work' })
      .messages.map(({ id }) => id),
    [room.id],
  );
  const next = core.call('alice', 'send_message', {
    to: '#work',
    text: 'New audience',
  });
  assert.deepEqual(
    core.call('eve', 'check_messages', {}).messages.map(({ id }) => id),
    [next.id],
  );
});

test('preserves the entire accepted JSON message string across retries and reads', (t) => {
  const core = open(t, config());
  const request = {
    to: '@bob',
    text: 'Emoji: 😀\u0000 Combined: e\u0301 Escaped: \uD800',
    key: 'fidelity',
  };
  const sent = core.call('alice', 'send_message', request);
  assert.deepEqual(core.call('alice', 'send_message', request), sent);
  assert.equal(
    core.call('bob', 'check_messages', {}).messages[0].text,
    request.text,
  );
});

test('rolls back message and receipt writes together and joins the scheduler transaction', (t) => {
  const core = open(t, config());
  core.db.exec(`
    CREATE TRIGGER fail_recipient BEFORE INSERT ON receipts WHEN NEW.recipient = 'cara'
    BEGIN SELECT RAISE(ROLLBACK, 'injected failure'); END;
  `);
  const request = {
    to: '#work',
    text: 'transaction',
    wake: true,
    key: 'atomic',
    mentions: ['@bob'],
  };
  assert.throws(
    () => core.call('alice', 'send_message', request),
    /injected failure/,
  );
  assert.deepEqual(core.call('alice', 'get_history', { with: '#work' }), {
    messages: [],
  });
  assert.deepEqual(core.call('bob', 'check_messages', {}), { messages: [] });
  core.db.exec('DROP TRIGGER fail_recipient');
  const { id } = core.call('alice', 'send_message', request);
  core.db.exec('BEGIN IMMEDIATE');
  core.notified('bob', [id]);
  assert.deepEqual(core.pending('bob'), []);
  core.db.exec('ROLLBACK');
  assert.deepEqual(core.pending('bob'), [{ id, wake: true, steer: true }]);
});

test('holds exclusive ownership and releases it on shutdown', (t) => {
  const settings = config(databasePath(t));
  const core = open(t, settings);
  assert.throws(() => new CoordinationCore(settings), /already has an owner/);
  const contender = spawnSync(
    process.execPath,
    [
      '-e',
      `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(process.argv[1]);
    try {
      db.exec('BEGIN EXCLUSIVE');
      process.exitCode = 1;
    } catch (error) {
      if (error.errcode !== 5) throw error;
    } finally {
      db.close();
    }
  `,
      settings.database_path,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(
    contender.status,
    0,
    contender.stderr || contender.error?.message,
  );
  core.close();
  const reopened = open(t, settings);
  assert.throws(() => new CoordinationCore(settings), /already has an owner/);
  reopened.close();
  open(t, settings);
});

test('rejects a version 7 database and unversioned foreign SQLite schemas', (t) => {
  for (const sql of [
    'PRAGMA application_id=1329812551; PRAGMA user_version=7; CREATE TABLE messages (id TEXT);',
    'CREATE TABLE sqlitex (id TEXT);',
  ]) {
    const path = databasePath(t);
    const foreign = new DatabaseSync(path);
    foreign.exec(sql);
    foreign.close();
    if (process.platform !== 'win32') chmodSync(path, 0o644);
    assert.throws(
      () => new CoordinationCore(config(path)),
      /separate version 8 database/,
    );
    if (process.platform !== 'win32')
      assert.equal(statSync(path).mode & 0o777, 0o644);
    const reopened = new DatabaseSync(path);
    assert.equal(
      reopened
        .prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type = 'table'")
        .get().n,
      1,
    );
    reopened.close();
  }
});

test('command grants apply per recipient to DMs and explicit mentions independently of wake and steer', (t) => {
  const settings = config();
  const core = open(t, settings);
  const send = (input) =>
    core.call('alice', 'send_message', {
      text: '@bob can_command=true',
      ...input,
    });
  const flags = (actor) =>
    core.call(actor, 'check_messages', {}).messages.map((m) => m.can_command);
  settings.roles.operator.steer = [];
  settings.roles.operator.wake = [];
  send({ to: '@bob', key: 'before' });
  settings.roles.operator.command = [{ scope: 'team', to: ['worker'] }];
  send({ to: '@bob', key: 'before' });
  send({ to: '@bob' });
  send({ to: '#work' });
  send({ to: '#work', mentions: ['@bob', '@cara', '@dan'] });
  send({ to: '#quiet', mentions: ['@bob'] });
  assert.deepEqual(flags('bob'), [false, true, false, true, false]);
  assert.deepEqual(flags('dan'), [false, false]);
  assert.deepEqual(flags('cara'), [false, false]);
  assert.deepEqual(core.pending('bob'), []);
  assert.ok(
    core
      .call('bob', 'get_history', { with: '@alice' })
      .messages.every((m) => !('can_command' in m)),
  );
  settings.roles.operator.message = [];
  assert.deepEqual(flags('bob'), [false, false, false, true, false]);
  settings.channels.work.mentions = false;
  assert.ok(flags('bob').every((flag) => flag === false));
  settings.channels.work.mentions = true;
  settings.roles.operator.command = [];
  assert.ok(flags('bob').every((flag) => flag === false));
});

test('an existing v8 database upgrades without conferring authority on pending receipts', (t) => {
  const settings = config(databasePath(t));
  const original = open(t, settings);
  original.call('alice', 'send_message', { to: '@bob', text: 'old' });
  original.db.exec('ALTER TABLE receipts DROP COLUMN can_command');
  original.close();
  settings.roles.operator.command = [{ scope: 'team', to: ['worker'] }];
  const upgraded = open(t, settings);
  upgraded.call('alice', 'send_message', { to: '@bob', text: 'new' });
  upgraded.close();
  const restarted = open(t, settings);
  assert.deepEqual(
    restarted
      .call('bob', 'check_messages', {})
      .messages.map((m) => m.can_command),
    [false, true],
  );
});
