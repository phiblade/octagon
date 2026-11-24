const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const {
  parseConfig,
  validateConfig,
  resolveCredentials,
} = require('../dist/octagon/config');

const yaml = readFileSync('octagon.example.yaml', 'utf8');

test('version 3 config describes DM-only agents and resolves secrets separately', () => {
  const config = parseConfig(yaml);
  assert.equal(config.version, 3);
  assert.deepEqual(config.agents.agent.dm_users, ['800']);
  assert.equal(config.accounts.kindroid.provider, 'kindroid');
  assert.equal(config.agents.agent.agent.id, 'your_kindroid_agent_id');
  assert.equal('channels' in config.agents.agent, false);
  assert.equal('role' in config.agents.agent, false);
  assert.equal('response' in config, false);
  assert.throws(() => resolveCredentials(config, {}), /Missing credential/);
  assert.equal(
    resolveCredentials(config, {
      KINDROID_API_KEY: 'fake-provider',
      AGENT_DISCORD_BOT_TOKEN: 'fake-discord',
    }).agent.discordBotToken,
    'fake-discord',
  );
});

test('OpenAI targets support instructions, API roots, and durable conversations', () => {
  const config = parseConfig(yaml);
  config.accounts.openai = {
    provider: 'openai',
    api_key_env: 'OPENAI_API_KEY',
    base_url: 'https://openai.example/v1',
  };
  config.agents.agent.account = 'openai';
  config.agents.agent.agent = {
    type: 'gpt',
    id: 'gpt-5.1',
    effort: 'high',
    instructions: 'Act as the repository worker.',
    conversation_id: 'conv_worker',
  };
  assert.equal(
    validateConfig(config).agents.agent.agent.conversation_id,
    'conv_worker',
  );
  assert.equal(validateConfig(config).agents.agent.agent.effort, 'high');
  config.agents.agent.agent = {
    type: 'codex',
    id: 'gpt-6.2-astra',
    session_id: 'sess_worker',
  };
  assert.equal(validateConfig(config).agents.agent.agent.type, 'codex');
});

test('retired room and scheduling settings fail instead of silently lingering', () => {
  for (const setting of ['room: {}', 'response: {}', 'proactive: {}'])
    assert.throws(() => parseConfig(`${yaml}\n${setting}\n`), /not supported/);
  assert.throws(
    () => parseConfig(yaml.replace('version: 3', 'version: 2')),
    /Unsupported Octagon configuration version/,
  );
});

test('config rejects unknown fields, duplicate identities, and unsafe IDs', () => {
  assert.throws(
    () => parseConfig(`${yaml}\nsecret_token: do-not-print\n`),
    (error) =>
      /not supported/.test(error.message) &&
      !error.message.includes('do-not-print'),
  );
  const duplicate = parseConfig(yaml);
  duplicate.agents.other = structuredClone(duplicate.agents.agent);
  assert.throws(() => validateConfig(duplicate), /Duplicate discord_bot_id/);
  const invalid = parseConfig(yaml);
  invalid.agents.agent.dm_users = ['not-a-discord-id'];
  assert.throws(() => validateConfig(invalid), /quoted numeric Discord ID/);
  const mismatch = parseConfig(yaml);
  mismatch.agents.agent.agent.type = 'codex';
  assert.throws(() => validateConfig(mismatch), /does not match/);
  const effort = parseConfig(yaml);
  effort.agents.agent.agent.effort = 'enormous';
  assert.throws(() => validateConfig(effort), /effort is unknown/);
});
