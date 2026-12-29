const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  ApplicationFlags,
  ChannelType,
  MessageType,
  OverwriteType,
  PermissionFlagsBits,
} = require('discord.js');
const { createDiscordTransport } = require('../dist/platform/discord.js');

const token = 'test-only-discord-token';
const bot = '100000000000000011';
const author = '100000000000000012';
const target = '100000000000000013';
const otherTarget = '100000000000000014';
const writer = '100000000000000015';
const reviewer = '100000000000000016';
const guild = '100000000000000017';
const channel = '100000000000000018';
const channelPath = `/channels/${channel}`;
const messages = `${channelPath}/messages`;
const binding = {
  type: 'discord',
  guild_id: guild,
  channel_id: channel,
  targets: {},
  roles: {},
  everyone: false,
  here: false,
};
const at = '2026-12-22T19:01:02.345Z';
const viewAndRead =
  PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory;

function message(id, overrides = {}) {
  return {
    id,
    channel_id: channel,
    author: { id: author },
    timestamp: at,
    type: MessageType.Default,
    content: 'hello',
    mentions: [],
    mention_everyone: false,
    ...overrides,
  };
}

function overwrite(id, type, { allow = 0n, deny = 0n } = {}) {
  return { id, type, allow: String(allow), deny: String(deny) };
}

function fixture(t, handler = () => undefined) {
  const calls = [];
  const setup = {
    '/users/@me': { id: bot, bot: true },
    '/applications/@me': {
      flags: ApplicationFlags.GatewayMessageContentLimited,
    },
    [channelPath]: {
      id: channel,
      guild_id: guild,
      type: ChannelType.GuildText,
      permission_overwrites: [
        overwrite(guild, OverwriteType.Role, {
          deny: PermissionFlagsBits.SendMessages,
        }),
        overwrite(writer, OverwriteType.Role, {
          allow: PermissionFlagsBits.SendMessages,
        }),
        overwrite(reviewer, OverwriteType.Role, {
          deny: PermissionFlagsBits.SendMessages,
        }),
      ],
    },
    [`/guilds/${guild}`]: {
      id: guild,
      owner_id: author,
      roles: [
        { id: guild, permissions: String(viewAndRead) },
        { id: writer, permissions: '0' },
        { id: reviewer, permissions: '0' },
      ],
    },
    [`/guilds/${guild}/members/${bot}`]: {
      user: { id: bot },
      roles: [writer, reviewer],
    },
  };
  const transport = createDiscordTransport(token, async (url, init) => {
    const request = new URL(url);
    const path = request.pathname.replace(/^\/api\/v10/, '');
    calls.push({
      path,
      query: Object.fromEntries(request.searchParams),
      method: init.method,
      body: init.body ? JSON.parse(init.body) : undefined,
      origin: request.origin,
      auth: new Headers(init.headers).get('Authorization'),
      redirect: init.redirect,
    });
    const result = await handler(path, request, init);
    return result ?? Response.json(setup[path] ?? []);
  });
  t.after(() => transport.close());
  return { transport, calls, setup };
}

test('Discord binds one verified bot to a guild text channel and caches successful checks', async (t) => {
  const { transport, calls } = fixture(t);
  assert.deepEqual(
    await Promise.all([transport.connect(binding), transport.connect(binding)]),
    [bot, bot],
  );
  assert.equal(await transport.latest(binding), '0');
  assert.equal(await transport.connect(binding), bot);
  assert.deepEqual(
    calls.map((call) => call.path).sort(),
    [
      '/applications/@me',
      '/users/@me',
      `/guilds/${guild}`,
      `/guilds/${guild}/members/${bot}`,
      channelPath,
      messages,
    ].sort(),
  );
  assert.ok(
    calls.every(
      ({ method, origin, auth, redirect }) =>
        method === 'GET' &&
        origin === 'https://discord.com' &&
        auth === `Bot ${token}` &&
        redirect === 'error',
    ),
  );
  assert.deepEqual(calls.at(-1).query, { limit: '1' });
});

test('Discord rejects mismatched bindings, missing bot privileges and denied effective permissions', async (t) => {
  const { transport, setup, calls } = fixture(t);
  setup['/users/@me'].bot = false;
  await assert.rejects(transport.connect(binding), /authenticate a bot/);
  setup['/users/@me'].bot = true;
  setup['/applications/@me'].flags = 0;
  await assert.rejects(transport.connect(binding), /Message Content/);
  setup['/applications/@me'].flags = ApplicationFlags.GatewayMessageContent;
  setup[channelPath].type = ChannelType.PublicThread;
  await assert.rejects(transport.connect(binding), /guild text channel/);
  setup[channelPath].type = ChannelType.GuildText;
  setup[channelPath].guild_id = channel;
  await assert.rejects(transport.connect(binding), /guild text channel/);
  setup[channelPath].guild_id = guild;
  setup[channelPath].permission_overwrites.push(
    overwrite(bot, OverwriteType.Member, {
      deny: PermissionFlagsBits.SendMessages,
    }),
  );
  await assert.rejects(transport.connect(binding), /Send Messages permissions/);
  setup[channelPath].permission_overwrites.pop();
  setup[`/guilds/${guild}/members/${bot}`].communication_disabled_until =
    '2999-01-01T00:00:00Z';
  await assert.rejects(transport.connect(binding), /Send Messages permissions/);
  delete setup[`/guilds/${guild}/members/${bot}`].communication_disabled_until;
  assert.equal(await transport.connect(binding), bot);
  await assert.rejects(
    transport.connect({ ...binding, channel_id: '../unsafe' }),
    /Invalid Discord channel binding/,
  );
  assert.ok(calls.every((call) => call.path !== messages));
});

test('Discord pages from the cursor in numeric snowflake order and retains ignored IDs', async (t) => {
  const ids = [
    '999999999999999999',
    '1000000000000000000',
    '1000000000000000001',
    '1000000000000000002',
    '1000000000000000003',
    '1000000000000000004',
  ];
  const { transport, calls } = fixture(t, (path, request) => {
    if (path !== messages) return undefined;
    if (request.searchParams.get('limit') === '1')
      return Response.json([message(ids[0])]);
    if (request.searchParams.get('after') === ids[0])
      return Response.json([
        message(ids[4], {
          content: '',
          attachments: [{ filename: 'ignored' }],
          webhook_id: otherTarget,
          author: { id: author, bot: true },
        }),
        message(ids[3], {
          type: MessageType.ChannelPinnedMessage,
          content: 'ignored @everyone',
          mention_everyone: true,
        }),
        message(ids[2], { content: '  A post\nwith raw spacing.  ' }),
        message(ids[0]),
        message(ids[1]),
        message(ids[1]),
      ]);
    return Response.json([message(ids[5])]);
  });
  const latest = await transport.latest(binding);
  assert.equal(latest, ids[0]);
  const posts = await transport.after(binding, latest);
  assert.deepEqual(
    posts.map(({ id }) => id),
    ids.slice(1, 5),
  );
  assert.deepEqual(posts[1], {
    id: ids[2],
    author,
    text: '  A post\nwith raw spacing.  ',
    at: Date.parse(at),
    mentions: [],
    everyone: false,
    here: false,
    webhook: false,
  });
  assert.equal(posts[2].text, '');
  assert.equal(posts[2].everyone, false);
  assert.equal(posts[3].text, '');
  assert.equal(posts[3].webhook, true);
  assert.equal(posts[3].bot, true);
  assert.equal((await transport.after(binding, posts.at(-1).id))[0].id, ids[5]);
  assert.deepEqual(
    calls.filter(({ path }) => path === messages).map(({ query }) => query),
    [
      { limit: '1' },
      { limit: '100', after: ids[0] },
      { limit: '100', after: ids[4] },
    ],
  );
});

test('Discord mentions require explicit markup outside code and escape sequences as well as metadata', async (t) => {
  const id = '100000000000000100';
  const contents = [
    `reply to \`<@${target}>\` and \\<@${otherTarget}>`,
    `<@${target}> <@!${target}> <@${otherTarget}> @here \`@everyone\``,
    '@everyone \\@here @hereabouts',
    `<@${target}> @here @everyone`,
    `\`\`\`md\n<@${target}> @here\n\`\`\`\n@everyone`,
  ];
  const { transport, calls } = fixture(t, (path) =>
    path === messages
      ? Response.json(
          contents.map((content, index) =>
            message(String(BigInt(id) + BigInt(index)), {
              content,
              type: MessageType.Reply,
              mentions: index === 3 ? [] : [{ id: target }],
              mention_everyone: index !== 3,
              referenced_message: { author: { id: target } },
            }),
          ),
        )
      : undefined,
  );
  const posts = await transport.after(binding, '0');
  assert.deepEqual(
    posts.map((post) => post.text),
    contents,
  );
  assert.deepEqual(
    posts.map(({ mentions, everyone, here }) => [mentions, everyone, here]),
    [
      [[], false, false],
      [[target], false, true],
      [[], true, false],
      [[], false, false],
      [[], true, false],
    ],
  );
  assert.equal(calls.at(-1).query.after, '0');
});

test('Discord history preserves raw text and recognizes only an unknown-message 404 as deleted', async (t) => {
  const id = '100000000000000100';
  const raw = `  raw <@${target}>\n`;
  let response = () => Response.json(message(id, { content: raw }));
  const { transport } = fixture(t, (path) =>
    path === `${messages}/${id}` ? response() : undefined,
  );
  assert.equal((await transport.get(binding, id)).text, raw);
  response = () =>
    Response.json({ code: 10008, message: token }, { status: 404 });
  assert.equal(await transport.get(binding, id), undefined);
  response = () =>
    Response.json({ code: 10003, message: token }, { status: 404 });
  await assert.rejects(transport.get(binding, id), {
    message: 'Discord message retrieval failed (HTTP 404)',
  });
  response = () =>
    Response.json({ code: 50001, message: token }, { status: 403 });
  await assert.rejects(transport.get(binding, id), {
    message: 'Discord message retrieval failed (HTTP 403)',
  });
  response = () => Response.json(message(target));
  await assert.rejects(transport.get(binding, id), /invalid response/);
  response = () => Response.json(message(id, { channel_id: target }));
  await assert.rejects(transport.get(binding, id), /invalid response/);
  response = () => Response.json(message(id, { guild_id: target }));
  await assert.rejects(transport.get(binding, id), /invalid response/);
});

test('Discord sends a nonce with all pings disabled and validates publishing responses', async (t) => {
  const id = '100000000000000101';
  const text = `[blair] <@${target}> @everyone @here`;
  const nonce = 'room-message-part-1';
  let response = { author: { id: bot }, nonce };
  const { transport, calls } = fixture(t, (path, request, init) =>
    path === messages && init.method === 'POST'
      ? Response.json(message(id, { content: text, ...response }))
      : undefined,
  );
  assert.equal(await transport.send(binding, text, nonce), id);
  assert.deepEqual(calls.at(-1).body, {
    content: text,
    nonce,
    enforce_nonce: true,
    allowed_mentions: { parse: [], users: [], roles: [], replied_user: false },
  });
  response = { author: { id: bot }, channel_id: target, nonce };
  await assert.rejects(
    transport.send(binding, text, nonce),
    /invalid response/,
  );
  response = { author: { id: target }, nonce };
  await assert.rejects(
    transport.send(binding, text, nonce),
    /invalid response/,
  );
  response = { author: { id: bot }, nonce: 'wrong' };
  await assert.rejects(
    transport.send(binding, text, nonce),
    /invalid response/,
  );
  response = { author: { id: bot }, nonce, content: 'edited' };
  assert.equal(await transport.send(binding, text, nonce), id);
  response = { author: { id: bot }, content: 'edited' };
  await assert.rejects(
    transport.send(binding, text, nonce),
    /invalid response/,
  );
  response = { author: { id: bot } };
  assert.equal(await transport.send(binding, text, nonce), id);
  response = { author: { id: bot }, webhook_id: author, nonce };
  await assert.rejects(
    transport.send(binding, text, nonce),
    /invalid response/,
  );
  await assert.rejects(
    transport.send(binding, text, 'a'.repeat(26)),
    /Invalid Discord message nonce/,
  );
  assert.equal(calls.filter((call) => call.method === 'POST').length, 8);
});

test('Discord exposes sanitized HTTP and rate limit errors without retrying ambiguous sends', async (t) => {
  let failure = () => Response.json({ message: token }, { status: 503 });
  const { transport, calls } = fixture(t, (path, request, init) =>
    path === messages && init.method === 'POST' ? failure() : undefined,
  );
  await assert.rejects(transport.send(binding, 'sensitive message', 'nonce'), {
    message: 'Discord publication failed (HTTP 503)',
  });
  failure = () => {
    throw new Error(`request diagnostic including ${token}`);
  };
  await assert.rejects(transport.send(binding, 'sensitive message', 'nonce'), {
    message: 'Discord publication failed',
  });
  failure = () =>
    Response.json(
      { message: token, retry_after: 10 },
      { status: 429, headers: { 'Retry-After': '10' } },
    );
  await assert.rejects(transport.send(binding, 'sensitive message', 'nonce'), {
    message: 'Discord publication is rate limited',
  });
  assert.equal(calls.filter((call) => call.method === 'POST').length, 3);
});

test('Discord close aborts a read and prevents further calls', async (t) => {
  let started;
  const requesting = new Promise((resolve) => {
    started = resolve;
  });
  const { transport, calls } = fixture(t, (path, request, { signal }) => {
    if (path !== messages) return undefined;
    started();
    return new Promise((resolve, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), {
        once: true,
      }),
    );
  });
  const pending = transport.latest(binding);
  const rejected = assert.rejects(pending, /Discord transport is closed/);
  await requesting;
  await transport.close();
  await rejected;
  await assert.rejects(
    transport.latest(binding),
    /Discord transport is closed/,
  );
  assert.equal(calls.filter(({ path }) => path === messages).length, 1);
});

test('Discord classifies refusals, preserves 429 delays and keeps ambiguous errors separate', async (t) => {
  const {
    RoomRateLimit,
    RoomRefusal,
    RoomDeleted,
    RoomAccessDenied,
  } = require('../dist/platform/outer');
  let failure;
  const { transport } = fixture(t, (path) =>
    path.startsWith(messages) ? failure() : undefined,
  );
  for (const status of [400, 403, 503]) {
    failure = () => Response.json({ message: token }, { status });
    await assert.rejects(
      transport.send(binding, 'message', 'nonce'),
      (error) =>
        error instanceof RoomRefusal === (status !== 503) &&
        !error.message.includes(token),
    );
  }
  for (const [code, status, kind] of [
    [10003, 404, RoomDeleted],
    [10004, 404, RoomDeleted],
    [50001, 403, RoomAccessDenied],
  ]) {
    failure = () => Response.json({ code, message: token }, { status });
    await assert.rejects(transport.get(binding, '12345'), kind);
  }
  failure = () => Response.json({ retry_after: 3.5 }, { status: 429 });
  await assert.rejects(
    transport.send(binding, 'message', 'nonce'),
    (error) => error instanceof RoomRateLimit && error.retryAfterMs >= 3500,
  );
});

test('a Discord history batch returns only requested IDs and isolates malformed entries', async (t) => {
  const good = '100000000000000100';
  const bad = '100000000000000099';
  const { transport, calls } = fixture(t, (path) =>
    path === messages
      ? Response.json([
          message(good, { nonce: 'exact' }),
          message(bad, { channel_id: '303' }),
          message('100000000000000098', { content: 'other audience' }),
        ])
      : undefined,
  );
  const batch = await transport.getPage(binding, [bad, good]);
  assert.equal(batch.get(good).nonce, 'exact');
  assert.ok(batch.get(bad) instanceof Error);
  assert.equal(batch.size, 2);
  assert.deepEqual(calls.at(-1).query, {
    limit: '100',
    before: '100000000000000101',
  });
  assert.equal(calls.filter((call) => call.path === messages).length, 1);
});
