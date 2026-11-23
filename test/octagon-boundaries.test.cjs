const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { RoomStore } = require('../dist/octagon/store');
const { OctagonRoom } = require('../dist/octagon/runtime');
const { FakeClock } = require('../dist/native/fakes');
const {
  config,
  fixture,
  message,
  ready,
  finish,
  transports,
} = require('./helpers/octagon.cjs');

function addGuest(c) {
  c.agents.guest = config(2).agents.guest;
  c.response.queue.initial_order.push('guest');
}

// Tests below edit a closed database only to emulate the previous schema or
// inspect a failed startup. They never touch a live room's database.
function editableFixture(t, fault) {
  const dir = mkdtempSync(join(tmpdir(), 'octagon-boundary-'));
  const path = join(dir, 'room.sqlite');
  const c = config(1),
    clock = new FakeClock();
  let store;
  const reopen = (edit) => {
    store?.close();
    store = undefined;
    if (edit) {
      const db = new DatabaseSync(path);
      try {
        edit(db);
      } finally {
        db.close();
      }
    }
    store = new RoomStore(
      path,
      c,
      () => clock.now(),
      () => 0.5,
      fault,
    );
    return store;
  };
  t.after(() => {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  reopen();
  return {
    c,
    clock,
    path,
    reopen,
    get store() {
      return store;
    },
  };
}

test('initial Kin boundaries are established with the first eligible message and never reset', (t) => {
  const f = fixture(t);
  assert.equal(f.store.kin('host').start_message_id, null);
  f.store.observe(message('99', 'DM', { isDM: true }));
  f.store.observe(message('98', 'elsewhere', { channelId: '801' }));
  assert.equal(f.store.kin('host').start_message_id, null);
  f.store.observe(message('100'));
  for (const kin of Object.keys(f.c.agents))
    assert.equal(f.store.kin(kin).start_message_id, '100');
  finish(f, 'host', 'done.');
  f.reopen();
  f.store.observe(message('101'));
  assert.equal(f.store.kin('host').start_message_id, '100');
  assert.deepEqual(
    f.store.pending('host').map((m) => m.id),
    ['101'],
  );
  assert.deepEqual(
    f.store.pending('guest').map((m) => m.id),
    ['100', '101'],
  );
});

test('adding a Kin preserves existing progress and starts after stored history, including unseen older backfill', (t) => {
  const f = fixture(t, config(1));
  f.store.observe(message('100', 'old first'));
  finish(f, 'host', 'done.');
  f.store.observe(message('200', 'old pending'));
  const before = f.store.cycle('host');
  addGuest(f.c);
  f.reopen();
  assert.deepEqual(f.store.cycle('host'), before);
  assert.equal(f.store.kin('host').start_message_id, '100');
  assert.deepEqual(f.store.kin('guest'), {
    id: 'guest',
    start_message_id: null,
    start_after_message_id: '200',
  });
  assert.equal(f.store.counts('guest').pending, 0);
  assert.deepEqual(f.store.queue(), ['host', 'guest']);
  f.store.beginRecovery();
  f.store.observe(message('150', 'old gap'));
  f.store.observe(message('200', 'edited before joining', { version: 1 }));
  f.store.completeRecovery('200');
  assert.equal(f.store.cycle('guest').revision, 0);
  assert.equal(f.store.kin('guest').start_message_id, null);
  f.reopen();
  f.store.observe(message('201', 'first new context'));
  assert.equal(f.store.kin('guest').start_message_id, '201');
  f.store.observe(message('199', 'another old gap'));
  assert.deepEqual(
    f.store.pending('guest').map((m) => m.id),
    ['201'],
  );
  assert.deepEqual(
    f.store.pending('host').map((m) => m.id),
    ['150', '199', '200', '201'],
  );
  f.reopen();
  assert.equal(f.store.kin('guest').start_message_id, '201');
});

test('new Kin joining cutoff survives a fully pruned cache and compares large IDs precisely', (t) => {
  const f = fixture(t, config(1));
  const first = '1064347961309540424',
    latest = '1064347961309540426';
  f.store.observe(message(first));
  f.store.observe(message(latest));
  finish(f, 'host', 'done.');
  assert.equal(f.store.prune(0), 2);
  addGuest(f.c);
  f.reopen();
  assert.equal(f.store.kin('guest').start_after_message_id, latest);
  f.store.observe(message('1064347961309540425', 'previously unseen gap'));
  assert.equal(f.store.counts('guest').pending, 0);
  f.store.observe(message('1064347961309540427', 'joined'));
  assert.equal(f.store.kin('guest').start_message_id, '1064347961309540427');
});

test('joining respects the backfill cursor, and a pending boundary survives restart', (t) => {
  const f = fixture(t, config(1));
  f.store.observe(message());
  f.store.completeRecovery('200');
  addGuest(f.c);
  f.reopen();
  assert.equal(f.store.kin('guest').start_after_message_id, '200');
  f.reopen();
  f.store.beginRecovery();
  f.store.observe(message('150'));
  f.store.observe(message('201', 'new since joining cutoff'));
  f.store.completeRecovery('201');
  assert.equal(f.store.kin('guest').start_message_id, '201');
  assert.deepEqual(
    f.store.pending('guest').map((m) => m.id),
    ['201'],
  );
});

test('staged old messages do not activate or push back a newly added narrator', (t) => {
  const f = fixture(t, config(1));
  f.store.beginRecovery();
  f.store.observe(message('100'));
  f.store.observe(message('200'));
  addGuest(f.c);
  f.c.agents.guest.role = 'narrator';
  f.c.agents.guest.proactive.enabled = true;
  f.reopen();
  const narrator = f.store.cycle('guest');
  f.store.completeRecovery('200');
  assert.deepEqual(f.store.cycle('guest'), narrator);
  assert.equal(f.store.counts('guest').pending, 0);
  assert.deepEqual(f.store.queue(), ['host']);
  f.store.observe(message('201'));
  assert.equal(
    f.store.cycle('guest').proactiveDue,
    narrator.proactiveDue + 2000,
  );
  assert.equal(f.store.cycle('guest').due, null);
});

test('edits, deletions and pruning tolerate messages without receipts for later Kins', (t) => {
  const f = fixture(t, config(1));
  f.store.observe(message('100'));
  f.store.observe(message('200'));
  finish(f, 'host', 'done.');
  addGuest(f.c);
  f.reopen();
  assert.equal(
    f.store.observe(message('100', 'edit', { version: 1 })),
    'edited',
  );
  f.store.deleteMessage('200');
  assert.equal(f.store.prune(0), 2);
  f.store.observe(message('201', 'pending for both'));
  finish(f, 'host', 'done.');
  assert.equal(f.store.prune(0), 0);
  finish(f, 'guest', 'done.');
  assert.equal(f.store.prune(0), 1);
  f.reopen();
  assert.equal(f.store.kin('guest').start_message_id, '201');
  assert.equal(f.store.observe(message('201')), 'duplicate');
});

test('boundaries and receipts commit atomically, including a failure after commit', (t) => {
  let fail;
  const f = fixture(
    t,
    config(1),
    () => 0.5,
    (point) => {
      if (point === fail) throw Error('disk fault');
    },
  );
  f.store.observe(message('100'));
  addGuest(f.c);
  f.reopen();
  fail = 'before_commit';
  assert.throws(() => f.store.observe(message('101')), /disk fault/);
  fail = undefined;
  assert.equal(f.store.kin('guest').start_message_id, null);
  assert.equal(f.store.counts('guest').pending, 0);
  fail = 'after_commit';
  assert.throws(() => f.store.observe(message('102')), /disk fault/);
  fail = undefined;
  f.reopen();
  assert.equal(f.store.kin('guest').start_message_id, '102');
  assert.deepEqual(
    f.store.pending('guest').map((m) => m.id),
    ['102'],
  );
});

function asVersionOne(db) {
  db.exec('DROP TABLE kins; PRAGMA user_version=1;');
}

test('version-one upgrade preserves old boundaries, fragments and unfinished exchanges while adding a Kin', (t) => {
  const f = editableFixture(t);
  f.c.delivery.max_chars = 256;
  f.store.observe(message('100', 'x'.repeat(600)));
  finish(f, 'host', 'next.');
  const pending = f.store.pending('host');
  assert.ok(pending[0].offset > 0);
  const op = ready(f);
  f.store.begin('batches', op.id);
  const cycle = f.store.cycle('host');
  addGuest(f.c);
  f.reopen(asVersionOne);
  assert.equal(f.store.kin('host').start_message_id, '100');
  assert.equal(f.store.kin('guest').start_after_message_id, '100');
  assert.deepEqual(f.store.pending('host'), pending);
  assert.deepEqual(f.store.cycle('host'), cycle);
  assert.equal(f.store.active('host').state, 'uncertain');
  assert.equal(f.store.active('host').payload, op.payload);
  assert.equal(f.store.counts('guest').pending, 0);
  f.reopen((db) => {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
  });
  assert.equal(f.store.kin('host').start_message_id, '100');
});

test('version-one upgrade rolls back schema and records together on startup failure', (t) => {
  let fail = false;
  const f = editableFixture(t, (point) => {
    if (fail && point === 'before_commit') throw Error('disk fault');
  });
  f.store.observe(message('100'));
  fail = true;
  assert.throws(() => f.reopen(asVersionOne), /disk fault/);
  fail = false;
  f.reopen((db) => {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
    assert.equal(
      db.prepare("SELECT name FROM sqlite_master WHERE name='kins'").get(),
      undefined,
    );
  });
  assert.equal(f.store.kin('host').start_message_id, '100');
  assert.equal(f.store.counts('host').pending, 1);
});

test('removing or reassigning existing identities is rejected without damaging persisted state', (t) => {
  const f = editableFixture(t);
  f.store.observe(message());
  const original = structuredClone(f.c);
  const changes = [
    (c) => {
      c.room.discord_channel_id = '801';
    },
    (c) => {
      c.agents.host.agent.id = 'replacement';
    },
    (c) => {
      c.agents.host.discord_bot_id = '999';
    },
    (c) => {
      c.agents.host.account = 'other';
    },
    (c) => {
      delete c.agents.host;
      addGuest(c);
      c.response.queue.initial_order = ['guest'];
    },
  ];
  for (const change of changes) {
    change(f.c);
    assert.throws(() => f.reopen(), /explicit migration/);
    Object.assign(f.c, structuredClone(original));
    f.reopen();
    assert.equal(f.store.kin('host').start_message_id, '100');
    assert.equal(f.store.counts('host').pending, 1);
  }
});

test('missing version-two Kin state is an error rather than a silently reset boundary', (t) => {
  const f = editableFixture(t);
  f.store.observe(message());
  assert.throws(
    () => f.reopen((db) => db.exec("DELETE FROM kins WHERE id='host'")),
    /Missing Kin state/,
  );
});

test('fake API deliveries give a newly added Kin only new context and retain peer/own-reply behavior', async (t) => {
  const f = fixture(t, config(1));
  f.store.observe(message('100', 'before guest joined'));
  addGuest(f.c);
  f.reopen();
  const apis = transports(f.c, f.clock);
  apis.guest.kin.onSend = async () => ({ text: 'Hello from the guest.' });
  const room = new OctagonRoom(f.store, apis, f.clock);
  try {
    room.start();
    await room.settled();
    f.clock.advance(5000);
    await room.settled();
    assert.equal(apis.guest.kin.calls.length, 0);
    assert.match(apis.host.kin.calls[0].payload, /before guest joined/);
    room.ingest(message('101', 'after guest joined'));
    await room.settled();
    f.clock.advance(5000);
    await room.settled();
    assert.equal(apis.guest.kin.calls.length, 1);
    assert.match(apis.guest.kin.calls[0].payload, /after guest joined/);
    assert.doesNotMatch(apis.guest.kin.calls[0].payload, /before guest joined/);
    assert.equal(apis.guest.discord.posts.length, 1);
    assert.equal(f.store.counts('guest').pending, 0);
    f.clock.advance(5000);
    await room.settled();
    assert.ok(
      apis.host.kin.calls.some((op) =>
        op.payload.includes('Hello from the guest.'),
      ),
    );
    assert.equal(apis.guest.kin.calls.length, 1);
  } finally {
    await room.stop();
  }
});
