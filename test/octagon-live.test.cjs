const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, writeFileSync, existsSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { spawnSync } = require('node:child_process');
const { stringify } = require('yaml');
const { Events } = require('discord.js');
const { createLiveOctagon } = require('../dist/octagon/live');
const { loadOctagonConfig } = require('../dist/octagon/main');
const { RoomStore } = require('../dist/octagon/store');
const {
  validateConfig,
  resolveCredentials,
} = require('../dist/octagon/config');
const { FakeClock } = require('../dist/native/fakes');
const { config } = require('./helpers/octagon.cjs');
const {
  clients,
  discordMessage,
  tick,
} = require('./helpers/octagon-discord.cjs');

function fixture(t, count = 2) {
  const dir = mkdtempSync(join(tmpdir(), 'octagon-live-')),
    c = config(count),
    clock = new FakeClock();
  c.database_path = join(dir, 'room.sqlite');
  const env = { KINDROID_API_KEY: 'kn-fake-account' };
  for (const [id, k] of Object.entries(c.agents)) {
    k.discord_bot_token_env = id.toUpperCase() + '_TOKEN';
    env[k.discord_bot_token_env] = 'fake-bot-' + id;
  }
  const bots = clients(c),
    sessions = [],
    logs = [];
  t.after(async () => {
    await Promise.all(sessions.map((s) => s.stop().catch(() => {})));
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    c,
    clock,
    env,
    bots,
    logs,
    create(fetch = async () => new Response('done.'), extra = {}) {
      const session = createLiveOctagon(c, env, {
        clients: bots,
        clock,
        random: () => 0.5,
        log: (...args) => logs.push(args),
        fetch,
        ...extra,
      });
      sessions.push(session);
      return session;
    },
  };
}

test('complete local runner sends real request shapes and publishes per-bot replies with shared peer context', async (t) => {
  const f = fixture(t),
    received = [];
  const reply = 'Welcome. '.repeat(280);
  const session = f.create(async (url, init) => {
    assert.equal(url, 'https://api.kindroid.ai/v1/send-message');
    assert.equal(init.headers.Authorization, 'Bearer kn-fake-account');
    const body = JSON.parse(init.body);
    received.push(body);
    return new Response(body.ai_id === 'host' ? reply : 'done.');
  });
  await session.start();
  assert.equal(f.bots.host.token, 'fake-bot-host');
  assert.equal(f.bots.guest.token, 'fake-bot-guest');
  assert.equal(received.length, 0);
  f.bots.host.emit(Events.MessageCreate, discordMessage());
  await session.room.settled();
  f.clock.advance(3000);
  await session.room.settled();
  assert.equal(f.bots.host.posts.length, 2);
  assert.equal(f.bots.host.posts.map((p) => p.content).join(''), reply);
  assert.equal(session.store.counts('host').pending, 0);
  f.clock.advance(3000);
  await session.room.settled();
  assert.equal(received.length, 2);
  assert.equal(received[1].ai_id, 'guest');
  assert.ok(received[1].message.includes('Welcome.'));
  assert.equal(session.store.counts('guest').pending, 0);
  assert.equal(f.bots.guest.posts.length, 0);
  await session.stop();
  await session.closed;
  assert.ok(Object.values(f.bots).every((b) => b.destroyed));
  assert.ok(!JSON.stringify(f.logs).includes('kn-fake-account'));
  assert.ok(!JSON.stringify(f.logs).includes('Welcome.'));
});

test('live runner mixes Kindroid and OpenAI agents behind one provider boundary', async (t) => {
  const f = fixture(t);
  f.c.accounts.openai = {
    provider: 'openai',
    api_key_env: 'OPENAI_API_KEY',
  };
  f.c.agents.guest.account = 'openai';
  f.c.agents.guest.agent = {
    id: 'gpt-5.1',
    instructions: 'Reply briefly.',
  };
  f.env.OPENAI_API_KEY = 'sk-fake-openai';
  const received = [];
  const session = f.create(async (url, init) => {
    const body = JSON.parse(init.body);
    received.push([url, init.headers.Authorization, body]);
    if (url === 'https://api.kindroid.ai/v1/send-message')
      return new Response('Kindroid says hello.');
    assert.equal(url, 'https://api.openai.com/v1/responses');
    return Response.json({ id: 'resp_guest', output_text: 'done.' });
  });
  await session.start();
  f.bots.host.emit(Events.MessageCreate, discordMessage());
  await session.room.settled();
  f.clock.advance(3000);
  await session.room.settled();
  f.clock.advance(5000);
  await session.room.settled();
  assert.equal(received.length, 2);
  assert.equal(received[0][1], 'Bearer kn-fake-account');
  assert.equal(received[0][2].ai_id, 'host');
  assert.equal(received[1][1], 'Bearer sk-fake-openai');
  assert.equal(received[1][2].model, 'gpt-5.1');
  assert.equal(received[1][2].instructions, 'Reply briefly.');
  assert.match(received[1][2].input, /Kindroid says hello/);
});

test('real adapters recover both native and Discord acknowledgement loss over two runner restarts', async (t) => {
  const f = fixture(t, 1);
  let nativeSends = 0,
    payload,
    losePost = true;
  const reply = 'r'.repeat(2500);
  const fetch = async (_url, init) => {
    if (init.method === 'POST') {
      nativeSends++;
      payload = JSON.parse(init.body).message;
      throw Error('native accepted, ack lost');
    }
    return Response.json({
      messages: [
        {
          id: 'u',
          sender: 'user',
          sender_type: 'user',
          timestamp: 1,
          message: payload,
        },
        {
          id: 'a',
          sender: 'host',
          sender_type: 'ai',
          timestamp: 2,
          message: reply,
        },
      ],
      pagination: { hasMore: false, lastTimestamp: 2 },
    });
  };
  const normalPost = f.bots.host.onPost;
  f.bots.host.onPost = async (options) => {
    const row = await normalPost(options);
    f.bots.host.history.push(row);
    if (losePost) {
      losePost = false;
      throw Error('Discord accepted, ack lost');
    }
    return row;
  };
  let session = f.create(fetch);
  await session.start();
  f.bots.host.history.push(discordMessage());
  f.bots.host.emit(Events.MessageCreate, discordMessage());
  await session.room.settled();
  f.clock.advance(5000);
  await session.room.settled();
  const batchId = session.store.active('host').id;
  assert.equal(session.store.active('host').state, 'uncertain');
  await session.stop();
  await session.closed;
  f.clock.advance(10);
  session = f.create(fetch);
  await session.start();
  await session.room.settled();
  assert.equal(session.store.nextChunk(batchId).state, 'uncertain');
  assert.equal(f.bots.host.posts.length, 1);
  await session.stop();
  await session.closed;
  f.clock.advance(10);
  session = f.create(fetch);
  await session.start();
  await session.room.settled();
  assert.equal(nativeSends, 1);
  assert.equal(f.bots.host.posts.length, 2);
  assert.equal(f.bots.host.posts.map((p) => p.content).join(''), reply);
  assert.equal(session.store.active('host'), undefined);
  assert.equal(session.store.counts('host').pending, 0);
});

for (const failure of ['login', 'identity', 'timeout'])
  test(`runner ${failure} failure shuts down every client and releases the SQLite owner`, async (t) => {
    const f = fixture(t);
    if (failure === 'login')
      f.bots.guest.login = async () => {
        throw Error('sensitive-token-error');
      };
    if (failure === 'identity') f.bots.guest.user.id = '999';
    if (failure === 'timeout') f.bots.guest.login = () => new Promise(() => {});
    const session = f.create(async () => {
      throw Error('must not call Kindroid');
    });
    const starting = session.start();
    const rejected = assert.rejects(
      starting,
      (error) => !error.message.includes('sensitive-token-error'),
    );
    if (failure === 'timeout') {
      await tick();
      f.clock.advance(f.c.runtime.discord_ready_timeout_ms);
    }
    await rejected;
    await assert.rejects(session.closed);
    assert.ok(Object.values(f.bots).every((b) => b.destroyed));
    const reopened = new RoomStore(f.c.database_path, f.c, () => f.clock.now());
    reopened.close();
  });

test('normal stop during startup cancels readiness and resolves without a fatal result', async (t) => {
  const f = fixture(t);
  f.bots.guest.login = () => new Promise(() => {});
  const session = f.create();
  const starting = session.start();
  await tick();
  await session.stop();
  await starting;
  await session.closed;
  assert.equal(f.clock.scheduled, 0);
  await assert.rejects(session.start());
});

test('stopping the complete runner aborts an in-flight native request and preserves its uncertain batch', async (t) => {
  const f = fixture(t, 1);
  let stopping = 0;
  const session = f.create(
    async (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(Error('shutdown')), {
          once: true,
        });
      }),
    { onStopping: () => stopping++ },
  );
  await session.start();
  f.bots.host.emit(Events.MessageCreate, discordMessage());
  await session.room.settled();
  f.clock.advance(5000);
  await tick();
  assert.equal(session.store.active('host').state, 'in_flight');
  await Promise.all([session.stop(), session.stop()]);
  await session.closed;
  assert.equal(stopping, 1);
  const reopened = new RoomStore(f.c.database_path, f.c, () => f.clock.now());
  assert.equal(reopened.active('host').state, 'uncertain');
  reopened.close();
});

test('fatal local transition stops the complete runner instead of leaving a silently stalled agent', async (t) => {
  const f = fixture(t, 1),
    session = f.create();
  await session.start();
  session.store.observe = () => {
    throw Error('private disk failure');
  };
  f.bots.host.emit(Events.MessageCreate, discordMessage());
  await assert.rejects(session.closed, /runtime failure/);
  assert.ok(!JSON.stringify(f.logs).includes('private disk failure'));
  assert.equal(f.bots.host.destroyed, true);
});

test('credential validation rejects aliases that bypass account quotas and duplicate bot tokens without exposing secrets', (t) => {
  const f = fixture(t);
  f.c.accounts.other = { api_key_env: 'OTHER_KEY' };
  f.c.agents.guest.account = 'other';
  f.env.OTHER_KEY = f.env.KINDROID_API_KEY;
  assert.throws(() => f.create(), /same account alias/);
  assert.equal(existsSync(f.c.database_path), false);
  f.c.agents.guest.account = 'primary';
  f.env.GUEST_TOKEN = f.env.HOST_TOKEN;
  assert.throws(
    () => resolveCredentials(f.c, f.env),
    /distinct Discord bot token/,
  );
  assert.equal(existsSync(f.c.database_path), false);
});

test('runtime timeouts validate and YAML-relative database paths are independent of process cwd', (t) => {
  const f = fixture(t, 1);
  for (const key of Object.keys(f.c.runtime)) {
    const invalid = structuredClone(f.c);
    invalid.runtime[key] = 0;
    assert.throws(() => validateConfig(invalid));
  }
  f.c.database_path = 'state/room.sqlite';
  const path = join(f.dir, 'room.yaml');
  writeFileSync(path, stringify(f.c));
  assert.equal(
    loadOctagonConfig(path).database_path,
    join(f.dir, 'state/room.sqlite'),
  );
});

test('CLI preflight loads the selected env and YAML without opening SQLite, logging secrets, or starting adapters', (t) => {
  const f = fixture(t, 1),
    yaml = join(f.dir, 'room.yaml'),
    env = join(f.dir, '.env');
  writeFileSync(yaml, stringify(f.c));
  writeFileSync(
    env,
    Object.entries(f.env)
      .map(([key, value]) => key + '=' + value)
      .join('\n'),
  );
  const result = spawnSync(
    process.execPath,
    [resolve('dist/octagon/main.js'), '--check'],
    {
      cwd: f.dir,
      encoding: 'utf8',
      timeout: 10000,
      env: {
        PATH: process.env.PATH,
        OCTAGON_CONFIG: yaml,
        OCTAGON_ENV_FILE: env,
      },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no database opened or network/);
  assert.ok(!result.stdout.includes('kn-fake'));
  assert.equal(existsSync(f.c.database_path), false);
});

test('CLI rejects missing configuration and unknown arguments without starting adapters', (t) => {
  const f = fixture(t, 1);
  for (const args of [[], ['--wrong']]) {
    const result = spawnSync(
      process.execPath,
      [resolve('dist/octagon/main.js'), ...args],
      {
        cwd: f.dir,
        encoding: 'utf8',
        timeout: 10000,
        env: { PATH: process.env.PATH },
      },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Cannot read Octagon YAML|Usage:/);
    assert.equal(existsSync(f.c.database_path), false);
  }
});
