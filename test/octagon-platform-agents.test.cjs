const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { formatAudit } = require('../dist/platform/agents-cli');

const now = 1798110000;

function thread(overrides = {}) {
  return {
    id: randomUUID(),
    name: 'blair',
    origin: 'codex_cli_rs',
    archived: false,
    status: { type: 'idle' },
    model: 'model',
    effort: 'xhigh',
    turn: null,
    updatedAt: now - 180,
    ...overrides,
  };
}

const active = { type: 'active', activeFlags: [] };

test('audit keeps CLI threads, verifies running turns, and includes archived activity', () => {
  const idle = thread();
  const hidden = thread({ archived: true, name: 'hidden' });
  const running = thread({
    name: 'casey',
    archived: true,
    status: active,
    turn: { id: randomUUID(), startedAt: now - 1800 },
  });
  const raw = { threads: [idle, hidden, running], usage: null };
  const text = formatAudit(raw, {}, now);
  assert.match(text, /running +\[A\] casey +model xhigh +30m .*codex_cli_rs/);
  assert.match(text, /idle +blair +model xhigh +3m/);
  assert.doesNotMatch(text, /hidden/);
  assert.match(text, /Account allowance unavailable/);
  const report = JSON.parse(
    formatAudit(raw, { active: true, json: true }, now),
  );
  assert.deepEqual(report.summary, {
    current: 1,
    archived: 2,
    running: 1,
    waiting: 0,
    uncertain: 0,
  });
  assert.deepEqual(
    report.threads.map((t) => t.id),
    [running.id],
  );
  assert.equal(report.threads[0].turn.id, running.turn.id);
  assert.equal(report.threads[0].estimatedCredits, null);
  assert.match(formatAudit(raw, { all: true }, now), /hidden/);
});

test('audit never presents waiting or uncertain states as running or idle', () => {
  const threads = [
    active,
    { type: 'active', activeFlags: ['waitingOnApproval'] },
    { type: 'active', activeFlags: ['waitingOnUserInput'] },
    { type: 'systemError' },
    { type: 'notLoaded' },
  ].map((status) => thread({ status, archived: true }));
  const report = JSON.parse(
    formatAudit({ threads, usage: null }, { active: true, json: true }, now),
  );
  assert.equal(report.summary.running, 0);
  assert.equal(report.summary.waiting, 2);
  assert.equal(report.summary.uncertain, 3);
  assert.deepEqual(
    report.threads.map((t) => t.state),
    ['approval', 'input', 'unconfirmed', 'error', 'unknown'],
  );
});

test('audit distinguishes remaining allowance, estimated credits, zero and missing data', () => {
  const threads = [thread(), thread(), thread(), thread()];
  const raw = {
    threads,
    usage: {
      windows: [
        null,
        { used_percent: 62, window_minutes: 10080, resets_at: null },
      ],
      creditsMicros: {
        [threads[0].id]: 1250000,
        [threads[1].id]: 0,
        [threads[3].id]: 50,
      },
    },
  };
  const report = JSON.parse(formatAudit(raw, { json: true }, now));
  assert.deepEqual(report.allowance, [
    { minutes: 10080, remainingPercent: 38, resetsAt: null },
  ]);
  assert.deepEqual(
    report.threads.map((t) => t.estimatedCredits),
    [1.25, 0, null, 0.00005],
  );
  const text = formatAudit(raw, {}, now);
  assert.match(text, /Weekly allowance remaining +38%/);
  assert.match(text, /<0\.001/);
});

test('audit strips terminal control sequences and omits transcript fields', () => {
  const raw = {
    threads: [
      thread({
        name: 'a\n\x1b[32mb\u202ec',
        model: '\rmodel',
        preview: 'SECRET',
        origin: 'cli\x07',
      }),
    ],
    usage: null,
  };
  const text = formatAudit(raw, {}, now);
  assert.doesNotMatch(text, /[\x1b\x07\r\u202e]|a\n/);
  assert.doesNotMatch(formatAudit(raw, { json: true }, now), /SECRET/);
});

test('audit CLI works independently of the service and keeps participant tokens out of the helper', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'octagon-audit-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const helper = join(cwd, 'audit');

  function run(script, ...args) {
    writeFileSync(helper, '#!/usr/bin/env node\n' + script, { mode: 0o700 });
    return spawnSync(
      process.execPath,
      [resolve('dist/platform/agents-cli.js'), ...args],
      {
        cwd,
        encoding: 'utf8',
        timeout: 10000,
        env: {
          PATH: process.env.PATH,
          HOME: cwd,
          OCTAGON_CODEX_AUDIT_COMMAND: helper,
          OCTAGON_BLAIR_TOKEN: 'secret',
        },
      },
    );
  }

  const ok = run(
    'if (process.env.OCTAGON_BLAIR_TOKEN || process.argv.length !== 2) process.exit(1); console.log(JSON.stringify({threads:[], usage:null}))',
    '--json',
  );
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).summary.running, 0);
  const bad = run('console.error("sensitive"); console.log("bad output")');
  assert.equal(bad.status, 1);
  assert.equal(bad.stdout, '');
  assert.match(bad.stderr, /inventory unavailable/);
  assert.doesNotMatch(bad.stderr, /sensitive|bad output/);
});
