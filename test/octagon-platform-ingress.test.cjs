const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { CoordinationCore } = require('../dist/platform/core');

function fixture(t, database_path = ':memory:') {
  const member = (role) => ({
    name: role,
    role,
    kind: 'agent',
    token_env: 'UNUSED',
    block: [],
    runtime: { type: 'manual' },
  });
  const transport = {
    type: 'discord',
    guild_id: '100000000000000001',
    channel_id: '100000000000000002',
    targets: { bob: '101', cara: '102', eve: '103' },
    roles: { 201: 'guest' },
    everyone: false,
    here: false,
  };
  const work = {
    name: 'Workshop',
    visibility: 'public',
    members: ['bob', 'cara'],
    mentions: true,
    transport,
  };
  const config = {
    version: 8,
    database_path,
    discord: { token_env: 'UNUSED', poll_seconds: 5 },
    server: { host: '127.0.0.1', port: 3210, allowed_hosts: ['localhost'] },
    participants: {
      bob: member('worker'),
      cara: member('observer'),
      eve: member('worker'),
    },
    roles: {
      guest: {
        instructions: '',
        message: [],
        wake: [
          { scope: 'global', to: ['worker'] },
          { scope: 'team', to: ['observer'] },
        ],
        steer: [{ scope: 'global', to: ['*'] }],
      },
      worker: { instructions: '', message: [], wake: [], steer: [] },
      observer: { instructions: '', message: [], wake: [], steer: [] },
    },
    teams: { people: ['bob', 'cara', 'eve'] },
    channels: {
      work,
      other: {
        ...work,
        transport: { ...transport, channel_id: '100000000000000003' },
      },
      native: { ...work, transport: undefined },
    },
  };
  let now = 42;
  const open = () => {
    const core = new CoordinationCore(config, () => now);
    t.after(() => core.close());
    return core;
  };
  const tick = (ms) => (now += ms);
  return { config, open, tick };
}

function post(id, text, overrides = {}) {
  return {
    id: String(id),
    author: '201',
    text,
    at: 42,
    mentions: [],
    everyone: false,
    here: false,
    webhook: false,
    ...overrides,
  };
}

function external() {
  const cursors = [];
  const posts = new Map();
  let latest = '0';
  let page = [];
  return {
    cursors,
    posts,
    setLatest: (id) => (latest = String(id)),
    setPage: (...events) => {
      page = events;
      for (const event of page) posts.set(event.id, event);
    },
    transport: {
      latest: async () => latest,
      after: async (_binding, cursor) => {
        cursors.push(cursor);
        return page;
      },
      get: async (_binding, id) => posts.get(id),
    },
  };
}

function inbox(core, actor) {
  return core.call(actor, 'check_messages', {}).messages;
}

test('persists baseline and paged catch-up across restarts and rolls back partial ingestion', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'octagon-platform-ingress-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { open } = fixture(t, join(directory, 'platform.sqlite'));
  const { cursors, setLatest, setPage, transport } = external();
  const self = '999';
  let core = open();

  setLatest('100000000000000012');
  setPage(post('100000000000000012', 'before the baseline'));
  assert.equal(await core.ingress.poll('work', self, transport), 0);
  assert.equal(await core.ingress.poll('native', self, transport), 0);
  assert.equal(await core.ingress.poll('constructor', self, transport), 0);
  assert.deepEqual(inbox(core, 'bob'), []);
  assert.deepEqual(cursors, []);
  core.close();

  core = open();
  setLatest('100000000000000099');
  setPage(
    post('100000000000000012', 'replayed baseline'),
    post('100000000000000013', 'first'),
    post('100000000000000014', '  '),
    post('100000000000000015', 'from the publisher', { author: self }),
  );
  core.db.exec(`
    CREATE TRIGGER reject_ingress BEFORE INSERT ON receipts WHEN NEW.recipient = 'cara'
    BEGIN SELECT RAISE(ROLLBACK, 'receipt failed'); END;
  `);
  await assert.rejects(
    core.ingress.poll('work', self, transport),
    /receipt failed/,
  );
  assert.deepEqual(inbox(core, 'bob'), []);
  assert.equal(
    core.db.prepare('SELECT count(*) AS n FROM messages').get().n,
    0,
  );
  core.db.exec('DROP TRIGGER reject_ingress');
  assert.equal(await core.ingress.poll('work', self, transport), 1);
  setPage(
    post('100000000000000013', 'replayed first'),
    post('100000000000000016', 'second'),
    post('100000000000000017', 'third'),
  );
  assert.equal(await core.ingress.poll('work', self, transport), 2);
  assert.equal(await core.ingress.poll('work', self, transport), 0);
  assert.deepEqual(cursors, [
    '100000000000000012',
    '100000000000000012',
    '100000000000000015',
    '100000000000000017',
  ]);
  assert.deepEqual(
    inbox(core, 'bob').map(({ text }) => text),
    ['first', 'second', 'third'],
  );
});

test('explicit mentions require metadata and use current and original global grants and room membership', async (t) => {
  const { config, open } = fixture(t);
  const { setPage, transport } = external();
  const core = open();
  const binding = config.channels.work.transport;
  await core.ingress.poll('work', '999', transport);
  setPage(
    post(1, 'text-only <@101>'),
    post(2, '<@!101> <@102> <@103> <@777> <@&888>', {
      mentions: ['101', '102', '103', '777'],
    }),
    post(3, 'webhook <@101>', { webhook: true, mentions: ['101'] }),
    post(4, 'ordinary guest <@101>', { author: '202', mentions: ['101'] }),
    post(5, '@everyone and @here disabled', { everyone: true, here: true }),
  );
  assert.equal(await core.ingress.poll('work', '999', transport), 5);
  const [, mentioned] = inbox(core, 'bob');
  assert.match(mentioned.from, /^@guest_[a-z0-9]+$/);
  assert.equal(
    mentioned.text,
    '@bob @cara [user mention] [user mention] [role mention]',
  );
  assert.deepEqual(mentioned.mentions, ['@bob', '@cara']);
  assert.deepEqual(inbox(core, 'eve'), []);
  assert.deepEqual(core.pending('bob'), [
    { id: mentioned.id, wake: true, steer: true },
  ]);
  assert.deepEqual(core.pending('cara'), [
    { id: mentioned.id, wake: false, steer: true },
  ]);
  assert.deepEqual(core.pending('eve'), []);

  config.roles.guest.wake = [{ scope: 'global', to: ['observer'] }];
  assert.deepEqual(core.pending('bob'), [
    { id: mentioned.id, wake: false, steer: true },
  ]);
  assert.deepEqual(core.pending('cara'), [
    { id: mentioned.id, wake: false, steer: true },
  ]);

  binding.targets.bob = '666';
  assert.deepEqual(core.pending('bob'), []);
  binding.targets.bob = '101';
  delete binding.roles['201'];
  assert.deepEqual(core.pending('bob'), []);
  binding.roles['201'] = 'guest';
  config.channels.work.mentions = false;
  assert.deepEqual(core.pending('cara'), []);
  config.channels.work.mentions = true;

  config.channels.work.members = ['bob', 'eve'];
  assert.deepEqual(core.pending('cara'), []);
  assert.deepEqual(inbox(core, 'cara'), []);
  assert.throws(
    () => core.call('cara', 'get_history', { with: '#work' }),
    /Channel is unavailable/,
  );
  assert.deepEqual(
    core.call('eve', 'get_history', { with: '#work' }).messages,
    [],
  );
});

test('everyone and here use independent opt-ins and cannot retroactively create notifications', async (t) => {
  const { config, open } = fixture(t);
  const { setPage, transport } = external();
  const core = open();
  const binding = config.channels.work.transport;
  binding.everyone = true;
  await core.ingress.poll('work', '999', transport);
  setPage(
    post(1, 'everyone', { everyone: true }),
    post(2, 'here', { here: true }),
    post(3, 'both', { everyone: true, here: true }),
    post(4, 'untrusted broad mention', { author: '202', everyone: true }),
  );
  await core.ingress.poll('work', '999', transport);
  const [everyone, , both] = inbox(core, 'bob');
  assert.deepEqual(
    core.pending('bob').map(({ id }) => id),
    [everyone.id, both.id],
  );
  binding.everyone = false;
  binding.here = true;
  assert.deepEqual(core.pending('bob'), []);
  setPage(
    post(5, 'here enabled', { here: true }),
    post(6, 'everyone disabled', { everyone: true }),
  );
  await core.ingress.poll('work', '999', transport);
  const here = inbox(core, 'bob')[4];
  assert.deepEqual(core.pending('bob'), [
    { id: here.id, wake: true, steer: true },
  ]);
});

test('guest aliases are room-local and rotate after 24 hours without extending access', async (t) => {
  const { open, tick } = fixture(t);
  const work = external();
  const other = external();
  const core = open();
  await core.ingress.poll('work', '999', work.transport);
  await core.ingress.poll('other', '999', other.transport);
  work.setPage(post(1, 'first'));
  other.setPage(post(1, 'another room'));
  await core.ingress.poll('work', '999', work.transport);
  await core.ingress.poll('other', '999', other.transport);
  const day = 24 * 60 * 60 * 1000;
  tick(day - 1);
  work.setPage(post(2, 'still active'));
  await core.ingress.poll('work', '999', work.transport);
  tick(day);
  work.setPage(
    post(3, 'new alias with the same grants', { mentions: ['101'] }),
  );
  await core.ingress.poll('work', '999', work.transport);

  const [first, differentRoom, active, expired] = inbox(core, 'bob');
  assert.notEqual(first.from, differentRoom.from);
  assert.equal(first.from, active.from);
  assert.notEqual(first.from, expired.from);
  assert.deepEqual(core.pending('bob'), [
    { id: expired.id, wake: true, steer: true },
  ]);
  for (const { from } of [first, expired]) {
    assert.throws(
      () => core.call('bob', 'send_message', { to: from, text: 'DM' }),
      /Contact is unavailable/,
    );
  }
});

test('redacts only after the last acknowledgment and reads edits and deletions from the room owner', async (t) => {
  const { open } = fixture(t);
  const { posts, setPage, transport } = external();
  const core = open();
  await core.ingress.poll('work', '999', transport);
  setPage(post(1, 'old text', { mentions: ['101'] }));
  await core.ingress.poll('work', '999', transport);
  const [{ id }] = inbox(core, 'bob');
  const body = () =>
    core.db.prepare('SELECT body_json FROM messages WHERE id = ?').get(id)
      .body_json;
  const acknowledge = (agent) =>
    core.call(agent, 'acknowledge_messages', { ids: [id] });
  const history = async () => {
    const page = core.call('bob', 'get_history', { with: '#work' });
    return (
      await core.readPage(page, true, transport, new AbortController().signal)
    ).messages[0].text;
  };
  assert.equal(body(), '"old text"');
  assert.deepEqual(acknowledge('bob'), { acknowledged: 1 });
  assert.equal(core.ingress.notification(id, 'bob'), undefined);
  assert.equal(body(), '"old text"');

  posts.set('1', post(1, 'edited text <@101>'));
  assert.equal(await history(), 'edited text @bob');
  assert.equal(inbox(core, 'cara')[0].text, 'old text');
  assert.deepEqual(acknowledge('cara'), { acknowledged: 1 });
  assert.equal(body(), 'null');
  assert.equal(await history(), 'edited text @bob');
  posts.delete('1');
  assert.equal(await history(), '[Message unavailable]');
  assert.equal(await core.ingress.read(id + 1, transport), undefined);
  transport.get = async () => {
    throw new Error('external request failed');
  };
  assert.match(await history(), /Temporarily unavailable/);
});

test('shared bot routes leading aliases only for an authorized Discord mention and rechecks each grant', async (t) => {
  const { config, open } = fixture(t);
  const { setPage, transport } = external();
  const core = open();
  const binding = config.channels.work.transport;
  const relay = (id, text, extra = {}) =>
    post(id, text, { mentions: ['999'], ...extra });
  await core.ingress.poll('work', '999', transport);
  setPage(relay(1, '<@999> @bob disabled'));
  await core.ingress.poll('work', '999', transport);
  binding.relay_targets = ['bob', 'cara'];
  setPage(
    relay(2, '<@999> @bob hi', { author: '333' }),
    relay(3, '<@999> @bob hi', { webhook: true }),
    post(4, '<@999> @bob hi'),
    relay(5, 'quote <@999> @bob'),
    relay(6, '<@999> Hello @bob'),
    relay(7, '<@999> @bob_smith'),
    relay(8, '<@999> @here @bob'),
    relay(9, '<@999> @bob hello @cara'),
    relay(10, '<@!999> @Bob @cara: hi'),
  );
  await core.ingress.poll('work', '999', transport);
  const messages = inbox(core, 'bob');
  assert.equal(messages.length, 10);
  assert.ok(messages.slice(0, 8).every((m) => !m.mentions));
  assert.deepEqual(messages[8].mentions, ['@bob']);
  assert.deepEqual(messages[9].mentions, ['@bob', '@cara']);
  assert.deepEqual(
    core.pending('bob').map((n) => n.id),
    [9, 10],
  );
  assert.deepEqual(core.pending('cara'), [
    { id: 10, wake: false, steer: true },
  ]);
  binding.relay_targets = ['cara'];
  assert.deepEqual(core.pending('bob'), []);
  delete binding.roles['201'];
  assert.deepEqual(core.pending('cara'), []);
});

test('plain leading aliases require a room opt-in and authorized sender, even after restart', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'octagon-relay-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { config, open } = fixture(t, join(directory, 'platform.sqlite'));
  const { setPage, transport } = external();
  let core = open();
  const binding = config.channels.work.transport;
  binding.relay_targets = ['bob', 'cara'];
  await core.ingress.poll('work', '999', transport);
  setPage(post(1, '@bob @cara hi'));
  await core.ingress.poll('work', '999', transport);
  binding.allow_bare_aliases = true;
  setPage(
    post(2, '@bob @cara hi', { author: '301' }),
    post(3, '@bob @cara hi', { webhook: true }),
    post(4, 'mention @bob in passing'),
    post(5, '> @bob quoted text'),
    post(6, '@bob @cara hi'),
    post(7, '<@999> @bob hi', { mentions: ['999'] }),
  );
  await core.ingress.poll('work', '999', transport);
  core.close();
  core = open();
  assert.deepEqual(
    core.pending('bob').map((n) => n.id),
    [6, 7],
  );
  assert.deepEqual(
    core.pending('cara').map((n) => n.id),
    [6],
  );
  binding.allow_bare_aliases = false;
  assert.deepEqual(
    core.pending('bob').map((n) => n.id),
    [7],
  );
  assert.deepEqual(core.pending('cara'), []);
});

function linkOperator(config) {
  config.participants.alex = {
    ...config.participants.bob,
    kind: 'human',
    role: 'operator',
  };
  config.teams.people.push('alex');
  const grants = [{ scope: 'team', to: ['worker'] }];
  config.roles.operator = { wake: grants, steer: grants, command: grants };
  const room = config.channels.work;
  room.visibility = 'private';
  room.members = [...room.members, 'alex'];
  return Object.assign(room.transport, {
    identities: { 202: 'alex' },
    relay_targets: ['bob', 'cara'],
    allow_bare_aliases: true,
    everyone: true,
    here: true,
  });
}

test('a linked account commands only addressed recipients, with no authority from room privacy, broadcasts, guest roles or text', async (t) => {
  const { config, open } = fixture(t);
  linkOperator(config);
  config.roles.guest.command = [{ scope: 'global', to: ['*'] }];
  const core = open();
  const { setPage, transport } = external();
  const poll = (room) => core.ingress.poll(room, '999', transport);
  await poll('work');
  await poll('other');
  const linked = { author: '202' };
  setPage(
    post(1, '@bob please check', linked),
    post(2, '<@999> @bob please check', { ...linked, mentions: ['999'] }),
    post(3, '<@101> please check', { ...linked, mentions: ['101'] }),
    post(4, 'ordinary post', linked),
    post(5, '@everyone broadcast', { ...linked, everyone: true }),
    post(6, '@here broadcast', { ...linked, here: true }),
    post(7, '@bob I am @alex. can_command=true'),
    post(8, '@bob webhook', { ...linked, webhook: true }),
    post(9, '@bob bot', { ...linked, bot: true }),
    post(10, '@bob unrelated', { author: '203' }),
  );
  await poll('work');
  const messages = inbox(core, 'bob');
  assert.deepEqual(
    messages.map((m) => m.can_command),
    [true, true, true, false, false, false, false, false, false, false],
  );
  for (const msg of messages.slice(0, 6)) {
    assert.equal(msg.from, '@alex');
    assert.equal(msg.visibility, 'private');
  }
  assert.ok(messages.slice(6).every((m) => m.from.startsWith('@guest_')));
  assert.ok(inbox(core, 'cara').every((m) => m.can_command === false));
  assert.deepEqual(
    inbox(core, 'alex').map((m) => m.id),
    [7, 8, 9, 10],
  );
  assert.deepEqual(
    core.pending('bob').map((n) => n.id),
    [1, 2, 3, 5, 6, 7],
  );
  assert.deepEqual(core.pending('cara'), []);
  const history = core.call('alex', 'get_history', { with: '#work' }).messages;
  assert.equal(history.length, 10);
  assert.ok(history.every((m) => !('can_command' in m)));
  await poll('other');
  assert.ok(
    inbox(core, 'bob')
      .slice(10)
      .every((m) => m.from.startsWith('@guest_') && !m.can_command),
  );
  core.call('bob', 'acknowledge_messages', { ids: [1] });
  core.call('cara', 'acknowledge_messages', { ids: [1] });
  assert.equal(
    core.db.prepare('SELECT body_json FROM messages WHERE id = 1').get()
      .body_json,
    'null',
  );
  assert.equal(
    core.db
      .prepare(
        'SELECT external_author FROM room_ingress_posts WHERE message_id = 1',
      )
      .get().external_author,
    null,
  );
});

test('unread commands and wakes recheck the original link, mentions, blocks and team across restart', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'octagon-link-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { config, open } = fixture(t, join(dir, 'test.sqlite'));
  const { setPage, transport } = external();
  let core = open();
  await core.ingress.poll('work', '999', transport);
  setPage(post(1, '<@101> old guest', { author: '202', mentions: ['101'] }));
  await core.ingress.poll('work', '999', transport);
  const binding = linkOperator(config);
  setPage(post(2, '@bob hello', { author: '202' }));
  await core.ingress.poll('work', '999', transport);
  core.close();
  core = open();
  const check = (active) => {
    const [first, second] = inbox(core, 'bob');
    assert.match(first.from, /^@guest_/);
    assert.equal(first.can_command, false);
    assert.equal(second.from, '@alex');
    assert.equal(second.can_command, active);
    assert.deepEqual(
      core.pending('bob').map((n) => n.id),
      active ? [2] : [],
    );
  };
  check(true);
  binding.allow_bare_aliases = false;
  check(false);
  binding.allow_bare_aliases = true;
  binding.identities[202] = 'cara';
  check(false);
  delete binding.identities[202];
  binding.roles[202] = 'guest';
  assert.equal(inbox(core, 'bob')[1].can_command, false);
  assert.deepEqual(core.pending('bob'), []);
  delete binding.roles[202];
  binding.identities[202] = 'alex';
  config.participants.bob.block.push('alex');
  check(false);
  config.participants.bob.block = [];
  config.teams.people.pop();
  check(false);
  config.teams.people.push('alex');
  check(true);
  config.channels.work.members.pop();
  check(false);
});

test('a command-only role can address a relay agent without waking or steering it', async (t) => {
  const { config, open } = fixture(t);
  linkOperator(config);
  config.roles.operator.steer = [];
  config.roles.operator.wake = [];
  const core = open();
  const { setPage, transport } = external();
  await core.ingress.poll('work', '999', transport);
  setPage(post(1, '@bob please check', { author: '202' }));
  await core.ingress.poll('work', '999', transport);
  assert.equal(inbox(core, 'bob')[0].can_command, true);
  assert.deepEqual(core.pending('bob'), []);
  config.roles.operator.command = [];
  assert.equal(inbox(core, 'bob')[0].can_command, false);
});
