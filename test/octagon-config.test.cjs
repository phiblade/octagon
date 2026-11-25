const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const {
  parseConfig,
  validateConfig,
  resolveCredentials,
} = require('../dist/octagon/config');

const yaml = readFileSync('octagon.example.yaml', 'utf8');

test('version 7 config describes role-based DM agents and resolves secrets separately', () => {
  const config = parseConfig(yaml);
  assert.equal(config.version, 7);
  assert.deepEqual(config.agents.agent.dm_whitelist, ['800']);
  assert.deepEqual(config.agents.agent.allowed, []);
  assert.equal(config.accounts.kindroid.provider, 'kindroid');
  assert.equal(config.agents.agent.agent.id, 'your_kindroid_agent_id');
  assert.equal('channels' in config.agents.agent, false);
  assert.equal(config.agents.agent.role, 'generalist');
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

test('configured recipient aliases reference other registered agents', () => {
  const config = parseConfig(yaml);
  const other = structuredClone(config.agents.agent);
  other.agent.id = 'other_kindroid_agent';
  other.discord_bot_id = '901';
  other.discord_bot_token_env = 'OTHER_DISCORD_BOT_TOKEN';
  config.agents.other = other;
  config.agents.agent.allowed = ['@other'];

  assert.deepEqual(
    validateConfig(config).agents.agent.allowed,
    ['@other'],
  );

  const unknown = structuredClone(config);
  unknown.agents.agent.allowed = ['@missing'];
  assert.throws(() => validateConfig(unknown), /references an unknown agent/);

  const self = structuredClone(config);
  self.agents.agent.allowed = ['@agent'];
  assert.throws(() => validateConfig(self), /cannot include itself/);
});

test('rooms and unified allowed targets validate aliases and IDs', () => {
  const config = parseConfig(yaml);
  config.rooms.engineering = {
    protocol: 'discord',
    server_id: '700',
    room_id: '701',
    agent_whitelist: ['agent'],
  };
  config.agents.agent.allowed = [
    '@800',
    '#engineering',
    '#701',
  ];
  const validated = validateConfig(config);
  assert.deepEqual(validated.agents.agent.allowed, [
    '@800',
    '#engineering',
    '#701',
  ]);
  assert.equal(validated.rooms.engineering.room_id, '701');

  const unknown = structuredClone(config);
  unknown.agents.agent.allowed = ['#missing'];
  assert.throws(() => validateConfig(unknown), /unknown room/);

  const bare = structuredClone(config);
  bare.agents.agent.allowed = ['800'];
  assert.throws(() => validateConfig(bare), /must be @agent/);
});

test('OpenAI targets support roles, API roots, and durable conversations', () => {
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
    conversation_id: 'conv_worker',
  };
  assert.equal(
    validateConfig(config).agents.agent.agent.conversation_id,
    'conv_worker',
  );
  assert.equal(validateConfig(config).agents.agent.agent.effort, 'high');
  config.agents.agent.agent = {
    type: 'gpt-api',
    id: 'gpt-6.2-astra',
    session_id: 'sess_worker',
  };
  assert.equal(validateConfig(config).agents.agent.agent.type, 'gpt-api');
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
  config.agents.agent.agent = { type: 'gpt-api', id: 'gpt-6.2-astra' };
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
  assert.throws(
    () => validateConfig(gpt),
    /requires a gpt-api or gpt-plan-local/,
  );
  const duplicate = structuredClone(config);
  duplicate.secrets.other = {
    value_env: 'OTHER_TOKEN',
    expose_as: 'GH_TOKEN',
    allowed_hosts: ['github.com'],
  };
  duplicate.agents.agent.secrets.push('other');
  assert.throws(() => validateConfig(duplicate), /duplicate environment/);
});

test('ChatGPT plan local and cloud targets use Codex login instead of an API key', () => {
  const config = parseConfig(yaml);
  config.accounts.plan = {
    provider: 'openai-plan',
    codex_command: '/opt/codex/bin/codex',
  };
  config.agents.agent.account = 'plan';
  config.agents.agent.agent = {
    type: 'gpt-plan-local',
    id: 'gpt-6.1',
    effort: 'high',
    workspace: './worker',
    sandbox: 'danger-full-access',
    fast: true,
    thread_id: '019abc_worker',
  };
  const validated = validateConfig(config);
  assert.equal(validated.agents.agent.agent.type, 'gpt-plan-local');
  assert.equal(validated.agents.agent.agent.sandbox, 'danger-full-access');
  assert.equal(validated.agents.agent.agent.fast, true);
  assert.equal(validated.accounts.plan.api_key_env, undefined);
  assert.equal(
    resolveCredentials(validated, {
      AGENT_DISCORD_BOT_TOKEN: 'discord-test',
    }).agent.providerApiKey,
    '',
  );

  const apiKey = structuredClone(config);
  apiKey.accounts.plan.api_key_env = 'OPENAI_API_KEY';
  assert.throws(() => validateConfig(apiKey), /do not use api_key_env/);
  const mismatch = structuredClone(config);
  mismatch.agents.agent.agent.type = 'gpt-api';
  assert.throws(() => validateConfig(mismatch), /does not match/);
  const invalidSandbox = structuredClone(config);
  invalidSandbox.agents.agent.agent.sandbox = 'unrestricted';
  assert.throws(() => validateConfig(invalidSandbox), /sandbox mode/);
  const invalidFast = structuredClone(config);
  invalidFast.agents.agent.agent.fast = 'yes';
  assert.throws(() => validateConfig(invalidFast), /must be a boolean/);

  const cloud = structuredClone(config);
  cloud.agents.agent.agent = {
    type: 'gpt-plan-cloud',
    environment: 'ccarenv_worker',
    branch: 'main',
    effort: 'high',
    attempts: 2,
    poll_seconds: 10,
  };
  const cloudTarget = validateConfig(cloud).agents.agent.agent;
  assert.equal(cloudTarget.type, 'gpt-plan-cloud');
  assert.equal(cloudTarget.id, 'ccarenv_worker');
  assert.equal(cloudTarget.branch, 'main');
  assert.equal(cloudTarget.attempts, 2);
  assert.equal(cloudTarget.poll_seconds, 10);
  assert.deepEqual(
    validateConfig(validateConfig(cloud)).agents.agent.agent,
    cloudTarget,
  );
  const cloudWithSandbox = structuredClone(cloud);
  cloudWithSandbox.agents.agent.agent.sandbox = 'danger-full-access';
  assert.throws(() => validateConfig(cloudWithSandbox), /gpt-plan-local/);
  const cloudWithFast = structuredClone(cloud);
  cloudWithFast.agents.agent.agent.fast = true;
  assert.throws(() => validateConfig(cloudWithFast), /gpt-plan-local/);
  const cloudWithId = structuredClone(cloud);
  cloudWithId.agents.agent.agent.id = 'gpt-6-sol';
  assert.throws(() => validateConfig(cloudWithId), /id is not supported/);
  const cloudSecret = structuredClone(cloud);
  cloudSecret.secrets.github = {
    value_env: 'GH_TOKEN',
    expose_as: 'GH_TOKEN',
    allowed_hosts: ['github.com'],
  };
  cloudSecret.agents.agent.secrets = ['github'];
  assert.throws(() => validateConfig(cloudSecret), /gpt-plan-local/);
});

test('retired room and scheduling settings fail instead of silently lingering', () => {
  for (const setting of ['room: {}', 'response: {}', 'proactive: {}'])
    assert.throws(() => parseConfig(`${yaml}\n${setting}\n`), /not supported/);
  assert.throws(
    () => parseConfig(yaml.replace('version: 7', 'version: 3')),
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
  mismatch.agents.agent.agent.type = 'gpt-api';
  assert.throws(() => validateConfig(mismatch), /does not match/);
  const effort = parseConfig(yaml);
  effort.agents.agent.agent.effort = 'enormous';
  assert.throws(() => validateConfig(effort), /effort is unknown/);
  const role = parseConfig(yaml);
  role.agents.agent.role = 'wizard';
  assert.throws(() => validateConfig(role), /role is unknown/);
  const oldInstructions = parseConfig(yaml);
  oldInstructions.agents.agent.agent.instructions = 'Legacy override';
  assert.throws(() => validateConfig(oldInstructions), /not supported/);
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
