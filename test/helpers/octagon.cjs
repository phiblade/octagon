const { readFileSync, mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { parseConfig } = require('../../dist/octagon/config');
const {
  agentParticipant,
  directConversation,
  humanParticipant,
} = require('../../dist/octagon/hub');
const { ConversationStore } = require('../../dist/octagon/store');
const {
  FakeClock,
  FakeAgent,
  FakeDiscord,
} = require('../../dist/native/fakes');

function config(count = 1) {
  const c = parseConfig(readFileSync('octagon.example.yaml', 'utf8'));
  const template = structuredClone(c.agents.agent);
  c.agents = {};
  const names = ['host', 'guest', 'visitor'].slice(0, count);
  for (const [index, name] of names.entries())
    c.agents[name] = {
      ...structuredClone(template),
      agent: { type: 'kindroid', id: name },
      discord_bot_id: String(900 + index),
      discord_bot_token_env: `${name.toUpperCase()}_DISCORD_BOT_TOKEN`,
      dm_whitelist: ['200'],
    };
  c.delivery.retry_base_ms = 10;
  c.delivery.retry_max_ms = 100;
  return c;
}

function fixture(t, c = config(), fault, storeOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'octagon-test-'));
  const path = join(dir, 'conversation.sqlite');
  const clock = new FakeClock();
  const conversation = directConversation(
    { protocol: 'test', account: 'host' },
    agentParticipant('host'),
    humanParticipant('test', '200', 'Human'),
    '200',
  );
  let store = new ConversationStore(
    path,
    c,
    () => clock.now(),
    fault,
    conversation,
    { scope: conversation.id, ...storeOptions },
  );
  const auditProviderStates = () => {
    for (const [id, agent] of Object.entries(c.agents)) {
      if (agent.agent.type === 'kindroid') continue;
      store.auditProviderState(
        id,
        agent.agent.type,
        agent.agent.id,
        agent.agent.type === 'gpt'
          ? agent.agent.conversation_id
          : agent.agent.type === 'gpt-api'
            ? agent.agent.session_id
            : agent.agent.type === 'gpt-plan-local'
              ? agent.agent.thread_id
              : undefined,
      );
    }
  };
  auditProviderStates();
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    c,
    clock,
    path,
    get store() {
      return store;
    },
    reopen() {
      store.close();
      store = new ConversationStore(
        path,
        c,
        () => clock.now(),
        fault,
        conversation,
        { scope: conversation.id, ...storeOptions },
      );
      auditProviderStates();
      return store;
    },
  };
}

const message = (sequence = '100', text = 'Hello', extra = {}) => ({
  id: `test:message:${sequence}`,
  sequence,
  conversation_id: 'test:direct:host:200',
  author: humanParticipant('test', '200', 'Human'),
  text,
  timestamp: 0,
  revision: 0,
  source: { protocol: 'test', id: sequence },
  ...extra,
});

function ready(f, agent = 'host') {
  const due = f.store.nextDue(agent);
  if (due !== null && due > f.clock.now()) f.clock.advance(due - f.clock.now());
  return f.store.prepare(agent);
}

function transports(c, clock) {
  return Object.fromEntries(
    Object.keys(c.agents).map((id) => {
      const agent = new FakeAgent();
      const discord = new FakeDiscord(clock);
      const publication = {
        calls: discord.calls,
        posts: discord.posts,
        async publish(conversationId, outgoing) {
          const result = await discord.post(conversationId, outgoing);
          return { remoteId: result.messageId };
        },
        async reconcile(conversationId, outgoing) {
          const result = await discord.reconcile(conversationId, outgoing);
          return result.status === 'found'
            ? {
                status: 'found',
                result: { remoteId: result.result.messageId },
              }
            : result;
        },
      };
      agent.onSend = async () => ({ text: 'action: ignore\n' });
      return [id, { agent, publication }];
    }),
  );
}

module.exports = { config, fixture, message, ready, transports };
