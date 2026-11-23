const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Events } = require('discord.js');
const { OctagonIngestion } = require('../dist/octagon/ingestion');
const {
  connectOctagonDiscord,
  createDiscordClient,
} = require('../dist/octagon/discord');
const { OctagonRoom } = require('../dist/octagon/runtime');
const {
  config,
  fixture,
  message,
  finish,
  transports,
} = require('./helpers/octagon.cjs');
const {
  clients,
  discordMessage,
  tick,
  gate,
} = require('./helpers/octagon-discord.cjs');

test('fresh intake waits for a new room message and ignores DMs, other rooms and initial edits', async (t) => {
  const f = fixture(t, config(1));
  const intake = new OctagonIngestion(f.store, {
    fetch() {
      throw Error('no history before first message');
    },
  });
  try {
    intake.edit(message('99'));
    intake.create(message('99', 'DM', { isDM: true }));
    intake.create(message('99', 'other room', { channelId: '801' }));
    await Promise.all([intake.ready(), intake.ready()]);
    assert.equal(f.store.room().boundary, null);
    assert.equal(f.store.room().recovering, false);
    intake.create(message('100'));
    assert.equal(f.store.room().boundary, '100');
    assert.equal(f.store.counts('host').pending, 1);
  } finally {
    await intake.stop();
  }
});

test('new agent boundary is chosen oldest-first across descending pages and overlapping live events', async (t) => {
  const c = config(1),
    f = fixture(t, c);
  f.store.observe(message('100'));
  c.agents.guest = config(2).agents.guest;
  c.response.queue.initial_order.push('guest');
  f.reopen();
  const pause = gate();
  const intake = new OctagonIngestion(f.store, {
    async fetch(before) {
      if (!before) {
        await pause.promise;
        return [message('250'), message('240')];
      }
      if (before === '240') return [message('180'), message('150')];
      return [message('100')];
    },
  });
  try {
    const recovery = intake.ready();
    intake.create(message('300', 'live during catch-up'));
    assert.equal(f.store.agent('guest').start_message_id, null);
    pause.resolve();
    await recovery;
    assert.equal(f.store.agent('guest').start_message_id, '150');
    assert.deepEqual(
      f.store.pending('guest').map((m) => m.id),
      ['150', '180', '240', '250', '300'],
    );
    assert.equal(f.store.room().cursor, '250');
  } finally {
    await intake.stop();
  }
});

test('failed history page remains durable and gated; restart finishes a newcomer boundary without skipped pages', async (t) => {
  const c = config(1),
    f = fixture(t, c);
  f.store.observe(message('100'));
  c.agents.guest = config(2).agents.guest;
  c.response.queue.initial_order.push('guest');
  f.reopen();
  const first = new OctagonIngestion(f.store, {
    async fetch(before) {
      if (!before) return [message('250'), message('240')];
      throw Error('network');
    },
  });
  await assert.rejects(first.ready(), /network/);
  await first.stop();
  f.reopen();
  assert.equal(f.store.agent('guest').start_message_id, null);
  assert.equal(f.store.room().recovering, true);
  const second = new OctagonIngestion(f.store, {
    async fetch(before) {
      return before
        ? [message('180'), message('100')]
        : [message('250'), message('240')];
    },
  });
  try {
    await second.ready();
    assert.equal(f.store.agent('guest').start_message_id, '180');
    assert.deepEqual(
      f.store.pending('guest').map((m) => m.id),
      ['180', '240', '250'],
    );
  } finally {
    await second.stop();
  }
});

test('disconnect invalidates stale history and reconnect takes a fresh upper boundary', async (t) => {
  const f = fixture(t, config(1));
  f.store.observe(message('100'));
  const pause = gate();
  let calls = 0;
  const intake = new OctagonIngestion(f.store, {
    async fetch() {
      if (++calls === 1) {
        await pause.promise;
        return [message('999'), message('100')];
      }
      return [message('120'), message('110'), message('100')];
    },
  });
  try {
    const first = intake.ready();
    await tick();
    intake.disconnect();
    const second = intake.ready();
    pause.resolve();
    await Promise.all([first, second]);
    assert.deepEqual(
      f.store.pending('host').map((m) => m.id),
      ['100', '110', '120'],
    );
    assert.equal(f.store.room().cursor, '120');
  } finally {
    await intake.stop();
  }
});

test('history rejects wrong-room or stalled pages and does not move the cursor backwards after deletion', async (t) => {
  const f = fixture(t, config(1));
  f.store.observe(message('100'));
  const intake = new OctagonIngestion(f.store, {
    async fetch() {
      return [message('200')];
    },
  });
  await assert.rejects(intake.ready(), /pagination/);
  assert.equal(f.store.room().cursor, null);
  await intake.stop();
  f.store.completeRecovery('200');
  const empty = new OctagonIngestion(f.store, {
    async fetch() {
      return [];
    },
  });
  await empty.ready();
  assert.equal(f.store.room().cursor, '200');
  await empty.stop();
  const wrong = new OctagonIngestion(f.store, {
    async fetch() {
      return [message('201', '', { channelId: '801' })];
    },
  });
  await assert.rejects(wrong.ready(), /Invalid/);
  await wrong.stop();
});

async function start(adapter) {
  await Promise.all(
    Object.values(adapter.clients).map((c) => c.login('fake-token')),
  );
  await adapter.whenReady;
}

test('all bot identities validate before delivery; only the shared reader ingests gateway copies', async (t) => {
  const f = fixture(t, config(2)),
    bots = clients(f.c);
  const hold = gate(),
    fetch = bots.guest.channels.fetch;
  bots.guest.channels.fetch = async () => {
    await hold.promise;
    return fetch();
  };
  const adapter = connectOctagonDiscord(f.store, () => {}, {
    clients: bots,
    clock: f.clock,
  });
  try {
    const startup = start(adapter);
    await tick();
    assert.equal(f.store.room().recovering, true);
    assert.equal(adapter.available('host'), false);
    hold.resolve();
    await startup;
    assert.equal(f.store.room().recovering, false);
    for (const bot of Object.values(bots))
      bot.emit(Events.MessageCreate, discordMessage());
    bots.host.emit(
      Events.MessageCreate,
      discordMessage('101', { channelId: '801' }),
    );
    assert.equal(f.store.counts('host').cached, 1);
    assert.equal(f.store.pending('host')[0].speaker, 'Room Name');
    assert.equal(f.store.cycle('host').revision, 1);
    assert.equal(f.store.room().roomLabel, 'the-bar');
    bots.host.emit(Events.ChannelUpdate, {}, { id: '801', name: 'other' });
    assert.equal(f.store.room().roomLabel, 'the-bar');
    bots.host.emit(
      Events.ChannelUpdate,
      {},
      { id: '800', name: 'now-playing', topic: 'Track: "Blue"\nArtist' },
    );
    assert.equal(f.store.room().roomLabel, 'now-playing');
    assert.equal(f.store.cycle('host').revision, 1);
    f.clock.advance(f.store.cycle('host').due - f.clock.now());
    const batch = f.store.prepare('host');
    assert.equal(
      batch.payload.split('\n')[1],
      '800 #now-playing ' + JSON.stringify('Track: "Blue" Artist'),
    );
    bots.host.emit(Events.ChannelUpdate, {}, { id: '800', name: 'next-song' });
    assert.equal(f.store.prepare('host').payload, batch.payload);
    assert.equal(f.store.room().roomTopic, undefined);
  } finally {
    await adapter.stop();
  }
});

for (const problem of ['identity', 'permissions'])
  test(`Discord ${problem} failure leaves native generation gated and reports no private error body`, async (t) => {
    const f = fixture(t, config(2)),
      bots = clients(f.c),
      logs = [];
    if (problem === 'identity') bots.guest.user.id = '999';
    else bots.guest.permissions = false;
    let fatals = 0;
    const adapter = connectOctagonDiscord(f.store, () => {}, {
      clients: bots,
      clock: f.clock,
      log: (...args) => logs.push(args),
      onFatal: () => fatals++,
    });
    try {
      await assert.rejects(start(adapter), /startup or ingestion failed/);
      assert.equal(fatals, 1);
      assert.equal(f.store.room().recovering, true);
      assert.equal(adapter.available('host'), false);
      assert.ok(!JSON.stringify(logs).includes('fake-token'));
    } finally {
      await adapter.stop();
    }
  });

test('posting-bot disconnect pauses only its agent; reader reconnect gates shared catch-up', async (t) => {
  const f = fixture(t, config(2)),
    bots = clients(f.c),
    apis = transports(f.c, f.clock);
  let room;
  const adapter = connectOctagonDiscord(f.store, () => room?.wake(), {
    clients: bots,
    clock: f.clock,
  });
  for (const id of Object.keys(apis))
    apis[id].available = () => adapter.available(id);
  room = new OctagonRoom(f.store, apis, f.clock);
  try {
    await start(adapter);
    bots.guest.online = false;
    bots.guest.emit(Events.ShardDisconnect, { code: 1001 });
    bots.host.emit(Events.MessageCreate, discordMessage());
    await room.settled();
    f.clock.advance(5000);
    await room.settled();
    assert.equal(apis.host.agent.calls.length, 1);
    assert.equal(apis.guest.agent.calls.length, 0);
    bots.guest.online = true;
    bots.guest.emit(Events.ShardResume);
    await tick();
    await room.settled();
    assert.equal(apis.guest.agent.calls.length, 1);
    bots.host.online = false;
    bots.host.emit(Events.ShardDisconnect, { code: 1001 });
    assert.equal(f.store.room().recovering, true);
    bots.host.history = [discordMessage('101'), discordMessage('100')];
    bots.host.online = true;
    bots.host.emit(Events.ShardResume);
    await tick();
    await tick();
    assert.equal(f.store.room().cursor, '101');
    assert.equal(f.store.room().recovering, false);
    assert.equal(bots.guest.fetches.length, 0);
  } finally {
    await Promise.all([adapter.stop(), room.stop()]);
  }
});

test('partial edits gate delivery across retries and deleted messages remain excluded', async (t) => {
  const f = fixture(t, config(1)),
    bots = clients(f.c);
  const adapter = connectOctagonDiscord(f.store, () => {}, {
    clients: bots,
    clock: f.clock,
  });
  try {
    await start(adapter);
    bots.host.emit(Events.MessageCreate, discordMessage());
    let calls = 0;
    const partial = {
      ...discordMessage(),
      partial: true,
      fetch: async () => {
        if (++calls === 1) throw Error('private REST error');
        return discordMessage('100', { content: 'edited', editedTimestamp: 1 });
      },
    };
    bots.host.emit(Events.MessageUpdate, {}, partial);
    await tick();
    assert.equal(f.store.room().recovering, true);
    f.clock.advance(f.c.delivery.retry_max_ms);
    await tick();
    await tick();
    assert.equal(f.store.room().recovering, false);
    assert.equal(f.store.pending('host')[0].content, 'edited');
    bots.host.emit(
      Events.MessageUpdate,
      {},
      {
        ...partial,
        fetch: async () => {
          throw { code: 10008 };
        },
      },
    );
    await tick();
    await tick();
    assert.equal(f.store.counts('host').pending, 0);
  } finally {
    await adapter.stop();
  }
});

test('real Discord posting persists HTTP receipts without nonce and exposes each reply only to peers', async (t) => {
  const f = fixture(t, config(2)),
    bots = clients(f.c);
  const adapter = connectOctagonDiscord(f.store, () => {}, {
    clients: bots,
    clock: f.clock,
  });
  try {
    await start(adapter);
    f.store.observe(message());
    const batch = finish(f, 'host', 'Hello <@200> @everyone'),
      chunk = f.store.nextChunk(batch.id);
    f.store.begin('chunks', chunk.id);
    bots.host.onPost = async () =>
      discordMessage('200', {
        content: chunk.content,
        author: { id: '900', username: 'Host' },
        nonce: undefined,
      });
    assert.deepEqual(await adapter.posting.host.post('800', chunk), {
      messageId: '200',
    });
    assert.equal(f.store.discordReceipt(chunk.nonce), '200');
    assert.equal(f.store.counts('host').pending, 0);
    assert.equal(f.store.counts('guest').pending, 2);
    assert.equal(bots.host.posts[0].enforceNonce, true);
    assert.deepEqual(bots.host.posts[0].allowedMentions, {
      parse: [],
      users: ['200'],
      replied_user: false,
    });
    await assert.rejects(adapter.posting.host.post('801', chunk), /outside/);
  } finally {
    await adapter.stop();
  }
});

test('lost Discord acknowledgement reconciles exact nonce/author/content without another post', async (t) => {
  const f = fixture(t, config(1)),
    bots = clients(f.c);
  let adapter = connectOctagonDiscord(f.store, () => {}, {
    clients: bots,
    clock: f.clock,
  });
  await start(adapter);
  f.store.observe(message());
  const batch = finish(f, 'host', 'Saved reply'),
    chunk = f.store.nextChunk(batch.id);
  f.store.begin('chunks', chunk.id);
  bots.host.onPost = async () => {
    throw Error('accepted then timeout');
  };
  await assert.rejects(adapter.posting.host.post('800', chunk), /unknown/);
  await adapter.stop();
  f.reopen();
  bots.host.online = true;
  adapter = connectOctagonDiscord(f.store, () => {}, {
    clients: bots,
    clock: f.clock,
  });
  try {
    const row = discordMessage('200', {
      author: { id: '900', username: 'Host' },
      content: chunk.content,
      nonce: chunk.nonce,
    });
    bots.host.history = [{ ...row, nonce: undefined }];
    assert.deepEqual(await adapter.posting.host.reconcile('800', chunk), {
      status: 'unknown',
    });
    bots.host.history = [row];
    assert.deepEqual(await adapter.posting.host.reconcile('800', chunk), {
      status: 'found',
      result: { messageId: '200' },
    });
    assert.equal(bots.host.posts.length, 1);
    assert.equal(f.store.discordReceipt(chunk.nonce), '200');
  } finally {
    await adapter.stop();
  }
});

test('Discord clients disable hidden post retries and ingestion removes listeners on shutdown', async (t) => {
  const real = createDiscordClient();
  assert.equal(real.options.rest.retries, 0);
  assert.equal(real.options.rest.timeout, 30000);
  await real.destroy();
  const f = fixture(t, config(1)),
    bots = clients(f.c);
  const adapter = connectOctagonDiscord(f.store, () => {}, {
    clients: bots,
    clock: f.clock,
  });
  await start(adapter);
  await adapter.stop();
  assert.equal(bots.host.listenerCount(Events.MessageCreate), 0);
  assert.equal(bots.host.destroyed, true);
  bots.host.emit(Events.MessageCreate, discordMessage());
  assert.equal(f.store.room().boundary, null);
});
