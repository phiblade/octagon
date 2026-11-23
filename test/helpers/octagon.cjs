const { readFileSync, mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { parseConfig } = require('../../dist/octagon/config');
const { RoomStore } = require('../../dist/octagon/store');
const {
  FakeClock,
  FakeAgent,
  FakeDiscord,
} = require('../../dist/native/fakes');

function config(count = 3) {
  const c = parseConfig(readFileSync('octagon.example.yaml', 'utf8'));
  const template = structuredClone(c.agents.host);
  c.agents = {};
  const names = ['host', 'guest', 'visitor'].slice(0, count);
  for (const [i, id] of names.entries())
    c.agents[id] = {
      ...structuredClone(template),
      agent: { id },
      discord_bot_id: String(900 + i),
      role: i === 0 ? 'host' : 'participant',
      proactive: {
        enabled: false,
        period_seconds: [30, 30],
        event_pushback_seconds: 2,
      },
    };
  c.response.queue.initial_order = names;
  for (const [i, phase] of ['initial', 'settlement', 'reflection'].entries())
    c.response.curves[phase] = {
      base_seconds: 5 + i,
      max_discount_seconds: 2,
      shape: 1,
      fuzz_seconds: 0,
    };
  c.delivery.retry_base_ms = 10;
  c.delivery.retry_max_ms = 100;
  return c;
}

function fixture(t, c = config(), random = () => 0.5, fault) {
  const dir = mkdtempSync(join(tmpdir(), 'octagon-test-')),
    path = join(dir, 'room.sqlite'),
    clock = new FakeClock();
  let store = new RoomStore(path, c, () => clock.now(), random, fault);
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
      store = new RoomStore(path, c, () => clock.now(), random, fault);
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
  ...extra,
});

function ready(f, agent = 'host') {
  const due = f.store.nextDue(agent);
  if (due > f.clock.now()) f.clock.advance(due - f.clock.now());
  return f.store.prepare(agent);
}

function finish(f, agent, reply) {
  const b = ready(f, agent);
  f.store.begin('batches', b.id);
  f.store.confirmNative(b.id, { text: reply });
  return b;
}

function transports(c, clock) {
  let sequence = 100000n;
  return Object.fromEntries(
    Object.keys(c.agents).map((id) => {
      const agent = new FakeAgent(),
        discord = new FakeDiscord(clock);
      agent.onSend = async () => ({ text: 'done.' });
      discord.onPost = async (chunk) => {
        const post = {
          messageId: String(sequence++),
          nonce: chunk.nonce,
          content: chunk.content,
          at: clock.now(),
        };
        discord.posts.push(post);
        return { messageId: post.messageId };
      };
      return [id, { agent, discord }];
    }),
  );
}

module.exports = { config, fixture, message, ready, finish, transports };

function narratorConfig(enabled = true) {
  const c = config(2);
  c.agents.narrator = {
    ...structuredClone(c.agents.guest),
    role: 'narrator',
    agent: { id: 'narrator' },
    discord_bot_id: '902',
  };
  c.agents.narrator.proactive.enabled = enabled;
  return c;
}

module.exports.narratorConfig = narratorConfig;
