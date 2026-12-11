const { test } = require('node:test');
const assert = require('node:assert/strict');
const { existsSync } = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { requeueTurn } = require('../scripts/requeue-turn.cjs');
const { config, fixture, message, ready } = require('./helpers/octagon.cjs');

function planConfig() {
  const c = config();
  c.agents.host.account = 'plan';
  c.accounts.plan = { provider: 'openai-plan' };
  c.agents.host.agent = {
    type: 'gpt-plan-local',
    id: 'gpt-6-sol',
    workspace: '/workspace/host',
  };
  return c;
}

test('requeue one interrupted local turn with a database backup', async (t) => {
  const f = fixture(t, planConfig());
  f.store.observe(message());
  const batch = ready(f);
  f.store.begin('batches', batch.id);
  f.store.defer(
    'batches',
    batch.id,
    'blocked',
    0,
    'Provider turn interrupted',
    true,
  );
  await assert.rejects(requeueTurn(f.path, 'host'), /database is locked/);
  f.store.close();

  const result = await requeueTurn(f.path, 'host');
  assert.equal(result.batch, batch.id);
  assert.ok(existsSync(result.backupPath));
  const read = (path) => {
    const db = new DatabaseSync(path);
    try {
      return db
        .prepare(
          "SELECT data FROM batches WHERE json_extract(data, '$.id') = ?",
        )
        .get(batch.id)?.data;
    } finally {
      db.close();
    }
  };
  const before = JSON.parse(read(result.backupPath));
  const after = JSON.parse(read(f.path));
  assert.equal(before.state, 'blocked');
  assert.equal(before.error, 'Provider turn interrupted');
  assert.equal(after.state, 'prepared');
  assert.equal(after.error, null);
  assert.equal(after.checks, 0);
  assert.equal(after.attempts, 1);
  await assert.rejects(
    requeueTurn(f.path, 'host'),
    /No blocked interrupted or failed turn/,
  );
});

test('unknown provider outcomes cannot be requeued by the turn script', async (t) => {
  const f = fixture(t, planConfig());
  f.store.observe(message());
  const batch = ready(f);
  f.store.begin('batches', batch.id);
  f.store.defer('batches', batch.id, 'blocked', 0, 'Remote outcome unknown');
  f.store.close();
  await assert.rejects(
    requeueTurn(f.path, 'host'),
    /No blocked interrupted or failed turn/,
  );
});

test('ambiguous terminal turns require an explicit batch ID', async (t) => {
  const f = fixture(t, planConfig());
  f.store.observe(message());
  const batch = ready(f);
  f.store.begin('batches', batch.id);
  f.store.defer('batches', batch.id, 'blocked', 0, 'Provider turn interrupted');
  f.store.close();
  const db = new DatabaseSync(f.path);
  const original = db
    .prepare("SELECT data FROM batches WHERE json_extract(data, '$.id') = ?")
    .get(batch.id);
  const copy = { ...JSON.parse(original.data), id: 'second-batch' };
  db.prepare('INSERT INTO batches(id, data) VALUES (?, ?)').run(
    'other|second-batch',
    JSON.stringify(copy),
  );
  db.close();

  await assert.rejects(requeueTurn(f.path, 'host'), /Multiple terminal turns/);
  const result = await requeueTurn(f.path, 'host', 'second-batch');
  assert.equal(result.batch, 'second-batch');
  const check = new DatabaseSync(f.path);
  try {
    assert.equal(
      JSON.parse(
        check
          .prepare(
            "SELECT data FROM batches WHERE json_extract(data, '$.id') = ?",
          )
          .get(batch.id).data,
      ).state,
      'blocked',
    );
  } finally {
    check.close();
  }
});
