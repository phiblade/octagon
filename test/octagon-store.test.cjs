const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { RoomStore } = require('../dist/octagon/store');
const {
  config,
  fixture,
  message,
  ready,
  finish,
} = require('./helpers/octagon.cjs');
test('one shared history, per-agent receipts, exact controls and durable rotation', (t) => {
  const f = fixture(t);
  f.store.observe(message());
  const a = finish(f, 'host', 'next.');
  assert.match(a.payload, /0 \| 2$/);
  assert.deepEqual(f.store.queue(), ['host', 'guest', 'visitor']);
  assert.equal(f.store.counts('host').pending, 0);
  assert.equal(f.store.counts('guest').pending, 1);
  finish(f, 'guest', 'done.');
  assert.deepEqual(f.store.queue(), ['host', 'visitor', 'guest']);
  f.reopen();
  assert.deepEqual(f.store.queue(), ['host', 'visitor', 'guest']);
  f.store.confirmNative(a.id, { text: 'next.' });
  assert.equal(f.store.cycle('host').stage, 1);
});
test('quiet next consumes finite timed opportunities and leaves priority intact', (t) => {
  const f = fixture(t, config(1));
  f.store.observe(message());
  for (const remaining of [2, 1, 0]) {
    const b = finish(f, 'host', 'next.');
    assert.match(b.payload, new RegExp('0 \\| ' + remaining + '$'));
  }
  assert.equal(f.store.nextDue('host'), null);
  assert.deepEqual(f.store.queue(), ['host']);
  f.clock.advance(1000000);
  assert.equal(f.store.prepare('host'), undefined);
});
test('new events debounce; duplicate/private outcomes do not reset peer timers; inflight outcomes preserve new activation', (t) => {
  const f = fixture(t);
  f.store.observe(message());
  const before = f.store.cycle('guest');
  assert.equal(f.store.observe(message()), 'duplicate');
  assert.deepEqual(f.store.cycle('guest'), before);
  const b = ready(f);
  f.store.begin('batches', b.id);
  f.store.observe(message('101', 'New activity', { timestamp: f.clock.now() }));
  const revision = f.store.cycle('host').revision,
    due = f.store.cycle('host').due;
  f.store.confirmNative(b.id, { text: 'done.' });
  assert.equal(f.store.cycle('host').revision, revision);
  assert.equal(f.store.cycle('host').due, due);
  assert.equal(f.store.counts('host').pending, 1);
});
test('public receipt rotates once, acknowledges own history, activates peers; gateway and HTTP ack may arrive in either order', (t) => {
  const f = fixture(t);
  f.store.observe(message());
  const b = finish(f, 'host', 'Hello everybody');
  const chunk = f.store.nextChunk(b.id);
  f.store.begin('chunks', chunk.id);
  const event = message('100000', chunk.content, {
    authorId: '900',
    speaker: 'Host',
    nonce: chunk.nonce,
    timestamp: f.clock.now(),
  });
  f.store.observe(event);
  assert.deepEqual(f.store.queue(), ['guest', 'visitor', 'host']);
  const peer = f.store.cycle('guest'),
    host = f.store.cycle('host');
  f.store.confirmChunk(chunk.id, event.id);
  assert.deepEqual(f.store.cycle('guest'), peer);
  assert.deepEqual(f.store.cycle('host'), host);
  assert.equal(f.store.counts('host').pending, 0);
  assert.equal(f.store.counts('guest').pending, 2);
  assert.equal(f.store.exchange(b.id).complete, true);
});
test('split public reply rotates on first confirmed chunk only and keeps one unfinished exchange', (t) => {
  const f = fixture(t);
  f.store.observe(message());
  const b = finish(f, 'host', 'x'.repeat(4500));
  let chunk = f.store.nextChunk(b.id);
  f.store.begin('chunks', chunk.id);
  f.store.confirmChunk(chunk.id, '100000');
  assert.equal(f.store.exchange(b.id).complete, false);
  assert.deepEqual(f.store.queue(), ['guest', 'visitor', 'host']);
  finish(f, 'guest', 'done.');
  assert.deepEqual(f.store.queue(), ['visitor', 'host', 'guest']);
  let id = 100001;
  while ((chunk = f.store.nextChunk(b.id))) {
    f.store.begin('chunks', chunk.id);
    f.store.confirmChunk(chunk.id, String(id++));
  }
  assert.deepEqual(f.store.queue(), ['visitor', 'host', 'guest']);
  assert.equal(f.store.exchange(b.id).complete, true);
});
test('catch-up fragments preserve stage, payload budget, Unicode and source progress', (t) => {
  const c = config(1);
  c.delivery.max_chars = 160;
  const f = fixture(t, c);
  const content = '😀z'.repeat(130);
  f.store.observe(message('100', content));
  let count = 0;
  while (f.store.counts('host').pending) {
    const b = finish(f, 'host', 'next.');
    assert.ok(b.payload.length <= 160);
    assert.match(b.payload, / \| 2$/);
    assert.ok(!/[\uD800-\uDBFF]$/.test(b.payload));
    assert.ok(++count < 30);
  }
  assert.ok(count > 2);
  assert.equal(f.store.cycle('host').stage, 1);
});
test('edits freeze separately per agent; deletes do not redeliver; pruning preserves lagging readers', (t) => {
  const f = fixture(t);
  f.store.observe(message('100', 'original'));
  const b = ready(f);
  f.store.begin('batches', b.id);
  f.store.observe(message('100', 'changed', { version: 1000 }));
  assert.equal(f.store.pending('host')[0].content, 'original');
  assert.equal(f.store.pending('guest')[0].content, 'changed');
  f.store.confirmNative(b.id, { text: 'done.' });
  assert.equal(f.store.prune(0), 0);
  f.store.deleteMessage('100');
  assert.equal(f.store.prune(0), 1);
  assert.equal(f.store.observe(message()), 'duplicate');
  assert.equal(f.store.counts('host').cached, 0);
  f.store.deleteMessage('101');
  assert.equal(f.store.observe(message('101')), 'duplicate');
});
test('recovery stages events durably and releases one debounced activation after all pages', (t) => {
  const f = fixture(t);
  f.store.beginRecovery();
  f.store.observe(message());
  f.store.observe(message('101'));
  assert.equal(f.store.prepare('host'), undefined);
  assert.equal(f.store.cycle('host').revision, 0);
  f.reopen();
  assert.equal(f.store.room().recovering, true);
  f.store.completeRecovery('101');
  assert.equal(f.store.cycle('host').revision, 2);
  f.store.completeRecovery('101');
  assert.equal(f.store.cycle('host').revision, 2);
  assert.equal(f.store.room().cursor, '101');
  f.clock.advance(10000);
  assert.ok(f.store.prepare('host'));
});
test('host proactive sample, additive pushback and sampled response deadlines survive restart', (t) => {
  const c = config();
  c.agents.host.proactive.enabled = true;
  c.agents.host.proactive.period_seconds = [20, 40];
  c.response.curves.initial.fuzz_seconds = 1;
  let draws = 0;
  const f = fixture(t, c, () => {
    draws++;
    return 0.5;
  });
  assert.equal(f.store.cycle('host').proactiveDue, 30000);
  assert.equal(f.store.cycle('guest').proactiveDue, null);
  f.store.observe(message());
  const host = f.store.cycle('host');
  assert.equal(host.proactiveDue, 32000);
  const samples = draws;
  f.reopen();
  assert.equal(draws, samples);
  assert.deepEqual(f.store.cycle('host'), host);
  f.store.observe(message());
  assert.equal(f.store.cycle('host').proactiveDue, 32000);
  finish(f, 'host', 'done.');
  assert.equal(f.store.cycle('host').proactiveDue, 32000);
  f.clock.advance(100000);
  const b = ready(f);
  assert.equal(b.proactive, true);
  f.store.begin('batches', b.id);
  f.store.observe(message('101', 'late', { timestamp: f.clock.now() }));
  f.store.confirmNative(b.id, { text: 'done.' });
  assert.equal(f.store.cycle('host').proactiveDue, f.clock.now() + 32000);
  assert.equal(f.store.cycle('host').due, f.clock.now() + 5000);
});
test('in-flight operations reopen uncertain, payloads persist, ownership and old databases are guarded', (t) => {
  const f = fixture(t);
  f.store.observe(message());
  const b = ready(f);
  f.store.begin('batches', b.id);
  f.reopen();
  assert.equal(f.store.active('host').state, 'uncertain');
  assert.equal(f.store.active('host').payload, b.payload);
  assert.throws(() => new RoomStore(f.path, f.c, () => 0), /owner/);
  const other = f.path + '.legacy',
    db = new DatabaseSync(other);
  db.exec('CREATE TABLE old_bridge(id TEXT)');
  db.close();
  assert.throws(() => new RoomStore(other, f.c, () => 0), /explicit migration/);
});
test('account limits persist, separate accounts are independent, and history has its own daily budget', (t) => {
  const f = fixture(t);
  for (let i = 0; i < 10; i++)
    assert.equal(f.store.reserve('primary', false), null);
  assert.equal(f.store.reserve('primary', false), 30000);
  assert.equal(f.store.reserve('other', false), null);
  f.reopen();
  assert.equal(f.store.reserve('primary', true), 30000);
  f.clock.advance(30000);
  assert.equal(f.store.reserve('primary', true), null);
});
test('transaction faults roll back before commit and preserve accepted state after commit', (t) => {
  let point = null;
  const f = fixture(
    t,
    config(),
    () => 0.5,
    (p) => {
      if (p === point) throw Error('disk fault');
    },
  );
  point = 'before_commit';
  assert.throws(() => f.store.observe(message()), /disk fault/);
  point = null;
  assert.equal(f.store.counts('host').cached, 0);
  point = 'after_commit';
  assert.throws(() => f.store.observe(message()), /disk fault/);
  point = null;
  f.reopen();
  assert.equal(f.store.counts('host').cached, 1);
  assert.equal(f.store.cycle('host').revision, 1);
});

test('daily history quota is account-scoped, survives restart, and does not block normal sends', (t) => {
  const f = fixture(t);
  for (let i = 0; i < 600; i++) {
    assert.equal(f.store.reserve('primary', true), null);
    f.clock.advance(3000);
  }
  assert.equal(f.store.reserve('primary', true), 86400000);
  f.reopen();
  assert.equal(f.store.reserve('primary', true), 86400000);
  assert.equal(f.store.reserve('primary', false), null);
  assert.equal(f.store.reserve('other', true), null);
});
test('a second process cannot claim the active SQLite database', (t) => {
  const { spawnSync } = require('node:child_process');
  const f = fixture(t);
  const result = spawnSync(
    process.execPath,
    [
      '-e',
      `
   const {DatabaseSync}=require('node:sqlite');
   const db=new DatabaseSync(process.argv[1]);
   db.exec('PRAGMA busy_timeout=50');
   try {db.exec("INSERT INTO meta(id,data) VALUES('intruder','{}')");process.exit(3);}
   catch(e){if(!/locked|busy/.test(e.message))throw e;}
   db.close();
 `,
      f.path,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
});

const { narratorConfig } = require('./helpers/octagon.cjs');
test('narrator catch-up progress and proactive deadline survive restart without quiet turns', (t) => {
  const c = narratorConfig();
  c.delivery.max_chars = 256;
  const f = fixture(t, c);
  f.store.observe(message('100', 'x'.repeat(600)));
  finish(f, 'narrator', 'next.');
  assert.ok(f.store.counts('narrator').pending > 0);
  const cycle = f.store.cycle('narrator');
  f.reopen();
  assert.deepEqual(f.store.cycle('narrator'), cycle);
  while (f.store.counts('narrator').pending)
    assert.ok(finish(f, 'narrator', 'next.').payload.endsWith(' | 0'));
  assert.equal(f.store.cycle('narrator').due, null);
  assert.deepEqual(f.store.queue(), ['host', 'guest']);
});
test('changing a participant to narrator cancels unsent reactive work and preserves other queue positions', (t) => {
  const c = narratorConfig();
  c.agents.narrator.role = 'participant';
  c.response.queue.initial_order.push('narrator');
  const f = fixture(t, c);
  f.store.observe(message());
  finish(f, 'host', 'done.');
  const unsent = ready(f, 'narrator');
  assert.equal(unsent.attempts, 0);
  c.agents.narrator.role = 'narrator';
  f.reopen();
  assert.deepEqual(f.store.queue(), ['guest', 'host']);
  assert.equal(f.store.active('narrator'), undefined);
  assert.equal(f.store.cycle('narrator').due, null);
  assert.equal(f.store.counts('narrator').pending, 1);
  assert.equal(f.store.nextDue('narrator'), 32000);
  c.agents.narrator.role = 'participant';
  f.reopen();
  assert.deepEqual(f.store.queue(), ['guest', 'host', 'narrator']);
  f.store.observe(message('101'));
  assert.ok(f.store.cycle('narrator').due !== null);
});
test('role change preserves uncertain sends for reconciliation without continuing the old reactive cycle', (t) => {
  const c = narratorConfig();
  c.agents.narrator.role = 'participant';
  c.response.queue.initial_order.push('narrator');
  c.delivery.max_chars = 256;
  const f = fixture(t, c);
  f.store.observe(message('100', 'x'.repeat(600)));
  const op = ready(f, 'narrator');
  f.store.begin('batches', op.id);
  c.agents.narrator.role = 'narrator';
  f.reopen();
  assert.equal(f.store.active('narrator').state, 'uncertain');
  assert.equal(f.store.active('narrator').payload, op.payload);
  f.store.confirmNative(op.id, { text: 'next.' });
  assert.equal(f.store.cycle('narrator').due, null);
  assert.ok(f.store.counts('narrator').pending > 0);
  assert.deepEqual(f.store.queue(), ['host', 'guest']);
});
