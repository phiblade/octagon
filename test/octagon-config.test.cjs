const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const {
  parseConfig,
  validateConfig,
  resolveCredentials,
} = require('../dist/octagon/config');

const yaml = readFileSync('octagon.example.yaml', 'utf8');

test('version 4 config describes DM-only agents and resolves secrets separately', () => {
  const config = parseConfig(yaml);
  assert.equal(config.version, 4);
  assert.deepEqual(config.agents.agent.dm_whitelist, ['800']);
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

test('hosted Codex secrets resolve locally and validate their proxy boundary', () => {
  const config = parseConfig(yaml);
  config.accounts.openai = {
    provider: 'openai',
    api_key_env: 'OPENAI_API_KEY',
  };
  config.secrets.github = {
    value_env: 'GH_TOKEN',
    expose_as: 'GH_TOKEN',
    allowed_hosts: ['github.com', 'api.github.com'],
  };
  config.agents.agent.account = 'openai';
  config.agents.agent.agent = { type: 'codex', id: 'gpt-6.2-astra' };
  config.agents.agent.secrets = ['github'];
  const validated = validateConfig(config);
  const credentials = resolveCredentials(validated, {
    OPENAI_API_KEY: 'sk-test',
    AGENT_DISCORD_BOT_TOKEN: 'discord-test',
    GH_TOKEN: 'gh-test',
  });
  assert.deepEqual(credentials.agent.secrets, { github: 'gh-test' });
  assert.throws(
    () =>
      resolveCredentials(validated, {
        OPENAI_API_KEY: 'sk-test',
        AGENT_DISCORD_BOT_TOKEN: 'discord-test',
      }),
    /GH_TOKEN/,
  );
  assert.throws(
    () =>
      resolveCredentials(validated, {
        OPENAI_API_KEY: 'sk-test',
        AGENT_DISCORD_BOT_TOKEN: 'discord-test',
        GH_TOKEN: 'bad\nvalue',
      }),
    /unsupported control characters/,
  );

  const invalidHost = structuredClone(config);
  invalidHost.secrets.github.allowed_hosts = ['https://github.com'];
  assert.throws(() => validateConfig(invalidHost), /lowercase hostname/);
  const reserved = structuredClone(config);
  reserved.secrets.github.expose_as = 'CODEX_TOKEN';
  assert.throws(() => validateConfig(reserved), /reserved/);
  const gpt = structuredClone(config);
  gpt.agents.agent.agent.type = 'gpt';
  assert.throws(() => validateConfig(gpt), /requires a hosted Codex agent/);
  const duplicate = structuredClone(config);
  duplicate.secrets.other = {
    value_env: 'OTHER_TOKEN',
    expose_as: 'GH_TOKEN',
    allowed_hosts: ['github.com'],
  };
  duplicate.agents.agent.secrets.push('other');
  assert.throws(() => validateConfig(duplicate), /duplicate environment/);
});

test('retired room and scheduling settings fail instead of silently lingering', () => {
  for (const setting of ['room: {}', 'response: {}', 'proactive: {}'])
    assert.throws(() => parseConfig(`${yaml}\n${setting}\n`), /not supported/);
  assert.throws(
    () => parseConfig(yaml.replace('version: 4', 'version: 3')),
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
  invalid.agents.agent.dm_whitelist = ['not-a-discord-id'];
  assert.throws(() => validateConfig(invalid), /quoted numeric Discord ID/);
  const mismatch = parseConfig(yaml);
  mismatch.agents.agent.agent.type = 'codex';
  assert.throws(() => validateConfig(mismatch), /does not match/);
  const effort = parseConfig(yaml);
  effort.agents.agent.agent.effort = 'enormous';
  assert.throws(() => validateConfig(effort), /effort is unknown/);
  const missingPolicy = parseConfig(yaml);
  delete missingPolicy.agents.agent.dm_whitelist;
  assert.throws(() => validateConfig(missingPolicy), /must define dm_/);
  assert.throws(
    () => parseConfig(yaml.replace('dm_whitelist:', 'dm_users:')),
    /dm_users was replaced by dm_whitelist and dm_blacklist/,
  );
  const both = parseConfig(yaml);
  both.agents.agent.dm_blacklist = ['801'];
  assert.deepEqual(validateConfig(both).agents.agent.dm_blacklist, ['801']);
});
