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
  assert.equal(config.agents.syzygy.role, 'host');
  assert.equal('room' in config, false);
  assert.deepEqual(config.agents.syzygy.channels, ['800']);
  assert.equal(config.accounts.primary.provider, 'kindroid');
  assert.equal(config.agents.syzygy.agent.id, 'your_syzygy_kin_id');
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

test('legacy Kindroid targets normalize into provider-neutral agent targets', () => {
  const legacy = yaml
    .replace('\nagents:\n', '\nkins:\n')
    .replace('    provider: kindroid\n', '')
    .replace(
      '    agent:\n      id: your_syzygy_kin_id',
      '    kindroid_id: your_syzygy_kin_id',
    )
    .replace('provider_timeout_ms', 'kindroid_timeout_ms');
  const parsed = parseConfig(legacy);
  assert.equal(parsed.accounts.primary.provider, 'kindroid');
  assert.deepEqual(parsed.agents.syzygy.agent, {
    id: 'your_syzygy_kin_id',
  });
  assert.equal(parsed.runtime.provider_timeout_ms, 180000);
});

test('OpenAI accounts accept repeatable models, instructions and distinct conversations', () => {
  const c = parseConfig(yaml);
  c.accounts.openai = {
    provider: 'openai',
    api_key_env: 'OPENAI_API_KEY',
    base_url: 'https://api.openai.example/v1',
  };
  const template = structuredClone(c.agents.syzygy);
  template.account = 'openai';
  template.agent = {
    id: 'gpt-5.1',
    instructions: 'You are Mara.',
    conversation_id: 'conv_mara',
  };
  template.discord_bot_id = '901';
  template.discord_bot_token_env = 'MARA_TOKEN';
  template.role = 'participant';
  c.agents.mara = template;
  c.response.queue.initial_order.push('mara');
  assert.equal(validateConfig(c).agents.mara.agent.id, 'gpt-5.1');

  const second = structuredClone(template);
  second.agent.instructions = 'You are Rowan.';
  second.agent.conversation_id = 'conv_rowan';
  second.discord_bot_id = '902';
  second.discord_bot_token_env = 'ROWAN_TOKEN';
  c.agents.rowan = second;
  c.response.queue.initial_order.push('rowan');
  assert.equal(validateConfig(c).agents.rowan.agent.id, 'gpt-5.1');

  second.agent.conversation_id = 'conv_mara';
  assert.throws(() => validateConfig(c), /Duplicate OpenAI conversation/);
});
test('roles accept only exact scalar strings, never arrays or other YAML values', () => {
  for (const role of ['host', 'narrator', 'participant']) {
    const parsed = parseConfig(yaml.replace('role: host', 'role: ' + role));
    assert.equal(parsed.agents.syzygy.role, role);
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
      /Unknown agent role/,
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
    (c) => (c.agents.syzygy.channels = [123]),
    (c) => (c.agents.syzygy.account = 'missing'),
    (c) => (c.agents.syzygy.role = 'orchestrator'),
    (c) => (c.agents.syzygy.proactive.period_seconds = [10, 1]),
    (c) => (c.agents.syzygy.proactive.period_seconds = [0, 0]),
    (c) => (c.agents.syzygy.proactive.enabled = 'yes'),
    (c) => (c.response.curves.initial.shape = 0),
    (c) => (c.response.curves.initial.fuzz_seconds = -1),
    (c) => (c.response.queue.initial_order = []),
    (c) => (c.agents.other = structuredClone(c.agents.syzygy)),
  ]) {
    const c = parseConfig(yaml);
    mutate(c);
    assert.throws(() => validateConfig(c));
  }
});

test('agents is canonical and cannot be combined with legacy kins', () => {
  const parsed = parseConfig(yaml);
  assert.ok(parsed.agents.syzygy);
  assert.equal(parsed.kins, undefined);
  assert.throws(
    () => parseConfig(yaml + '\nkins:\n  legacy:\n    role: host\n'),
    /not both agents and legacy kins/,
  );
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
  assert.throws(() => validateConfig(c), /participating agent/);
  delete c.agents.host;
  delete c.agents.guest;
  c.response.queue.initial_order = [];
  assert.deepEqual(validateConfig(c).response.queue.initial_order, []);
});
