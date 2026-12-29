const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: flush } = require('node:timers/promises');
const { readFileSync } = require('node:fs');
const { parse } = require('yaml');
const { parsePlatformConfig } = require('../dist/platform/config');
const { CoordinationCore } = require('../dist/platform/core');
const { ChatCommands } = require('../dist/platform/commands');
const { Scheduler } = require('../dist/platform/scheduler');

const grant = [{ scope: 'team', to: ['engineer'] }];

function sample() {
  const raw = parse(readFileSync('platform.example.yaml', 'utf8'));
  raw.roles.coordinator.command = grant;
  raw.roles.coordinator.admin = grant;
  raw.roles.coordinator.steer = grant;
  raw.channels.workshop.command_prefix = '!octagon';
  raw.participants.blair.runtime = {
    type: 'codex',
    workspace: '.',
    model: 'test',
  };
  return raw;
}

function setup(t, runtime, source = sample()) {
  const config = parsePlatformConfig(source, 'test.yaml');
  config.database_path = ':memory:';
  const core = new CoordinationCore(config);
  const events = [];
  const scheduler = new Scheduler(core, { blair: runtime }, (e) =>
    events.push(e),
  );
  const processor = new ChatCommands(config, core, scheduler);
  const run = (cmd) => {
    const result = processor.privateCommand(
      'alex',
      'workshop',
      '!octagon ' + cmd,
    );
    scheduler.tick();
    return result;
  };
  t.after(async () => {
    await scheduler.close();
    core.close();
  });
  return { run, core, scheduler, config, processor, events };
}

test('prefix and administrative grants are validated and opt in independently', () => {
  const raw = sample();
  raw.channels.workshop.command_prefix = '!';
  assert.equal(
    parsePlatformConfig(raw, 'test.yaml').channels.workshop.command_prefix,
    '!',
  );
  for (const invalid of ['@everyone', '', '!!', '! ', '!2']) {
    raw.channels.workshop.command_prefix = invalid;
    assert.throws(
      () => parsePlatformConfig(raw, 'test.yaml'),
      /command_prefix/,
    );
  }
  raw.channels.workshop.command_prefix = '!relay';
  raw.roles.coordinator.admin = [{ scope: 'team', to: ['missing'] }];
  assert.throws(
    () => parsePlatformConfig(raw, 'test.yaml'),
    /coordinator.admin/,
  );
  delete raw.roles.coordinator.admin;
  const config = parsePlatformConfig(raw, 'test.yaml');
  assert.deepEqual(config.roles.coordinator.admin, []);
  assert.equal(config.channels.workshop.command_prefix, '!relay');
});

test('active delivery never starts idle workers, tell stays passive and stop does not poison the next wake', async (t) => {
  const starts = [];
  const steers = [];
  const { run, core, scheduler, events } = setup(t, {
    interruptible: true,
    start(prompt, signal) {
      const turn = Promise.withResolvers();
      starts.push(turn);
      signal.addEventListener('abort', () => turn.reject(signal.reason), {
        once: true,
      });
      return turn.promise;
    },
    async steer(prompt) {
      steers.push(prompt);
    },
  });
  assert.match(run('send-active hello').reply, /No eligible/);
  assert.match(run('steer blair hello').reply, /No active/);
  assert.equal(run('send blair first').id, 1);
  await flush();
  assert.match(run('status blair').reply, /running/);
  assert.match(run('reset blair').reply, /busy/);
  run('tell blair,casey read later');
  await flush();
  assert.equal(steers.length, 0);
  run('send-active now');
  await flush();
  run('steer blair change plan');
  await flush();
  assert.equal(steers.length, 2);
  const mail = core.call('blair', 'check_messages', {}).messages;
  assert.deepEqual(
    mail.map((m) => m.text),
    ['first', 'read later', 'now', 'change plan'],
  );
  assert.deepEqual(mail[2].mentions, ['@blair']);
  assert.match(run('stop blair').reply, /Stop requested/);
  await flush();
  assert.ok(events.includes('dispatch_stopped'));
  assert.deepEqual(scheduler.review(), []);
  assert.equal(starts.length, 1);
  assert.equal(core.call('blair', 'check_messages', {}).messages.length, 4);
  assert.match(run('status blair').reply, /idle/);
  run('send blair restart');
  await flush();
  assert.equal(starts.length, 2);
  starts[1].resolve();
  await flush();
  core.db.exec(
    "CREATE TABLE platform_threads(actor TEXT); INSERT INTO platform_threads VALUES ('blair'),('casey')",
  );
  assert.match(run('reset blair').reply, /fresh thread/);
  assert.deepEqual(
    core.db
      .prepare('SELECT actor FROM platform_threads')
      .all()
      .map((r) => r.actor),
    ['casey'],
  );
});

test('a steer-only command cannot grant a Cloud wake', async (t) => {
  const { run, events } = setup(t, {
    steerRequiresWake: true,
    async start() {},
    async steer() {},
  });
  assert.doesNotMatch(run('info blair').reply, /steer/);
  assert.match(run('steer blair hello').reply, /wake-enabled/);
  await flush();
  assert.deepEqual(events, []);
});

test('queued providers report acceptance and unread work honestly, without claiming a live turn', async (t) => {
  const raw = sample();
  raw.participants.blair.runtime = {
    type: 'claude_cloud',
    session_id: 'session_0123456789',
    token_sha256: 'b'.repeat(64),
  };
  const { core, run, events, config } = setup(
    t,
    { queued: true, async start() {} },
    raw,
  );
  run('send-all check in');
  await flush();
  assert.ok(events.includes('dispatch_queued'));
  assert.ok(!events.includes('dispatch_completed'));
  assert.match(run('status blair').reply, /queued, awaiting acknowledgment/);
  assert.match(run('health').reply, /last dispatch queued/);
  assert.match(run('queue').reply, /1 notified/);
  assert.match(run('send-active hello').reply, /No eligible/);
  assert.doesNotMatch(run('help').reply, /\n(stop|reset|steer|send-active) /);
  assert.match(run('stop blair').reply, /does not support/);
  assert.match(run('reset blair').reply, /does not support/);
  assert.match(run('steer blair hello').reply, /does not support/);
  core.call('blair', 'acknowledge_messages', { ids: [1] });
  assert.match(
    run('status blair').reply,
    /turn state unknown · 0 unacknowledged/,
  );
  config.roles.coordinator.admin = [];
  assert.doesNotMatch(run('help').reply, /\n(pause|resume) /);
  assert.match(run('pause blair').reply, /denied/);
  assert.match(run('wake blair').reply, /No pending/);
});

test('manual wake respects revoked grants and cancellation before delivery, including passive mail', async (t) => {
  const calls = [];
  const { run, processor, core, scheduler, config } = setup(t, {
    async start() {
      calls.push(1);
    },
  });
  const { id } = run('tell blair Later');
  const request = () =>
    processor.privateCommand('alex', 'workshop', '!octagon wake blair');
  request();
  assert.ok(core.pending('blair')[0].wake);
  config.roles.coordinator.wake = [];
  assert.deepEqual(core.pending('blair'), []);
  scheduler.tick();
  assert.equal(calls.length, 0);
  config.roles.coordinator.wake = grant;
  request();
  core.call('blair', 'acknowledge_messages', { ids: [id] });
  scheduler.tick();
  await flush();
  assert.equal(calls.length, 0);
});

test('manual controls require a separate grant and never overrule dispatch review', async (t) => {
  const { run, scheduler } = setup(t, {
    async start() {
      throw Error('private provider error');
    },
  });
  run('send blair task');
  await flush();
  assert.equal(scheduler.review().length, 1);
  assert.match(run('status blair').reply, /needs review/);
  assert.match(run('wake blair').reply, /awaiting review/);
  assert.match(run('reset blair').reply, /awaiting review/);
  assert.doesNotMatch(run('health').reply, /private provider error/);
  assert.match(run('pause casey').reply, /denied/);
  run('pause blair');
  run('resume blair');
  await flush();
  assert.equal(scheduler.review().length, 1);
});
