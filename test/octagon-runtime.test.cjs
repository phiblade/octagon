const { test } = require('node:test');
const assert = require('node:assert/strict');
const { OctagonRoom } = require('../dist/octagon/runtime');
const { PermanentFailure, RejectedRequest } = require('../dist/native/types');
const {
  config,
  fixture,
  message,
  transports,
} = require('./helpers/octagon.cjs');
const flush = () => new Promise((resolve) => setImmediate(resolve));

function scenario(t, c = config(), fault) {
  const cleanup = [];
  const f = fixture({ after: (fn) => cleanup.push(fn) }, c, () => 0.5, fault);
  const apis = transports(c, f.clock),
    logs = [];
  let room = new OctagonRoom(f.store, apis, f.clock, (event, detail) =>
    logs.push({ event, ...detail }),
  );
  t.after(async () => {
    await room.stop();
    for (const fn of cleanup) fn();
  });
  return {
    f,
    apis,
    logs,
    get room() {
      return room;
    },
    async restart() {
      await room.stop();
      f.reopen();
      room = new OctagonRoom(f.store, apis, f.clock, (event, detail) =>
        logs.push({ event, ...detail }),
      );
      room.start();
      await room.settled();
    },
    async advance(ms) {
      f.clock.advance(ms);
      await room.settled();
    },
  };
}

test('separate agents overlap, each agent stays serialized, and a late result cannot dismiss newer messages', async (t) => {
  const s = scenario(t);
  let release;
  s.apis.host.agent.onSend = () => new Promise((r) => (release = r));
  s.room.ingest(message());
  await s.room.settled();
  s.f.clock.advance(5000);
  await flush();
  assert.equal(s.apis.host.agent.active, 1);
  assert.equal(s.apis.guest.agent.calls.length, 1);
  assert.equal(s.apis.visitor.agent.calls.length, 1);
  s.room.ingest(message('101', 'while host thinks', { timestamp: 5000 }));
  await flush();
  assert.equal(s.apis.host.agent.calls.length, 1);
  s.apis.host.agent.onSend = async () => ({ text: 'done.' });
  release({ text: 'done.' });
  await s.room.settled();
  assert.equal(s.f.store.counts('host').pending, 1);
  await s.advance(5000);
  assert.equal(s.apis.host.agent.calls.length, 2);
  assert.equal(s.apis.host.agent.maxActive, 1);
  assert.match(s.apis.host.agent.calls[1].payload, /while host thinks/);
});
test('every new event restarts debounce, duplicate and edit do not; live timestamps use receipt time', async (t) => {
  const s = scenario(t, config(1));
  s.room.ingest(message());
  await s.room.settled();
  await s.advance(4000);
  s.room.ingest(message('101', 'tail', { timestamp: 0 }));
  await s.room.settled();
  assert.equal(s.f.store.cycle('host').due, 9000);
  s.room.ingest(message('101', 'edited', { version: 1000, timestamp: 0 }));
  await s.room.settled();
  await s.advance(4999);
  assert.equal(s.apis.host.agent.calls.length, 0);
  await s.advance(1);
  assert.equal(s.apis.host.agent.calls.length, 1);
  assert.match(s.apis.host.agent.calls[0].payload, /edited/);
});
test('next with no messages waits for settlement and reflection, then goes dormant', async (t) => {
  const s = scenario(t, config(1));
  s.apis.host.agent.onSend = async () => ({ text: 'next.' });
  s.room.ingest(message());
  await s.room.settled();
  await s.advance(5000);
  assert.equal(s.apis.host.agent.calls.length, 1);
  await s.advance(6000);
  await s.advance(7000);
  assert.deepEqual(
    s.apis.host.agent.calls.map((b) => b.payload.split('\n').at(-1)),
    ['0 | 2', '0 | 1', '0 | 0'],
  );
  assert.equal(s.apis.host.discord.posts.length, 0);
  assert.equal(s.f.clock.scheduled, 0);
  await s.advance(100000);
  assert.equal(s.apis.host.agent.calls.length, 3);
});
test('catch-up drains backlog without spending timed opportunities; done preserves undelivered backlog', async (t) => {
  const c = config(1);
  c.delivery.max_chars = 180;
  const s = scenario(t, c);
  let count = 0;
  s.apis.host.agent.onSend = async () => ({
    text: ++count < 3 ? 'next.' : 'done.',
  });
  s.room.ingest(message('100', 'abcd'.repeat(200)));
  await s.room.settled();
  await s.advance(5000);
  assert.equal(s.apis.host.agent.calls.length, 3);
  assert.ok(s.apis.host.agent.calls.every((b) => b.payload.endsWith(' | 2')));
  assert.equal(s.f.store.counts('host').pending, 1);
  await s.advance(60000);
  assert.equal(s.apis.host.agent.calls.length, 3);
  s.room.ingest(message('101', 'reactivates', { timestamp: s.f.clock.now() }));
  await s.room.settled();
  await s.advance(5000);
  assert.equal(s.apis.host.agent.calls.length, 4);
});
test('public reply resets peers and is delivered to them once, not echoed to its own agent', async (t) => {
  const s = scenario(t);
  s.apis.host.agent.onSend = async () => ({ text: 'Welcome to the bar.' });
  s.room.ingest(message());
  await s.room.settled();
  await s.advance(3000);
  assert.equal(s.apis.host.discord.posts.length, 1);
  assert.equal(s.apis.guest.agent.calls.length, 0);
  await s.advance(5000);
  assert.match(s.apis.guest.agent.calls[0].payload, /Welcome to the bar/);
  assert.equal(s.f.store.counts('host').pending, 0);
  assert.equal(s.apis.host.agent.calls.length, 1);
});
test('native acknowledgement loss reconciles after restart without regenerating or rotating twice', async (t) => {
  const s = scenario(t, config(1));
  s.apis.host.agent.onSend = async (b) => {
    s.apis.host.agent.history.set(b.id, { text: 'done.' });
    throw Error('accepted then disconnected');
  };
  s.room.ingest(message());
  await s.room.settled();
  await s.advance(5000);
  const before = s.apis.host.agent.calls[0];
  assert.equal(s.f.store.active('host').state, 'uncertain');
  await s.restart();
  await s.advance(10);
  assert.equal(s.apis.host.agent.calls.length, 1);
  assert.deepEqual(s.apis.host.agent.checks, [before.id]);
  assert.equal(s.f.store.active('host'), undefined);
  assert.equal(s.f.store.counts('host').pending, 0);
});
test('uncertain quiet generation is reconciled by immutable batch ID even with no message members', async (t) => {
  const c = config(1);
  c.agents.host.proactive.enabled = true;
  const s = scenario(t, c);
  s.apis.host.agent.onSend = async (b) => {
    s.apis.host.agent.history.set(b.id, { text: 'next.' });
    throw Error('lost ack');
  };
  s.room.start();
  await s.room.settled();
  await s.advance(30000);
  assert.equal(s.apis.host.agent.calls[0].members.length, 0);
  await s.restart();
  await s.advance(10);
  assert.equal(s.f.store.cycle('host').stage, 1);
  assert.equal(s.apis.host.agent.calls.length, 1);
});
test('lost Discord acknowledgement and split posts recover without reposting, with one rotation', async (t) => {
  const s = scenario(t, config(1));
  s.apis.host.agent.onSend = async () => ({ text: 'x'.repeat(4200) });
  const normal = s.apis.host.discord.onPost;
  let fail = true;
  s.apis.host.discord.onPost = async (chunk) => {
    const result = await normal(chunk);
    if (fail) {
      fail = false;
      throw Error('lost ack');
    }
    return result;
  };
  s.room.ingest(message());
  await s.room.settled();
  await s.advance(5000);
  assert.equal(s.apis.host.discord.posts.length, 1);
  await s.restart();
  await s.advance(10);
  assert.equal(s.apis.host.discord.posts.length, 3);
  assert.equal(s.apis.host.discord.calls.length, 3);
  assert.equal(s.apis.host.discord.checks.length, 1);
  assert.equal(s.f.store.counts('host').pending, 0);
  assert.equal(
    s.apis.host.discord.posts.map((p) => p.content).join(''),
    'x'.repeat(4200),
  );
});
test('gateway echo can acknowledge publication before an HTTP timeout', async (t) => {
  const s = scenario(t, config(1));
  s.apis.host.agent.onSend = async () => ({ text: 'Hello' });
  s.apis.host.discord.onPost = async (chunk) => {
    s.room.ingest(
      message('100000', chunk.content, {
        authorId: '900',
        nonce: chunk.nonce,
        timestamp: s.f.clock.now(),
      }),
    );
    throw Error('late HTTP timeout');
  };
  s.room.ingest(message());
  await s.room.settled();
  await s.advance(5000);
  assert.equal(s.f.store.active('host'), undefined);
  assert.equal(s.apis.host.discord.checks.length, 0);
  assert.equal(s.f.store.counts('host').cached, 2);
});
test('unknown outcome eventually blocks only its agent; absence from history never authorizes a resend', async (t) => {
  const c = config();
  c.delivery.max_reconcile_checks = 2;
  const s = scenario(t, c);
  s.apis.host.agent.onSend = async () => {
    throw Error('ambiguous');
  };
  s.room.ingest(message());
  await s.room.settled();
  await s.advance(5000);
  await s.advance(10);
  await s.advance(20);
  assert.equal(s.f.store.active('host').state, 'blocked');
  assert.equal(s.apis.host.agent.calls.length, 1);
  assert.equal(s.apis.host.agent.checks.length, 2);
  assert.equal(s.apis.guest.agent.calls.length, 1);
  assert.equal(s.f.store.counts('host').pending, 1);
});
test('only definitive rejection retries the same payload; permanent rejection stays blocked and logs redact provider details', async (t) => {
  const s = scenario(t);
  let count = 0;
  s.apis.host.agent.onSend = async () => {
    if (!count++) throw new RejectedRequest('secret-token', 10);
    return { text: 'done.' };
  };
  s.apis.guest.agent.onSend = async () => {
    throw new PermanentFailure('secret-token');
  };
  s.room.ingest(message());
  await s.room.settled();
  await s.advance(5000);
  await s.advance(10);
  assert.equal(s.apis.host.agent.calls.length, 2);
  assert.equal(
    s.apis.host.agent.calls[0].payload,
    s.apis.host.agent.calls[1].payload,
  );
  assert.equal(s.f.store.active('guest').state, 'blocked');
  assert.ok(!JSON.stringify(s.logs).includes('secret-token'));
});
test('shared account reservations and cooldowns delay calls without consuming opportunities', async (t) => {
  const s = scenario(t, config(1));
  for (let i = 0; i < 10; i++) s.f.store.reserve('primary', false);
  s.room.ingest(message());
  await s.room.settled();
  await s.advance(5000);
  assert.equal(s.apis.host.agent.calls.length, 0);
  assert.equal(s.f.store.cycle('host').stage, 0);
  await s.restart();
  await s.advance(25000);
  assert.equal(s.apis.host.agent.calls.length, 1);
  s.f.store.cooldown('primary', 40000);
  assert.equal(s.f.store.reserve('primary', false), 40000);
  assert.equal(s.f.store.reserve('other', false), null);
});
test('only enabled host initiates; quiet periods coalesce after long downtime; ordinary responses preserve pushback', async (t) => {
  const c = config();
  c.agents.host.proactive.enabled = true;
  const s = scenario(t, c);
  s.room.start();
  await s.room.settled();
  await s.advance(300000);
  assert.equal(s.apis.host.agent.calls.length, 1);
  assert.equal(s.apis.guest.agent.calls.length, 0);
  assert.equal(s.apis.visitor.agent.calls.length, 0);
  assert.equal(s.f.store.cycle('host').proactiveDue, 330000);
  s.room.ingest(message('100', 'activity', { timestamp: s.f.clock.now() }));
  await s.room.settled();
  await s.advance(5000);
  assert.equal(s.f.store.cycle('host').proactiveDue, 332000);
});
test('proactive/reactive collision coalesces after debounce and does not create two requests', async (t) => {
  const c = config(1);
  c.agents.host.proactive.enabled = true;
  c.agents.host.proactive.event_pushback_seconds = 0;
  const s = scenario(t, c);
  s.room.start();
  await s.room.settled();
  await s.advance(29000);
  s.room.ingest(message('100', 'event', { timestamp: 29000 }));
  await s.room.settled();
  await s.advance(1000);
  assert.equal(s.apis.host.agent.calls.length, 0);
  await s.advance(4000);
  assert.equal(s.apis.host.agent.calls.length, 1);
  assert.equal(s.apis.host.agent.calls[0].proactive, true);
  assert.equal(s.f.store.cycle('host').proactiveDue, 64000);
});
test('recovery gates native sends, deduplicates replay, and releases history after all pages', async (t) => {
  const s = scenario(t, config(1));
  s.room.beginRecovery();
  s.room.ingest(message());
  await s.room.settled();
  await s.advance(100000);
  assert.equal(s.apis.host.agent.calls.length, 0);
  await s.restart();
  s.room.ingest(message());
  s.room.completeRecovery('100');
  await s.room.settled();
  assert.equal(s.apis.host.agent.calls.length, 1);
  assert.equal(s.f.store.cycle('host').revision, 1);
});
test('database failure after durable send intent stops locally; restart reconciles instead of resending', async (t) => {
  let armed = false,
    commits = 0;
  const s = scenario(t, config(1), (point) => {
    if (armed && point === 'after_commit' && ++commits === 3)
      throw Error('disk fault');
  });
  s.room.ingest(message());
  await s.room.settled();
  armed = true;
  s.f.clock.advance(5000);
  await assert.rejects(s.room.settled(), /disk fault/);
  armed = false;
  assert.equal(s.apis.host.agent.calls.length, 0);
  assert.equal(s.f.store.active('host').state, 'in_flight');
  const b = s.f.store.active('host');
  s.apis.host.agent.history.set(b.id, { text: 'done.' });
  await s.restart();
  assert.equal(s.apis.host.agent.calls.length, 0);
  assert.equal(s.apis.host.agent.checks.length, 1);
});
test('exact lowercase controls: uppercase and old controls are public; mentions restricted and long replies split safely', async (t) => {
  const s = scenario(t, config(1));
  s.apis.host.agent.onSend = async () => ({
    text: 'none. <@200> @everyone <@999>',
  });
  s.room.ingest(message());
  await s.room.settled();
  await s.advance(5000);
  assert.equal(s.apis.host.discord.posts.length, 1);
  assert.deepEqual(JSON.parse(s.apis.host.discord.calls[0].allowed_mentions), {
    parse: [],
    users: ['200'],
    replied_user: false,
  });
  s.apis.host.agent.onSend = async () => ({ text: 'Done.' });
  s.room.ingest(message('101'));
  await s.room.settled();
  await s.advance(5000);
  assert.equal(s.apis.host.discord.posts[1].content, 'Done.');
});

test('manual bot posts are incoming context; only confirmed native replies are already known', async (t) => {
  const s = scenario(t, config(1));
  s.room.ingest(message('100', 'manual bot post', { authorId: '900' }));
  await s.room.settled();
  await s.advance(5000);
  assert.match(s.apis.host.agent.calls[0].payload, /manual bot post/);
});
test('a gateway echo without nonce is corrected by the HTTP receipt without self activation', async (t) => {
  const s = scenario(t, config(1));
  s.apis.host.agent.onSend = async () => ({ text: 'Hello' });
  s.apis.host.discord.onPost = async (chunk) => {
    s.room.ingest(
      message('100000', chunk.content, {
        authorId: '900',
        timestamp: s.f.clock.now(),
      }),
    );
    return { messageId: '100000' };
  };
  s.room.ingest(message());
  await s.room.settled();
  await s.advance(5000);
  assert.equal(s.f.store.counts('host').pending, 0);
  assert.equal(s.f.store.nextDue('host'), null);
  await s.advance(10000);
  assert.equal(s.apis.host.agent.calls.length, 1);
});
test('late correlation of a nonce-less echo preserves later human activity', async (t) => {
  const s = scenario(t, config(1));
  s.apis.host.agent.onSend = async () => ({ text: 'Hello' });
  s.apis.host.discord.onPost = async (chunk) => {
    s.room.ingest(
      message('100000', chunk.content, {
        authorId: '900',
        timestamp: s.f.clock.now(),
      }),
    );
    s.room.ingest(
      message('100001', 'human after echo', { timestamp: s.f.clock.now() }),
    );
    return { messageId: '100000' };
  };
  s.room.ingest(message());
  await s.room.settled();
  await s.advance(5000);
  assert.equal(s.f.store.counts('host').pending, 1);
  assert.equal(s.f.store.pending('host')[0].content, 'human after echo');
  assert.equal(s.f.store.nextDue('host'), 10000);
});
test('rate-limited opportunities batch the latest context and respect a renewed debounce', async (t) => {
  const s = scenario(t, config(1));
  for (let i = 0; i < 10; i++) s.f.store.reserve('primary', false);
  s.room.ingest(message());
  await s.room.settled();
  await s.advance(29000);
  assert.equal(s.f.store.active('host'), undefined);
  s.room.ingest(message('101', 'late context', { timestamp: s.f.clock.now() }));
  await s.room.settled();
  await s.advance(1000);
  assert.equal(s.apis.host.agent.calls.length, 0);
  await s.advance(4000);
  assert.equal(s.apis.host.agent.calls.length, 1);
  assert.match(s.apis.host.agent.calls[0].payload, /late context/);
});
test('control replies tolerate surrounding whitespace but not quotation marks', async (t) => {
  const s = scenario(t, config(1));
  s.apis.host.agent.onSend = async () => ({ text: '  done.\n' });
  s.room.ingest(message());
  await s.room.settled();
  await s.advance(5000);
  assert.equal(s.apis.host.discord.calls.length, 0);
  assert.equal(s.f.store.nextDue('host'), null);
  s.apis.host.agent.onSend = async () => ({ text: '"done."' });
  s.room.ingest(message('101'));
  await s.room.settled();
  await s.advance(5000);
  assert.equal(s.apis.host.discord.calls[0].content, '"done."');
});

const { narratorConfig } = require('./helpers/octagon.cjs');
test('disabled narrator caches human, bot, mention and backfill activity without participating', async (t) => {
  const s = scenario(t, narratorConfig(false));
  s.room.beginRecovery();
  s.room.ingest(message('100', 'backfill'));
  s.room.completeRecovery('100');
  await s.room.settled();
  await s.advance(5000);
  s.room.ingest(message('101', '<@902> hello narrator'));
  s.room.ingest(message('102', 'manual narrator post', { authorId: '902' }));
  await s.room.settled();
  await s.advance(60000);
  assert.equal(s.apis.narrator.agent.calls.length, 0);
  assert.equal(s.f.store.counts('narrator').pending, 3);
  assert.equal(s.f.store.cycle('narrator').due, null);
  assert.equal(s.f.store.cycle('narrator').revision, 0);
  assert.deepEqual(s.f.store.queue(), ['host', 'guest']);
});
test('narrator proactively posts queued context, pushes its timer once per event, and activates participants', async (t) => {
  const s = scenario(t, narratorConfig());
  s.apis.narrator.agent.onSend = async () => ({
    text: 'A bell rings from the empty tower.',
  });
  s.room.ingest(message());
  s.room.ingest(message());
  await s.room.settled();
  assert.equal(s.f.store.cycle('narrator').proactiveDue, 32000);
  assert.equal(s.f.store.cycle('guest').due, 5000);
  await s.advance(31999);
  assert.equal(s.apis.narrator.agent.calls.length, 0);
  await s.advance(1);
  assert.equal(s.apis.narrator.agent.calls.length, 1);
  assert.match(s.apis.narrator.agent.calls[0].payload, /Hello/);
  assert.ok(s.apis.narrator.agent.calls[0].payload.endsWith('0 | 0'));
  assert.equal(s.apis.narrator.discord.posts.length, 1);
  assert.equal(s.f.store.counts('narrator').pending, 0);
  assert.equal(s.f.store.counts('host').pending, 1);
  assert.equal(s.f.store.cycle('host').due, 35000);
  assert.equal(s.f.store.cycle('narrator').proactiveDue, 64000);
  assert.deepEqual(s.f.store.queue(), ['host', 'guest']);
});
test('narrator next catches up in batches with zero extra turns, then waits for its proactive timer', async (t) => {
  const c = narratorConfig();
  c.delivery.max_chars = 256;
  const s = scenario(t, c);
  s.apis.narrator.agent.onSend = async () => ({ text: 'next.' });
  s.room.ingest(message('100', 'x'.repeat(600)));
  await s.room.settled();
  await s.advance(32000);
  assert.ok(s.apis.narrator.agent.calls.length > 1);
  assert.ok(
    s.apis.narrator.agent.calls.every((b) => b.payload.endsWith(' | 0')),
  );
  assert.equal(s.f.store.counts('narrator').pending, 0);
  assert.equal(s.f.store.cycle('narrator').due, null);
  const calls = s.apis.narrator.agent.calls.length;
  await s.advance(15000);
  assert.equal(s.apis.narrator.agent.calls.length, calls);
  assert.deepEqual(s.f.store.queue(), ['host', 'guest']);
});
test('incoming activity during narrator generation does not create another response cycle', async (t) => {
  const s = scenario(t, narratorConfig());
  let release;
  s.apis.narrator.agent.onSend = () =>
    new Promise((resolve) => (release = resolve));
  s.room.start();
  await s.room.settled();
  s.f.clock.advance(30000);
  await flush();
  const revision = s.f.store.cycle('narrator').revision;
  s.room.ingest(
    message('100', 'arrived during narration', { timestamp: 30000 }),
  );
  assert.equal(s.f.store.cycle('narrator').revision, revision);
  release({ text: 'done.' });
  await s.room.settled();
  assert.equal(s.f.store.cycle('narrator').due, null);
  assert.equal(s.f.store.cycle('narrator').proactiveDue, 62000);
  assert.equal(s.f.store.counts('narrator').pending, 1);
  await s.advance(5000);
  assert.equal(s.apis.narrator.agent.calls.length, 1);
});
test('narrator-only room needs no priority queue and next creates no quiet follow-up', async (t) => {
  const c = narratorConfig();
  delete c.agents.host;
  delete c.agents.guest;
  c.response.queue.initial_order = [];
  const s = scenario(t, c);
  s.apis.narrator.agent.onSend = async () => ({ text: 'next.' });
  s.room.start();
  await s.room.settled();
  await s.advance(30000);
  assert.equal(s.apis.narrator.agent.calls.length, 1);
  assert.ok(s.apis.narrator.agent.calls[0].payload.endsWith('0 | 0'));
  assert.deepEqual(s.f.store.queue(), []);
  await s.advance(29999);
  assert.equal(s.apis.narrator.agent.calls.length, 1);
  await s.advance(1);
  assert.equal(s.apis.narrator.agent.calls.length, 2);
});
