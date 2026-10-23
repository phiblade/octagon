const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const {
  parseConfig,
  validateConfig,
  resolveCredentials,
} = require('../dist/octagon/config');
const { responseDelay, proactivePeriod } = require('../dist/octagon/timing');
const yaml = readFileSync('octagon.example.yaml', 'utf8');
test('YAML roster validates without reading secrets; credentials resolve separately', () => {
  const config = parseConfig(yaml);
  assert.equal(config.kins.syzygy.role, 'host');
  assert.deepEqual(config.response.queue.initial_order, ['syzygy']);
  assert.throws(() => resolveCredentials(config, {}), /Missing credential/);
  assert.equal(
    resolveCredentials(config, {
      KINDROID_API_KEY: 'fake',
      SYZYGY_DISCORD_BOT_TOKEN: 'fake-bot',
    }).syzygy.discordBotToken,
    'fake-bot',
  );
});
test('roles accept only exact scalar strings, never arrays or other YAML values', () => {
  for (const role of ['host', 'narrator', 'participant']) {
    const parsed = parseConfig(yaml.replace('role: host', 'role: ' + role));
    assert.equal(parsed.kins.syzygy.role, role);
  }
  for (const value of [
    '[host]',
    '[narrator]',
    '[participant]',
    'null',
    'false',
    '17',
    '{ name: host }',
    'HOST',
    '" host "',
  ]) {
    assert.throws(
      () => parseConfig(yaml.replace('role: host', 'role: ' + value)),
      /Unknown Kin role/,
      value,
    );
  }
});
test('reject duplicate YAML keys, unknown settings, invalid ranges and unsafe identities', () => {
  assert.throws(
    () => parseConfig(yaml + '\nversion: 1'),
    /Invalid Octagon YAML/,
  );
  assert.throws(
    () => parseConfig(yaml + '\nsecret_token: do-not-print'),
    /unknown setting/,
  );
  assert.throws(
    () => parseConfig('secret: [do-not-print'),
    (e) => !e.message.includes('do-not-print'),
  );
  for (const mutate of [
    (c) => (c.room.discord_channel_id = 123),
    (c) => (c.kins.syzygy.account = 'missing'),
    (c) => (c.kins.syzygy.role = 'orchestrator'),
    (c) => (c.kins.syzygy.proactive.period_seconds = [10, 1]),
    (c) => (c.kins.syzygy.proactive.period_seconds = [0, 0]),
    (c) => (c.kins.syzygy.proactive.enabled = 'yes'),
    (c) => (c.response.curves.initial.shape = 0),
    (c) => (c.response.curves.initial.fuzz_seconds = -1),
    (c) => (c.response.queue.initial_order = []),
    (c) => (c.kins.other = structuredClone(c.kins.syzygy)),
  ]) {
    const c = parseConfig(yaml);
    mutate(c);
    assert.throws(() => validateConfig(c));
  }
});
test('independent fuzzy curves: endpoints, large rooms, singleton, clamp and deterministic samples', () => {
  const c = {
    base_seconds: 10,
    max_discount_seconds: 5,
    shape: 1,
    fuzz_seconds: 0,
  };
  assert.equal(responseDelay(c, 1, 4, Math.random), 5000);
  assert.equal(responseDelay(c, 2, 4, Math.random), 7500);
  assert.equal(responseDelay(c, 4, 4, Math.random), 10000);
  assert.equal(responseDelay(c, 1, 1, Math.random), 10000);
  let last = -1;
  for (let rank = 1; rank <= 100; rank++) {
    const value = responseDelay(c, rank, 100, Math.random);
    assert.ok(value >= last && value <= 10000);
    last = value;
  }
  assert.equal(
    responseDelay({ ...c, fuzz_seconds: 1 }, 1, 4, () => 0),
    4000,
  );
  assert.equal(
    responseDelay({ ...c, base_seconds: 0 }, 1, 4, () => 0),
    0,
  );
  assert.throws(() => responseDelay({ ...c, fuzz_seconds: 1 }, 1, 4, () => 1));
  assert.equal(
    proactivePeriod([30, 30], () => {
      throw Error('no random draw');
    }),
    30000,
  );
  assert.equal(
    proactivePeriod([15, 30], () => 0.5),
    22500,
  );
});

test('narrators are excluded from queue seeds, including older all-Kin seeds', () => {
  const { narratorConfig } = require('./helpers/octagon.cjs');
  const c = narratorConfig();
  assert.deepEqual(validateConfig(c).response.queue.initial_order, [
    'host',
    'guest',
  ]);
  c.response.queue.initial_order = ['narrator', 'guest', 'host'];
  assert.deepEqual(validateConfig(c).response.queue.initial_order, [
    'guest',
    'host',
  ]);
  c.response.queue.initial_order = ['narrator', 'host'];
  assert.throws(() => validateConfig(c), /participating Kin/);
  delete c.kins.host;
  delete c.kins.guest;
  c.response.queue.initial_order = [];
  assert.deepEqual(validateConfig(c).response.queue.initial_order, []);
});
