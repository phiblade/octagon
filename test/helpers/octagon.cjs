const { readFileSync, mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { parseConfig } = require('../../dist/octagon/config');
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
      agent: { id: name },
      discord_bot_id: String(900 + index),
      discord_bot_token_env: `${name.toUpperCase()}_DISCORD_BOT_TOKEN`,
      dm_users: ['200'],
    };
  c.delivery.retry_base_ms = 10;
  c.delivery.retry_max_ms = 100;
  return c;
}

function fixture(t, c = config(), fault) {
  const dir = mkdtempSync(join(tmpdir(), 'octagon-test-'));
  const path = join(dir, 'conversation.sqlite');
  const clock = new FakeClock();
  let store = new ConversationStore(
    path,
    c,
    () => clock.now(),
    fault,
    { kind: 'dm', userId: '200' },
    { channelId: '800', scope: 'dm:test' },
  );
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
        { kind: 'dm', userId: '200' },
        { channelId: '800', scope: 'dm:test' },
      );
      return store;
    },
  };
}

const message = (id = '100', content = 'Hello', extra = {}) => ({
  id,
  channelId: '800',
  authorId: '200',
  speaker: 'Human',
  content,
  timestamp: 0,
  isDM: true,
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
      agent.onSend = async () => ({ text: 'action: ignore\n' });
      return [id, { agent, discord }];
    }),
  );
}

module.exports = { config, fixture, message, ready, transports };
