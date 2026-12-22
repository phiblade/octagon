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
