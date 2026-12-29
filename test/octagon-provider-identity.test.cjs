const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { validateConfig } = require('../dist/octagon/config');
const {
  initializeOpenAIIdentities,
} = require('../dist/octagon/openai-identity');
const { ConversationStore } = require('../dist/octagon/store');
const { config } = require('./helpers/octagon.cjs');

function openaiAgents() {
  const c = config(2);
  c.accounts.openai = {
    provider: 'openai',
    api_key_env: 'OPENAI_API_KEY',
    base_url: 'https://openai.example/v1',
  };
  c.agents.host.account = 'openai';
  c.agents.host.agent = {
    type: 'gpt',
    id: 'gpt-5.1',
  };
  c.agents.guest.account = 'openai';
  c.agents.guest.agent = {
    type: 'gpt-api',
    id: 'gpt-6.2-astra',
    effort: 'high',
  };
  c.agents.guest.role = 'engineer';
  c.secrets.github = {
    value_env: 'GH_TOKEN',
    expose_as: 'GH_TOKEN',
    allowed_hosts: ['github.com', 'api.github.com'],
  };
  c.agents.guest.secrets = ['github'];
  return validateConfig(c);
}

function ledger(c, path = ':memory:') {
  const root = structuredClone(c);
  root.agents = {};
  return new ConversationStore(path, root, () => 0, undefined, undefined, {
    scope: 'ledger',
  });
}

test('new GPT and Codex identities are created once and reused durably', async (t) => {
  const c = openaiAgents();
  const dir = mkdtempSync(join(tmpdir(), 'octagon-provider-test-'));
  const path = join(dir, 'octagon.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let store = ledger(c, path);
  const requests = [];
  const fetch = async (input, init) => {
    const url = String(input);
    const body = init.body ? JSON.parse(init.body) : undefined;
    requests.push({ url, init, body });
    if (url.endsWith('/conversations'))
      return Response.json({
        id: 'conv_created',
        object: 'conversation',
        created_at: 1,
        metadata: {},
      });
    if (url.endsWith('/vaults'))
      return Response.json({ id: 'vault_created', status: 'active' });
    if (url.endsWith('/vaults/vault_created/credentials'))
      return Response.json({ id: 'cred_created', status: 'active' });
    if (url.endsWith('/vaults/vault_created/credentials/cred_created'))
      return Response.json({ id: 'cred_created', status: 'active' });
    if (url.endsWith('/agents/sessions'))
      return Response.json({ id: 'sess_created', status: 'idle' });
    if (url.endsWith('/agents/sessions/sess_created'))
      return Response.json({
        id: 'sess_created',
        status: 'idle',
        vault_ids: ['vault_created'],
        environment: {
          type: 'openai_hosted',
          network: {
            access: 'restricted',
            allowed_domains: ['github.com', 'api.github.com'],
          },
        },
      });
    throw new Error(`Unexpected request: ${url}`);
  };
  try {
    await initializeOpenAIIdentities(
      c,
      { host: 'sk-test', guest: 'sk-test' },
      store,
      { fetch, secretValues: { guest: { github: 'gh-test-secret' } } },
    );
    assert.equal(store.providerState('host').remote_id, 'conv_created');
    assert.equal(store.providerState('guest').remote_id, 'sess_created');
    assert.equal(requests.length, 4);
    const codex = requests.find((request) =>
      request.url.endsWith('/agents/sessions'),
    );
    assert.deepEqual(codex.body.environment, {
      type: 'openai_hosted',
      network: {
        access: 'restricted',
        allowed_domains: ['github.com', 'api.github.com'],
      },
    });
    assert.equal(codex.body.agent.model, 'gpt-6.2-astra');
    assert.deepEqual(codex.body.agent.reasoning, { effort: 'high' });
    assert.equal(codex.body.agent.instructions, undefined);
    assert.deepEqual(codex.body.vault_ids, ['vault_created']);
    const credential = requests.find((request) =>
      request.url.endsWith('/vaults/vault_created/credentials'),
    );
    assert.equal(credential.body.auth.secret_value, 'gh-test-secret');
    assert.deepEqual(credential.body.auth.networking, {
      type: 'limited',
      allowed_hosts: ['github.com', 'api.github.com'],
    });
    assert.doesNotMatch(
      JSON.stringify(store.providerState('guest')),
      /gh-test-secret/,
    );

    store.close();
    store = ledger(c, path);
    await initializeOpenAIIdentities(
      c,
      { host: 'sk-test', guest: 'sk-test' },
      store,
      { fetch, secretValues: { guest: { github: 'gh-test-secret' } } },
    );
    assert.equal(requests.length, 7);
    const update = requests.find(
      (request) =>
        request.url.endsWith('/agents/sessions/sess_created') && request.body,
    );
    assert.deepEqual(update.body.agent.reasoning, { effort: 'high' });
    assert.deepEqual(update.body.vault_ids, ['vault_created']);

    const detached = structuredClone(c);
    detached.agents.guest.secrets = [];
    await assert.rejects(
      initializeOpenAIIdentities(
        detached,
        { host: 'sk-test', guest: 'sk-test' },
        store,
        { fetch },
      ),
      /Cannot detach hosted environment credentials.*explicitly migrate/,
    );
    assert.equal(store.providerState('guest').vault.attached, true);

    const changed = structuredClone(c);
    changed.agents.host.agent.conversation_id = 'conv_different';
    await assert.rejects(
      initializeOpenAIIdentities(
        changed,
        { host: 'sk-test', guest: 'sk-test' },
        store,
        { fetch, secretValues: { guest: { github: 'gh-test-secret' } } },
      ),
      /differs from durable state/,
    );

    const changedModels = structuredClone(c);
    changedModels.agents.host.agent.id = 'gpt-6.2-sol';
    changedModels.agents.guest.agent.id = 'gpt-6.2-sol';
    await initializeOpenAIIdentities(
      changedModels,
      { host: 'sk-test', guest: 'sk-test' },
      store,
      { fetch, secretValues: { guest: { github: 'gh-test-secret' } } },
    );
    assert.equal(store.providerState('host').remote_id, 'conv_created');
    assert.equal(store.providerState('host').target, 'gpt-6.2-sol');
    assert.equal(store.providerState('guest').remote_id, 'sess_created');
    assert.equal(store.providerState('guest').target, 'gpt-6.2-sol');
    const updates = requests.filter(
      (request) =>
        request.url.endsWith('/agents/sessions/sess_created') && request.body,
    );
    assert.equal(updates.at(-1).body.agent.model, 'gpt-6.2-sol');
  } finally {
    store.close();
  }
});

test('rejected hosted model change preserves the stored model and session', async () => {
  const c = openaiAgents();
  delete c.agents.host;
  c.agents.guest.secrets = [];
  c.agents.guest.agent.session_id = 'sess_seeded';
  const store = ledger(c);
  try {
    store.auditProviderState(
      'guest',
      'gpt-api',
      'gpt-6.2-astra',
      'sess_seeded',
    );
    store.saveProviderConfiguration(
      'guest',
      JSON.stringify({ instructions: null, effort: 'high' }),
    );
    c.agents.guest.agent.id = 'gpt-6.2-sol';
    await assert.rejects(
      initializeOpenAIIdentities(c, { guest: 'sk-test' }, store, {
        fetch: async (_input, init) => {
          const update = JSON.parse(init.body);
          assert.equal(update.agent.model, 'gpt-6.2-sol');
          return Response.json(
            { error: { message: 'unsupported model' } },
            { status: 400 },
          );
        },
      }),
      /Cannot configure Codex session for agent guest/,
    );
    assert.equal(store.providerState('guest').remote_id, 'sess_seeded');
    assert.equal(store.providerState('guest').target, 'gpt-6.2-astra');
  } finally {
    store.close();
  }
});

test('existing unrestricted Codex sessions reject secrets before vault work', async () => {
  const c = openaiAgents();
  c.agents.host.agent.conversation_id = 'conv_seeded';
  c.agents.guest.agent.session_id = 'sess_unrestricted';
  const store = ledger(c);
  const requests = [];
  const fetch = async (input, init) => {
    requests.push({ url: String(input), body: init.body });
    return Response.json({
      id: 'sess_unrestricted',
      status: 'idle',
      environment: {
        type: 'openai_hosted',
        network: { access: 'enabled', allowed_domains: [] },
      },
    });
  };
  try {
    await assert.rejects(
      initializeOpenAIIdentities(
        c,
        { host: 'sk-test', guest: 'sk-test' },
        store,
        { fetch, secretValues: { guest: { github: 'gh-test-secret' } } },
      ),
      /must use restricted networking.*Create a new session/,
    );
    assert.equal(requests.length, 1);
    assert.match(requests[0].url, /sessions\/sess_unrestricted$/);
    assert.equal(requests[0].body, undefined);
    assert.equal(store.providerState('guest').vault.id, null);
  } finally {
    store.close();
  }
});

test('a configured hosted identity keeps instructions empty across startup', async () => {
  const c = openaiAgents();
  const store = ledger(c);
  store.auditProviderState('host', 'gpt', 'gpt-5.1');
  c.agents.host.agent.conversation_id = 'conv_seeded';
  c.agents.guest.agent.session_id = 'sess_seeded';
  delete c.agents.guest.agent.effort;
  c.agents.guest.secrets = [];
  const requests = [];
  try {
    await initializeOpenAIIdentities(
      c,
      { host: 'sk-test', guest: 'sk-test' },
      store,
      {
        fetch: async (input, init) => {
          requests.push({
            url: String(input),
            body: init.body ? JSON.parse(init.body) : undefined,
          });
          return Response.json({ id: 'sess_seeded', status: 'idle' });
        },
      },
    );
    assert.equal(store.providerState('host').remote_id, 'conv_seeded');
    assert.equal(store.providerState('guest').remote_id, 'sess_seeded');
    assert.equal(requests.length, 2);
    assert.match(requests[0].url, /sessions\/sess_seeded$/);
    assert.equal(requests[0].body, undefined);
    assert.match(requests[1].url, /sessions\/sess_seeded$/);
    assert.equal(requests[1].body.agent.instructions, undefined);
    await initializeOpenAIIdentities(
      c,
      { host: 'sk-test', guest: 'sk-test' },
      store,
      {
        fetch: async () => {
          throw new Error('Unchanged configuration should not call the API');
        },
      },
    );
  } finally {
    store.close();
  }
});

test('existing hosted sessions with custom instructions require replacement', async () => {
  const c = openaiAgents();
  c.agents.host.agent.conversation_id = 'conv_seeded';
  c.agents.guest.agent.session_id = 'sess_old';
  c.agents.guest.secrets = [];
  const store = ledger(c);
  try {
    await assert.rejects(
      initializeOpenAIIdentities(c, { guest: 'sk-test' }, store, {
        fetch: async () =>
          Response.json({
            id: 'sess_old',
            agent: { instructions: 'Permitted agent aliases: apple, banana.' },
          }),
      }),
      /old custom instructions; create a new session and database/,
    );
  } finally {
    store.close();
  }
});

test('OpenAI initialization errors identify the operation without leaking response bodies', async () => {
  const c = openaiAgents();
  const store = ledger(c);
  const fetch = async () =>
    Response.json(
      {
        error: {
          message: 'sensitive provider detail must stay private',
          type: 'permission_error',
          code: 'permission_denied',
        },
      },
      {
        status: 403,
        headers: { 'x-request-id': 'req_safe_test' },
      },
    );
  try {
    await assert.rejects(
      initializeOpenAIIdentities(
        c,
        { host: 'sk-test', guest: 'sk-test' },
        store,
        { fetch, secretValues: { guest: { github: 'gh-test-secret' } } },
      ),
      (error) => {
        assert.match(
          error.message,
          /Cannot create GPT conversation for agent host/,
        );
        assert.match(error.message, /HTTP 403/);
        assert.match(error.message, /code permission_denied/);
        assert.match(error.message, /request req_safe_test/);
        assert.doesNotMatch(error.message, /sensitive provider detail/);
        return true;
      },
    );
  } finally {
    store.close();
  }
});
