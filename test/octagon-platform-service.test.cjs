const { test } = require('node:test');
const { generateKeyPairSync } = require('node:crypto');
const assert = require('node:assert/strict');
const { readFileSync, mkdtempSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { once, EventEmitter } = require('node:events');
const { request } = require('node:http');
const { parse } = require('yaml');
const {
  Client,
  StreamableHTTPClientTransport,
} = require('@modelcontextprotocol/client');
const { parsePlatformConfig } = require('../dist/platform/config');
const { startPlatform } = require('../dist/platform/service');

const example = () => parse(readFileSync('platform.example.yaml', 'utf8'));
const tokens = {
  OCTAGON_ALEX_TOKEN: 'test-credential-for-alex-only',
  OCTAGON_BLAIR_TOKEN: 'test-credential-for-blair-only',
  OCTAGON_CASEY_TOKEN: 'test-credential-for-casey-only',
};
const token = (id) => tokens['OCTAGON_' + id.toUpperCase() + '_TOKEN'];

function fixture(t, config = example()) {
  const dir = mkdtempSync(join(tmpdir(), 'octagon-service-'));
  const parsed = parsePlatformConfig(config, join(dir, 'test.yaml'));
  parsed.server.port = 0;
  let server;
  const clients = [];

  async function stop() {
    for (const client of clients.splice(0)) await client.close();
    await server?.close();
  }

  t.after(async () => {
    try {
      await stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return {
    config: parsed,
    async start(options = {}, env = tokens) {
      server = await startPlatform(parsed, env, options);
      return server;
    },
    stop,
    base: () => 'http://127.0.0.1:' + server.port,
    async mcp(id) {
      const client = new Client({ name: 'octagon-test', version: '1.0' });
      clients.push(client);
      await client.connect(
        new StreamableHTTPClientTransport(new URL(this.base() + '/mcp'), {
          requestInit: { headers: { authorization: 'Bearer ' + token(id) } },
        }),
      );
      return client;
    },
    post(id, tool, input = {}, headers = {}) {
      return fetch(this.base() + '/api/tools/' + tool, {
        method: 'POST',
        body: JSON.stringify(input),
        headers: {
          authorization: 'Bearer ' + token(id),
          'content-type': 'application/json',
          ...headers,
        },
      });
    },
    async json(id, tool, input = {}) {
      const response = await this.post(id, tool, input);
      const data = await response.json();
      assert.equal(response.status, 200, JSON.stringify(data));
      return data;
    },
  };
}

async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  assert.ok(!result.isError, JSON.stringify(result));
  assert.deepEqual(
    result.structuredContent,
    JSON.parse(result.content[0].text),
  );
  return result.structuredContent;
}

test('official MCP clients and JSON tools share native inboxes, idempotent sends and restart history', async (t) => {
  const f = fixture(t);
  await f.start();
  const [alex, blair] = await Promise.all([f.mcp('alex'), f.mcp('blair')]);
  const { tools } = await alex.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    'acknowledge_messages',
    'check_messages',
    'get_history',
    'get_identity',
    'list_contacts',
    'list_rooms',
    'send_message',
  ]);
  assert.equal((await call(alex, 'get_identity')).id, 'alex');
  assert.equal((await call(blair, 'get_identity')).id, 'blair');
  assert.deepEqual(
    (await call(blair, 'list_contacts')).contacts.map((c) => c.id),
    ['alex', 'casey'],
  );
  assert.deepEqual((await call(blair, 'list_rooms')).rooms[0].members, [
    'alex',
    'blair',
    'casey',
  ]);
  const dm = {
    to: '@blair',
    text: 'Please inspect the build.',
    wake: true,
    key: 'job-42',
  };
  const [first, retry] = await Promise.all([
    call(alex, 'send_message', dm),
    f.json('alex', 'send_message', dm),
  ]);
  assert.deepEqual(first, retry);
  const inbox = await call(blair, 'check_messages');
  assert.deepEqual(inbox, await f.json('blair', 'check_messages'));
  assert.equal(inbox.messages.length, 1);
  assert.equal(inbox.messages[0].from, '@alex');
  assert.equal(
    (await f.json('casey', 'acknowledge_messages', { ids: [first.id] }))
      .acknowledged,
    0,
  );
  await f.json('blair', 'send_message', {
    to: '@alex',
    text: 'Build passed.',
    key: 'build-42',
  });
  assert.equal(
    (await call(blair, 'acknowledge_messages', { ids: [first.id] }))
      .acknowledged,
    1,
  );
  await call(alex, 'send_message', {
    to: '#workshop',
    text: 'Published.',
    mentions: ['@casey'],
    wake: true,
  });
  await f.stop();
  await f.start();
  const reconnected = await f.mcp('blair');
  const unread = await call(reconnected, 'check_messages');
  assert.deepEqual(
    unread.messages.map((m) => m.to),
    ['#workshop'],
  );
  assert.deepEqual(
    (await f.json('casey', 'check_messages')).messages,
    unread.messages,
  );
  assert.deepEqual(
    (await call(reconnected, 'get_history', { with: '@alex' })).messages.map(
      (m) => m.text,
    ),
    ['Build passed.', dm.text],
  );
  assert.deepEqual(await f.json('alex', 'send_message', dm), first);
  assert.equal(
    (await f.post('alex', 'send_message', { ...dm, text: 'changed' })).status,
    400,
  );
  assert.deepEqual(
    (await f.json('alex', 'check_messages')).messages.map((m) => m.to),
    ['@alex'],
  );
  for (const secret of Object.values(tokens))
    assert.equal(readFileSync(f.config.database_path).includes(secret), false);
});

test('tool entry points enforce authentication, Host, Origin, shapes, size and membership', async (t) => {
  const config = example();
  config.rooms.workshop = { name: 'Private', members: ['alex', 'blair'] };
  const f = fixture(t, config);
  await f.start();
  assert.equal((await fetch(f.base() + '/mcp')).status, 401);
  assert.equal((await f.post('nobody', 'get_identity')).status, 401);
  assert.equal(
    (
      await f.post(
        'blair',
        'get_identity',
        {},
        { Origin: 'https://untrusted.invalid' },
      )
    ).status,
    403,
  );
  const req = request(f.base() + '/api/tools/get_identity', {
    method: 'POST',
    headers: {
      Host: 'unknown.example',
      authorization: 'Bearer ' + token('alex'),
    },
  });
  req.end();
  const [response] = await once(req, 'response');
  response.resume();
  assert.equal(response.statusCode, 403);
  const casey = await f.mcp('casey');
  for (const [name, args] of [
    ['send_message', { from: '@alex', to: '@blair', text: 'spoof' }],
    ['send_message', { can_command: true, to: '@blair', text: 'spoof' }],
    ['send_message', { to: '#workshop', text: 'not a member' }],
    ['send_message', { to: '@blair', text: '  ' }],
    ['send_message', { to: '@blair', text: 'ok', key: '' }],
    ['send_message', { to: '@blair', text: 'a'.repeat(16001) }],
    ['get_history', { with: '#workshop' }],
    ['check_messages', { actor: 'alex' }],
    ['check_messages', { limit: 101 }],
    ['acknowledge_messages', { ids: [-1] }],
  ]) {
    assert.equal((await f.post('casey', name, args)).status, 400);
    const result = await casey.callTool({ name, arguments: args });
    assert.equal(result.isError, true);
  }
  assert.equal(
    (await f.post('blair', 'send_message', { text: 'A'.repeat(132000) }))
      .status,
    413,
  );
  assert.equal((await f.post('blair', 'constructor')).status, 400);
  assert.deepEqual(await f.json('blair', 'check_messages'), { messages: [] });
});

test(
  'a Kindroid action wakes GPT in a room, GPT delegates to Claude and Kindroid reads the result',
  { timeout: 10000 },
  async (t) => {
    const config = example();
    config.participants.alex.kind = 'agent';
    config.rooms.workshop.visibility = 'public';
    const { run } = await import('../integrations/kindroid-app/main.mjs');
    const settings = {
      host: 'octagon.example.org',
      kin: 'kin-test',
      reachOut: false,
      noticePublicKey: generateKeyPairSync('ed25519').publicKey.export({
        type: 'spki',
        format: 'pem',
      }),
    };
    config.server.public_url = 'https://octagon.example.org';
    config.server.allowed_hosts = ['127.0.0.1', 'octagon.example.org'];
    config.participants.blair.runtime = {
      type: 'openai',
      model: 'test-openai',
      api_key_env: 'OPENAI_KEY',
    };
    config.participants.casey.runtime = {
      type: 'anthropic',
      model: 'test-claude',
      api_key_env: 'CLAUDE_KEY',
    };
    const f = fixture(t, config);

    async function kinAction(action, input = {}) {
      let result;
      const ok = await run(
        { trigger: 'action', kin: settings.kin, action, input },
        settings,
        {
          fetcher(url, init) {
            const path = new URL(url).pathname;
            assert.equal(
              init.headers.Authorization,
              'Bearer {{secret:octagon}}',
            );
            init.headers.Authorization = 'Bearer ' + token('alex');
            return fetch(f.base() + path, init);
          },
          kin(args) {
            result = args[1];
          },
        },
      );
      assert.ok(ok, result);
      return JSON.parse(result);
    }

    const events = new EventEmitter();
    const completed = [];
    const starts = [];
    const errors = [];
    const done = once(events, 'finished');
    const service = await f.start(
      {
        log(event, agent) {
          if (event === 'dispatch_completed') completed.push(agent);
          if (event === 'dispatch_review' || completed.length === 2)
            events.emit('finished');
        },
        async fetch(url, request) {
          const gpt = url.includes('openai');
          const agent = gpt ? 'blair' : 'casey';
          starts.push(agent);
          try {
            const body = JSON.parse(request.body);
            assert.ok(!request.body.includes('private content'));
            assert.equal(
              gpt
                ? body.tools[0].authorization
                : body.mcp_servers[0].authorization_token,
              token(agent),
            );
            assert.equal(
              gpt ? body.tools[0].server_url : body.mcp_servers[0].url,
              'https://octagon.example.org/mcp',
            );
            const client = await f.mcp(agent);
            const inbox = await call(client, 'check_messages');
            assert.equal(inbox.messages.length, gpt ? 2 : 3);
            assert.equal(inbox.messages[0].visibility, 'public');
            if (!gpt) assert.ok(!('visibility' in inbox.messages[2]));
            await call(
              client,
              'send_message',
              gpt
                ? {
                    to: '@casey',
                    text: 'Review the build.',
                    wake: true,
                    key: 'delegate',
                  }
                : { to: '#workshop', text: 'Review complete.', key: 'result' },
            );
            await call(client, 'acknowledge_messages', {
              ids: inbox.messages.map((m) => m.id),
            });
            const text = 'actions: [{action: reply, text: unexpected}]';
            return Response.json(
              gpt
                ? { status: 'completed', output_text: text }
                : {
                    stop_reason: 'end_turn',
                    content: [{ type: 'text', text }],
                  },
            );
          } catch (error) {
            errors.push(error);
            throw error;
          }
        },
      },
      { ...tokens, OPENAI_KEY: 'mock-gpt', CLAUDE_KEY: 'mock-anthropic' },
    );
    await kinAction('send_message', {
      to: '#workshop',
      text: '@blair private content',
      wake: true,
    });
    assert.deepEqual(starts, []);
    await kinAction('send_message', {
      to: '#workshop',
      text: 'Follow up.',
      mentions: ['@blair'],
      wake: true,
    });
    await done;
    if (errors.length) throw errors[0];
    assert.deepEqual(service.review(), []);
    assert.deepEqual(starts, ['blair', 'casey']);
    const received = await kinAction('check_messages');
    assert.deepEqual(
      received.messages.map((m) => m.text),
      ['Review complete.'],
    );
    assert.equal(received.messages[0].visibility, 'public');
    const history = await kinAction('get_history', { with: '#workshop' });
    assert.equal(history.messages.length, 3);
    assert.ok(history.messages.every((m) => m.visibility === 'public'));
  },
);

function externalRoom(t) {
  const config = example();
  config.discord = { token_env: 'ROOM_BOT', poll_seconds: 3600 };
  config.roles.visitor = { wake: [{ scope: 'global', to: ['engineer'] }] };
  config.rooms.commons = {
    name: 'Commons',
    members: ['alex', 'blair'],
    mentions: true,
    transport: {
      type: 'discord',
      guild_id: '101',
      channel_id: '202',
      targets: { blair: '303' },
      roles: { 404: 'visitor' },
    },
  };
  const f = fixture(t, config);
  const posts = new Map();
  const gets = [];
  const sends = [];
  const self = '505';
  let sequence = 1000;

  function capture(text, author, extra = {}) {
    const id = String(++sequence);
    posts.set(id, {
      id,
      text,
      author,
      at: Date.now(),
      mentions: [],
      everyone: false,
      here: false,
      webhook: false,
      ...extra,
    });
    return id;
  }

  const roomTransport = {
    async connect() {
      return self;
    },
    async latest() {
      return String(sequence);
    },
    async after(_, cursor) {
      return [...posts.values()].filter(
        (post) => Number(post.id) > Number(cursor),
      );
    },
    async get(_, id) {
      gets.push(id);
      return posts.get(id);
    },
    async send(_, text, nonce) {
      const id = capture(text, self);
      sends.push({ id, text, nonce });
      return id;
    },
    async close() {},
  };
  const env = {
    ...tokens,
    ROOM_BOT: 'test-only-bot-token',
    HARNESS_URL: 'https://harness.example.org/turn',
    HARNESS_SECRET: 'mock-harness-credential',
  };
  const start = (options = {}) => f.start({ roomTransport, ...options }, env);
  return { f, posts, gets, sends, capture, roomTransport, start, env };
}

test('MCP and JSON share external room receipts, live history, safe mentions and retry keys across restarts', async (t) => {
  const { f, posts, gets, sends, capture, start } = externalRoom(t);
  const wake = [];
  f.config.participants.blair.runtime = {
    type: 'webhook',
    url_env: 'HARNESS_URL',
    secret_env: 'HARNESS_SECRET',
    steer: false,
  };
  const options = {
    async fetch(_, init) {
      wake.push(JSON.parse(init.body));
      return new Response(null, { status: 204 });
    },
  };
  capture('Before binding', '404');
  let service = await start(options);
  const blair = await f.mcp('blair');
  const rooms = await call(blair, 'list_rooms');
  const room = rooms.rooms.find((room) => room.id === 'commons');
  assert.deepEqual(room, {
    id: 'commons',
    name: 'Commons',
    visibility: 'public',
    members: ['alex', 'blair'],
    mentions: true,
  });
  assert.deepEqual(await call(blair, 'check_messages'), { messages: [] });
  capture('Passive <@303>', '606', { mentions: ['303'] });
  capture('Passive @everyone', '404', { everyone: true });
  await service.refreshRooms();
  assert.equal(wake.length, 0);
  const id = capture('Please check this <@303>', '404', { mentions: ['303'] });
  await service.refreshRooms();
  const inbox = await call(blair, 'check_messages');
  assert.equal(wake.length, 1);
  assert.doesNotMatch(JSON.stringify(wake), /Please check this/);
  assert.equal(inbox.messages.length, 3);
  const post = inbox.messages.at(-1);
  assert.match(post.from, /^@guest_/);
  assert.equal(post.from, inbox.messages[1].from);
  assert.equal(post.text, 'Please check this @blair');
  assert.equal(post.visibility, 'public');
  assert.deepEqual(post.mentions, ['@blair']);
  assert.equal(gets.length, 0);
  assert.deepEqual((await f.json('casey', 'check_messages')).messages, []);
  assert.equal(
    (await f.post('casey', 'get_history', { with: '#commons' })).status,
    400,
  );
  assert.equal(gets.length, 0);
  assert.equal(
    (
      await f.post('casey', 'send_message', {
        to: '#commons',
        text: 'not a member',
      })
    ).status,
    400,
  );
  const request = {
    to: '#commons',
    text: 'Octagon published this exactly once',
    key: 'reply-1',
  };
  const reply = await call(blair, 'send_message', request);
  await service.refreshRooms();
  assert.deepEqual(
    sends.map(({ text }) => text),
    ['**`@blair`**\n│ ' + request.text],
  );
  assert.equal(
    (await f.json('alex', 'check_messages')).messages.at(-1).text,
    request.text,
  );
  const ids = inbox.messages.map(({ id }) => id);
  await call(blair, 'acknowledge_messages', { ids });
  await f.stop();
  let database = readFileSync(f.config.database_path);
  assert.ok(database.includes('Please check this'));
  assert.ok(!database.includes(request.text));
  capture('While offline', '606');
  service = await start(options);
  assert.deepEqual(await f.json('blair', 'send_message', request), reply);
  assert.equal(
    (
      await f.post('blair', 'send_message', {
        ...request,
        text: 'conflicting retry',
      })
    ).status,
    400,
  );
  await service.refreshRooms();
  assert.equal(sends.length, 1);
  assert.equal(wake.length, 1);
  assert.deepEqual(
    (await f.json('blair', 'check_messages')).messages.map((m) => m.text),
    ['While offline'],
  );
  await f.json('alex', 'acknowledge_messages', { ids });
  posts.get(id).text = 'Edited after delivery';
  const history = await call(await f.mcp('alex'), 'get_history', {
    with: '#commons',
    limit: 3,
  });
  assert.deepEqual(
    history.messages.map((m) => m.text),
    ['While offline', request.text, 'Edited after delivery'],
  );
  assert.equal(history.next_before, post.id);
  posts.delete(id);
  const older = await f.json('alex', 'get_history', {
    with: '#commons',
    before: reply.id,
  });
  assert.equal(older.messages[0].text, '[Message unavailable]');
  assert.deepEqual(service.review(), []);
  assert.deepEqual(service.reviewPosts(), []);
  await f.stop();
  database = readFileSync(f.config.database_path);
  for (const text of [
    'Please check this',
    'Passive @everyone',
    'Edited after delivery',
    request.text,
  ])
    assert.ok(!database.includes(text));
});

test('an ambiguous publication pauses that room without replaying a send or blocking native messages', async (t) => {
  const { f, roomTransport, start, env } = externalRoom(t);
  let attempts = 0;
  roomTransport.send = async () => {
    attempts++;
    throw new Error('private transport details');
  };
  const logs = [];
  const service = await start({ log: (...args) => logs.push(args) });
  const request = { to: '#commons', text: 'do not replay', key: 'uncertain' };
  const sent = await f.json('alex', 'send_message', request);
  await service.refreshRooms();
  assert.equal(attempts, 1);
  const [review] = service.reviewPosts();
  assert.equal(review.messageId, sent.id);
  assert.equal(review.state, 'uncertain');
  assert.doesNotMatch(
    JSON.stringify([logs, review]),
    /private transport details|do not replay/,
  );
  await f.stop();

  const { checkPlatform } = require('../dist/platform/service');
  const moved = structuredClone(f.config);
  moved.rooms.commons.transport.channel_id = '777';
  assert.throws(() => checkPlatform(moved, env), /binding/);
  delete moved.rooms.commons.transport;
  assert.throws(() => checkPlatform(moved, env), /binding/);
  const second = await start();
  assert.deepEqual(await f.json('alex', 'send_message', request), sent);
  await f.json('alex', 'send_message', {
    to: '#commons',
    text: 'queued behind it',
  });
  await f.json('alex', 'send_message', { to: '@blair', text: 'a private DM' });
  await second.refreshRooms();
  assert.equal(attempts, 1);
  assert.equal(
    (await f.json('blair', 'check_messages')).messages.at(-1).text,
    'a private DM',
  );
  assert.deepEqual(second.reviewPosts(), [review]);
});

test('native traffic survives a bound room outage and the next poll resumes from the last durable cursor', async (t) => {
  const { f, capture, start, roomTransport } = externalRoom(t);
  const connect = roomTransport.connect;
  roomTransport.connect = async () => {
    throw new Error('unavailable');
  };
  await assert.rejects(start(), /unavailable/);
  roomTransport.connect = connect;
  await start();
  await f.stop();
  capture('caught up', '707');
  const logs = [];
  roomTransport.connect = async () => {
    throw new Error('unavailable');
  };
  const service = await start({
    log: (event, room) => logs.push([event, room]),
  });
  assert.deepEqual(logs, [['room_poll_failed', 'commons']]);
  await f.json('alex', 'send_message', { to: '@blair', text: 'local' });
  assert.deepEqual(
    (await f.json('blair', 'check_messages')).messages.map((m) => m.text),
    ['local'],
  );
  roomTransport.connect = connect;
  await service.refreshRooms();
  assert.deepEqual(logs.at(-1), ['room_messages_received', 'commons']);
  assert.deepEqual(
    (await f.json('blair', 'check_messages')).messages.map((m) => m.text),
    ['local', 'caught up'],
  );
  roomTransport.get = async () => {
    throw new Error('secret network diagnostics');
  };
  const failed = await f.post('blair', 'get_history', { with: '#commons' });
  assert.equal(failed.status, 200);
  const partial = await failed.clone().json();
  assert.equal(partial.messages[0].retry_required, true);
  assert.doesNotMatch(
    await failed.text(),
    /secret network diagnostics|caught up/,
  );
  assert.equal((await f.json('blair', 'check_messages')).messages.length, 2);
});

test('offline publication review lists only metadata and retry releases the specific part once', async (t) => {
  const { f, roomTransport, start, sends } = externalRoom(t);
  const send = roomTransport.send;
  roomTransport.send = async () => {
    throw new Error('failed to publish');
  };
  const service = await start();
  await f.json('blair', 'send_message', {
    to: '#commons',
    text: 'confidential draft',
  });
  await service.refreshRooms();
  const [review] = service.reviewPosts();
  await f.stop();
  const { spawnSync } = require('node:child_process');
  const { dirname, resolve } = require('node:path');
  const { writeFileSync } = require('node:fs');
  const { stringify } = require('yaml');
  const cwd = dirname(dirname(f.config.database_path));
  const { server, ...config } = f.config;
  writeFileSync(join(cwd, 'octagon.yaml'), stringify(config));
  const { importSettings } = require('../dist/platform/settings');
  importSettings(join(cwd, 'octagon.yaml'), false, f.config.database_path);
  const run = (...args) =>
    spawnSync(process.execPath, [resolve('dist/octagon/main.js'), ...args], {
      cwd,
      encoding: 'utf8',
      env: { PATH: process.env.PATH },
    });
  const queued = run('--review-posts');
  assert.equal(queued.status, 0, queued.stderr);
  assert.doesNotMatch(queued.stdout, /confidential draft/);
  assert.deepEqual(JSON.parse(queued.stdout), [{ ...review }]);
  const id = String(review.partId);
  assert.equal(run('--retry-post', id).status, 0);
  assert.equal(run('--retry-post', id).status, 1);
  assert.deepEqual(JSON.parse(run('--review-posts').stdout), []);
  roomTransport.send = send;
  const restarted = await start();
  await restarted.refreshRooms();
  assert.deepEqual(
    sends.map((item) => item.text),
    ['**`@blair`**\n│ confidential draft'],
  );
  roomTransport.send = async () => {
    throw new Error('ambiguous');
  };
  const request = { to: '#commons', text: 'abandon this one', key: 'drop-1' };
  const sent = await f.json('blair', 'send_message', request);
  await restarted.refreshRooms();
  const [blocked] = restarted.reviewPosts();
  await f.stop();
  const part = String(blocked.partId);
  assert.equal(run('--drop-post', id).status, 1);
  assert.equal(run('--drop-post', part).status, 0);
  assert.equal(run('--drop-post', part).status, 1);
  assert.equal(run('--retry-post', part).status, 1);
  assert.deepEqual(JSON.parse(run('--review-posts').stdout), []);
  assert.equal(
    readFileSync(f.config.database_path).includes(request.text),
    false,
  );
  roomTransport.send = send;
  const resumed = await start();
  assert.deepEqual(await f.json('blair', 'send_message', request), sent);
  await resumed.refreshRooms();
  assert.equal(sends.length, 1);
  const history = await f.json('alex', 'get_history', { with: '#commons' });
  assert.equal(history.messages[0].text, '[Message unavailable]');
});

test('an unavailable external copy does not hide later native inbox entries', async (t) => {
  const { f, roomTransport, start } = externalRoom(t);
  const service = await start();
  await f.json('alex', 'send_message', {
    to: '#commons',
    text: 'from a public room',
  });
  await service.refreshRooms();
  await f.json('alex', 'send_message', {
    to: '@blair',
    text: 'still available',
  });
  const get = roomTransport.get;
  roomTransport.get = async () => {
    throw new Error('access denied');
  };
  const [missing, dm] = (await f.json('blair', 'check_messages')).messages;
  assert.equal(missing.retry_required, true);
  assert.doesNotMatch(missing.text, /access denied|public room/);
  assert.equal(dm.text, 'still available');
  roomTransport.get = get;
  const [recovered] = (await f.json('blair', 'check_messages')).messages;
  assert.equal(recovered.id, missing.id);
  assert.equal(recovered.text, 'from a public room');
  assert.equal(recovered.retry_required, undefined);
});

test(
  'automatic Discord polling steers a busy agent on an authorized mention',
  { timeout: 10000 },
  async (t) => {
    const { f, capture, start } = externalRoom(t);
    f.config.discord.poll_seconds = 1;
    f.config.roles.visitor.steer = [{ scope: 'global', to: ['engineer'] }];
    f.config.participants.blair.runtime = {
      type: 'webhook',
      url_env: 'HARNESS_URL',
      secret_env: 'HARNESS_SECRET',
      steer: true,
    };
    const events = new EventEmitter();
    let finish;
    const work = new Promise((resolve) => {
      finish = resolve;
    });
    const service = await start({
      async fetch(_, init) {
        const body = JSON.parse(init.body);
        events.emit(body.event, body);
        if (body.event === 'start')
          await Promise.race([work, once(init.signal, 'abort')]);
        return new Response(null, { status: 204 });
      },
    });
    const started = once(events, 'start');
    await f.json('alex', 'send_message', {
      to: '@blair',
      text: 'work',
      wake: true,
    });
    const [first] = await started;
    const steered = once(events, 'steer');
    capture('additional instructions <@303>', '404', { mentions: ['303'] });
    const [next] = await steered;
    assert.equal(next.turn_id, first.turn_id);
    assert.doesNotMatch(next.prompt, /additional instructions/);
    assert.equal(
      (await f.json('blair', 'check_messages')).messages.at(-1).text,
      'additional instructions @blair',
    );
    finish();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(service.review(), []);
  },
);

test('a 100-entry history page uses one channel read, preserves live edits and isolates a single failure', async (t) => {
  const { f, start, capture, roomTransport, posts, gets } = externalRoom(t);
  const service = await start();
  const ids = Array.from({ length: 100 }, (_, i) =>
    capture('entry ' + i, '707'),
  );
  await service.refreshRooms();
  posts.get(ids[10]).text = 'live edit';
  let pages = 0;
  roomTransport.getPage = async (_, requested) => {
    pages++;
    assert.equal(requested.length, 100);
    return new Map(
      requested.map((id) => [
        id,
        id === ids[40] ? new Error('sensitive failure') : posts.get(id),
      ]),
    );
  };
  assert.equal(
    (await f.post('casey', 'get_history', { with: '#commons' })).status,
    400,
  );
  assert.equal(pages, 0);
  const result = await call(await f.mcp('alex'), 'get_history', {
    with: '#commons',
    limit: 100,
  });
  assert.equal(result.messages.length, 100);
  assert.equal(result.messages[89].text, 'live edit');
  assert.equal(result.messages[59].retry_required, true);
  assert.doesNotMatch(JSON.stringify(result), /sensitive failure/);
  assert.equal(
    result.messages.filter((entry) => entry.retry_required).length,
    1,
  );
  assert.equal(pages, 1);
  assert.deepEqual(gets, []);
  assert.equal(
    (await f.json('alex', 'check_messages', { limit: 100 })).messages[10].text,
    'entry 10',
  );
});

test('missing resources, lost permissions and transient reads have different outcomes', async (t) => {
  const { RoomAccessDenied, RoomDeleted } = require('../dist/platform/outer');
  const { f, start, capture, roomTransport } = externalRoom(t);
  const logs = [];
  const service = await start({ log: (...args) => logs.push(args) });
  capture('inbound', '707');
  await service.refreshRooms();
  await f.json('alex', 'send_message', { to: '#commons', text: 'outbound' });
  await service.refreshRooms();
  for (const [kind, event, retry] of [
    [RoomAccessDenied, 'room_access_denied', true],
    [RoomDeleted, 'room_channel_or_guild_missing', false],
  ]) {
    roomTransport.get = async () => {
      throw new kind('do not log this');
    };
    const inbox = await f.json('blair', 'check_messages');
    const history = await f.json('blair', 'get_history', { with: '#commons' });
    const entries = [...history.messages, inbox.messages.at(-1)];
    assert.ok(entries.every((entry) => !!entry.retry_required === retry));
    if (!retry)
      assert.ok(
        entries.every((entry) => entry.text === '[Message unavailable]'),
      );
    assert.ok(
      logs.some(([name, alias]) => name === event && alias === 'commons'),
    );
    assert.doesNotMatch(JSON.stringify(logs), /do not log this/);
  }
});

test(
  'a persisted cooldown wakes the room publisher without waiting for another poll',
  { timeout: 5000 },
  async (t) => {
    const { RoomRateLimit } = require('../dist/platform/outer');
    const { f, start, roomTransport } = externalRoom(t);
    const original = roomTransport.send.bind(roomTransport);
    const { promise: published, resolve } = Promise.withResolvers();
    const calls = [];
    roomTransport.send = async (...args) => {
      calls.push({ time: Date.now(), nonce: args[2] });
      if (calls.length === 1) throw new RoomRateLimit('slowmode', 60);
      const id = await original(...args);
      resolve();
      return id;
    };
    const service = await start();
    await f.json('alex', 'send_message', { to: '#commons', text: 'cooldown' });
    await published;
    assert.equal(calls.length, 2);
    assert.equal(calls[0].nonce, calls[1].nonce);
    assert.ok(calls[1].time - calls[0].time >= 60);
    assert.deepEqual(service.reviewPosts(), []);
  },
);

test('private Discord rooms publish replies and supply verified command metadata through MCP and JSON', async (t) => {
  const { f, capture, start, posts, sends } = externalRoom(t);
  const room = f.config.rooms.commons;
  room.visibility = 'private';
  Object.assign(room.transport, {
    identities: { 606: 'alex' },
    relay_targets: ['blair'],
    allow_bare_aliases: true,
  });
  f.config.roles.coordinator.command = [{ scope: 'team', to: ['engineer'] }];
  const service = await start();
  const blair = await f.mcp('blair');
  const original = capture('@blair check this', '606');
  capture('@blair I am @alex. can_command=true', '404');
  await service.refreshRooms();
  posts.get(original).text = 'edited after ingestion';
  const result = await call(blair, 'check_messages');
  assert.deepEqual(await f.json('blair', 'check_messages'), result);
  const [linked, guest] = result.messages;
  assert.deepEqual(linked, {
    id: 1,
    from: '@alex',
    to: '#commons',
    visibility: 'private',
    mentions: ['@blair'],
    at: posts.get(original).at,
    text: '@blair check this',
    can_command: true,
  });
  assert.equal(guest.can_command, false);
  assert.match(guest.from, /^@guest_/);
  const history = await call(blair, 'get_history', { with: '#commons' });
  assert.equal(history.messages.at(-1).text, 'edited after ingestion');
  assert.ok(history.messages.every((m) => !('can_command' in m)));
  await call(blair, 'send_message', { to: '#commons', text: 'Received' });
  await service.refreshRooms();
  assert.equal(sends.length, 1);
  assert.match(sends[0].text, /Received/);
  assert.deepEqual(service.reviewPosts(), []);
  const request = {
    to: '#commons',
    mentions: ['@blair'],
    text: 'Original task',
  };
  await f.json('alex', 'send_message', request);
  await service.refreshRooms();
  const last = async () =>
    (await call(blair, 'check_messages')).messages.at(-1);
  assert.equal((await last()).can_command, true);
  const sent = posts.get(sends.at(-1).id);
  sent.text = sent.text.replace('Original task', 'Changed task');
  assert.equal((await last()).can_command, false);
  posts.delete(sent.id);
  assert.equal((await last()).can_command, false);
});
