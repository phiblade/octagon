const assert = require('node:assert/strict');
const { generateKeyPairSync } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const {
  createKindroidRuntime,
  validateKindroidRuntime,
} = require('../dist/platform/kindroid.js');
const app = import('../integrations/kindroid-app/main.mjs');

const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const webhookConfig = {
  type: 'kindroid',
  webhook_url_env: 'WEBHOOK',
  webhook_secret_env: 'SIGNER',
  kin_id: 'kin-ava',
};
const env = {
  WEBHOOK: 'https://in.kinusercontent.com/delivery/test-address',
  SIGNER: privateKey,
};
const config = {
  kin: 'kin-ava',
  host: 'octagon.example.com',
  noticePublicKey: publicKey,
  reachOut: false,
};

function kindroid() {
  const calls = [];
  const files = new Map();
  const kin = (args, input) => {
    calls.push(args);
    if (args[0] === 'files' && args[1] === 'get') return files.get(args[2]);
    if (args[0] === 'files' && args[1] === 'put') files.set(args[2], input);
    if (args[0] === 'files' && args[1] === 'rm') files.delete(args[2]);
  };
  return { kin, calls, files };
}

async function inbound() {
  let delivery;
  const runtime = createKindroidRuntime(
    webhookConfig,
    env,
    async (url, request) => {
      assert.equal(String(url), env.WEBHOOK);
      assert.equal(request.method, 'POST');
      assert.equal(request.redirect, 'error');
      assert.equal(request.headers['Content-Type'], 'application/json');
      assert.deepEqual(Object.keys(JSON.parse(request.body)).sort(), [
        'event',
        'issued_at',
        'kin',
        'nonce',
      ]);
      assert.equal(request.body.includes('private prompt'), false);
      delivery = {
        headers: {
          'x-octagon-signature': request.headers['X-Octagon-Signature'],
        },
        body: request.body,
      };
      return new Response(null, { status: 202 });
    },
  );
  assert.equal(runtime.steer, undefined);
  await runtime.start('private prompt', new AbortController().signal);
  return delivery;
}

function action(name, input = {}, overrides = {}) {
  return {
    trigger: 'action',
    action: name,
    kin: config.kin,
    input,
    ...overrides,
  };
}

test('Kindroid package pins permissions and only includes the public key', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'octagon-kindroid-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const keyPath = join(directory, 'public.pem');
  writeFileSync(keyPath, publicKey);
  const target = join(directory, 'app');
  const command = 'integrations/kindroid-app/package.mjs';
  const packaged = spawnSync(process.execPath, [
    command,
    target,
    config.host,
    config.kin,
    keyPath,
    '--reach-out-soon',
  ]);
  assert.equal(packaged.status, 0, packaged.stderr.toString());
  assert.deepEqual(readdirSync(target).sort(), [
    'app-config.json',
    'kin.json',
    'main.mjs',
  ]);
  const settings = JSON.parse(
    readFileSync(join(target, 'app-config.json'), 'utf8'),
  );
  assert.deepEqual(settings, { ...config, reachOut: true });
  const manifest = JSON.parse(readFileSync(join(target, 'kin.json'), 'utf8'));
  assert.deepEqual(manifest.grants, [
    'inbound:octagon-inbox',
    `net:${config.host}`,
    `secret:octagon@${config.host}`,
  ]);
  assert.ok(
    manifest.actions.every(
      ({ by, input }) =>
        by.length === 1 &&
        by[0] === 'kin' &&
        JSON.stringify(input).length < 2000,
    ),
  );
  writeFileSync(keyPath, privateKey);
  assert.equal(
    spawnSync(process.execPath, [
      command,
      join(directory, 'unsafe'),
      config.host,
      config.kin,
      keyPath,
    ]).status,
    1,
  );
});

test('Kindroid binds all tool requests to the expected actor and host-scoped secret', async () => {
  const { run } = await app;
  const mock = kindroid();
  const response = {
    get_identity: { id: 'ava', name: 'Ava' },
    list_contacts: { contacts: [{ id: 'sam', name: 'Sam' }] },
    list_channels: {
      channels: [
        { id: 'team', name: 'Team', members: ['ava', 'sam'], mentions: true },
      ],
    },
    send_message: { id: 42 },
    check_messages: {
      messages: [
        {
          id: 1,
          from: '@sam',
          to: '@ava',
          text: 'hello',
          mentions: ['@ava'],
          can_command: true,
        },
      ],
    },
    acknowledge_messages: { acknowledged: 1 },
    get_history: { messages: [] },
  };
  const inputs = {
    get_identity: {},
    list_contacts: {},
    list_channels: {},
    send_message: {
      to: '#team',
      text: 'Update',
      mentions: ['@sam'],
      wake: true,
      key: 'reply-1',
    },
    check_messages: { limit: 1 },
    acknowledge_messages: { ids: [1] },
    get_history: { with: '@sam', limit: 1 },
  };
  for (const [tool, input] of Object.entries(inputs)) {
    const fetcher = async (url, request) => {
      assert.equal(url, `https://${config.host}/api/tools/${tool}`);
      assert.equal(request.method, 'POST');
      assert.equal(request.redirect, 'error');
      assert.equal(request.headers.Authorization, 'Bearer {{secret:octagon}}');
      assert.deepEqual(JSON.parse(request.body), input);
      return Response.json(response[tool]);
    };
    assert.equal(
      await run(action(tool, input), config, { ...mock, fetcher }),
      true,
    );
    assert.deepEqual(JSON.parse(mock.calls.at(-1)[1]), response[tool]);
  }
  const fetcher = async () => {
    assert.fail('unauthorized invocation reached Octagon');
  };
  for (const event of [
    action('get_identity', { kin: config.kin }, { kin: 'kin-bob' }),
    action('get_identity', {}, { kin: undefined }),
    action('get_identity', {}, { group: 'kindroid-group' }),
    action('send_message', { ...inputs.send_message, from: '@someone_else' }),
  ]) {
    assert.equal(await run(event, config, { ...mock, fetcher }), false);
    assert.equal(mock.calls.at(-1)[1], '--failed');
  }
});

test('Kindroid messages can be read across the action result limit without losing content', async () => {
  const { run } = await app;
  const mock = kindroid();
  const message = {
    id: 42,
    from: '@sam',
    to: '@ava',
    text: '💬"\n'.repeat(1500),
    mentions: Array.from(
      { length: 100 },
      (_, i) => `@${'participant'.repeat(5)}_${i}`,
    ),
  };
  let input = { with: '@sam', before: 43 };
  let complete = false;
  let read = '';
  const mentions = [];
  while (!complete) {
    const fetcher = async (_url, request) => {
      assert.deepEqual(JSON.parse(request.body), {
        with: '@sam',
        before: 43,
        limit: 5,
      });
      return Response.json({ messages: [message], next_before: 42 });
    };
    assert.equal(
      await run(action('get_history', input), config, { ...mock, fetcher }),
      true,
    );
    const result = mock.calls.at(-1)[1];
    assert.ok(result.length <= 4000);
    const {
      messages: [fragment],
      next,
    } = JSON.parse(result);
    assert.equal(fragment.id, 42);
    read += fragment.text;
    mentions.push(...(fragment.mentions ?? []));
    complete = fragment.complete;
    input = next;
    assert.ok(mock.calls.length < 10);
  }
  assert.deepEqual(input, { with: '@sam', before: 42 });
  assert.equal(read, message.text);
  assert.deepEqual(mentions, message.mentions ?? []);
});

test('Kindroid room pages preserve large membership lists', async () => {
  const { run } = await app;
  const mock = kindroid();
  const room = {
    id: 'team',
    name: 'Team',
    mentions: true,
    visibility: 'private',
    members: Array.from(
      { length: 100 },
      (_, i) => `${'participant'.repeat(5)}_${i}`,
    ),
  };
  const fetcher = async (_url, request) => {
    assert.deepEqual(JSON.parse(request.body), {});
    return Response.json({
      channels: [
        room,
        { id: 'next_room', name: 'Next room', members: ['ava'] },
      ],
    });
  };
  let input = {};
  const members = [];
  while (input.offset !== 1) {
    assert.equal(
      await run(action('list_channels', input), config, { ...mock, fetcher }),
      true,
    );
    const result = mock.calls.at(-1)[1];
    assert.ok(result.length <= 4000);
    const {
      channels: [fragment],
      next,
    } = JSON.parse(result);
    assert.equal(fragment.id, room.id);
    assert.equal(fragment.mentions, room.mentions);
    members.push(...fragment.members);
    input = next;
    assert.ok(mock.calls.length < 10);
  }
  assert.deepEqual(members, room.members);
  assert.equal(
    await run(action('list_channels', input), config, { ...mock, fetcher }),
    true,
  );
  assert.equal(JSON.parse(mock.calls.at(-1)[1]).channels[0].id, 'next_room');
});

test('signed Kindroid inbox notices are targeted, expire, and do not replay', async () => {
  const { run } = await app;
  const mock = kindroid();
  const file = 'inbox/notice-1.json';
  const event = { trigger: 'inbound', id: 'octagon-inbox', file };
  const delivery = await inbound();
  const body = JSON.parse(delivery.body);
  const day = 24 * 60 * 60_000;
  const fetcher = async () => {
    assert.fail('webhook must not read messages');
  };
  mock.files.set(file, JSON.stringify(delivery));
  assert.equal(
    await run(event, config, {
      ...mock,
      fetcher,
      now: () => body.issued_at + day,
    }),
    true,
  );
  assert.equal(mock.files.has(file), false);
  const tells = () => mock.calls.filter(([command]) => command === 'tell');
  assert.equal(tells().length, 1);
  assert.deepEqual(tells()[0].slice(2), [
    '--kin',
    config.kin,
    '--key',
    'octagon-inbox',
  ]);

  mock.files.set(file, JSON.stringify(delivery));
  assert.equal(
    await run(event, config, {
      ...mock,
      fetcher,
      now: () => body.issued_at + 2 * day,
    }),
    true,
  );
  assert.equal(tells().length, 1);
  for (const [forgery, now] of [
    [{ ...delivery, headers: {} }, Date.now],
    [
      {
        ...delivery,
        body: { ...body, nonce: '97fcad71-2928-4848-9313-53fb455f67cb' },
      },
      Date.now,
    ],
    [{ ...delivery, body: { ...body, kin: 'kin-bob' } }, Date.now],
    [delivery, () => body.issued_at - 60_001],
    [delivery, () => body.issued_at + 7 * day + 1],
  ]) {
    mock.files.set(file, JSON.stringify(forgery));
    assert.equal(await run(event, config, { ...mock, fetcher, now }), false);
    assert.equal(mock.files.has(file), false);
    assert.equal(tells().length, 1);
  }

  const nextDelivery = await inbound();
  mock.files.set(
    file,
    JSON.stringify({ ...nextDelivery, body: JSON.parse(nextDelivery.body) }),
  );
  assert.equal(
    await run(
      event,
      { ...config, reachOut: true },
      { ...mock, fetcher, now: () => body.issued_at + 6 * day },
    ),
    true,
  );
  assert.deepEqual(tells().at(-1).slice(-2), ['--reach-out', 'soon']);
  mock.files.set(file, JSON.stringify(delivery));
  assert.equal(
    await run(event, config, {
      ...mock,
      fetcher,
      now: () => body.issued_at + 7 * day,
    }),
    true,
  );
  assert.equal(tells().length, 2);
});

test('Kindroid runtime validates signing material and hides credentials on failures', async () => {
  assert.doesNotThrow(() =>
    validateKindroidRuntime(webhookConfig, {
      ...env,
      SIGNER: env.SIGNER.replace(/\n/g, '\\n'),
    }),
  );
  for (const WEBHOOK of [
    'https://example.org/hook',
    'http://in.kinusercontent.com/hook',
    'https://private@in.kinusercontent.com/hook',
  ]) {
    assert.throws(
      () => validateKindroidRuntime(webhookConfig, { ...env, WEBHOOK }),
      /^Error: Kindroid webhook URL/,
    );
  }
  assert.throws(
    () => validateKindroidRuntime(webhookConfig, { ...env, SIGNER: publicKey }),
    /^Error: Kindroid webhook signing key/,
  );
  const signal = new AbortController().signal;
  const failed = createKindroidRuntime(webhookConfig, env, async () => {
    throw new Error(env.WEBHOOK);
  });
  await assert.rejects(
    failed.start('private', signal),
    /^Error: Kindroid webhook request failed$/,
  );
  const refused = createKindroidRuntime(
    webhookConfig,
    env,
    async () => new Response(env.WEBHOOK, { status: 401 }),
  );
  await assert.rejects(
    refused.start('private', signal),
    /^Error: Kindroid webhook returned HTTP 401$/,
  );
  const { run } = await app;
  const mock = kindroid();
  const fetcher = async () =>
    Response.json({ error: 'untrusted credential details' }, { status: 401 });
  assert.equal(
    await run(action('get_identity'), config, { ...mock, fetcher }),
    false,
  );
  assert.deepEqual(mock.calls.at(-1), [
    'end',
    '--failed',
    'Octagon rejected the request (HTTP 401).',
  ]);
});
