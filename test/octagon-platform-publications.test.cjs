const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { RoomOutbox } = require('../dist/platform/publications');

const sender = 'alice';
const room = 'work';
const prefix = '@alice: ';
const joiner = '\u2060';

function settings() {
  return {
    participants: { [sender]: {} },
    rooms: {
      [room]: {
        members: [sender],
        visibility: 'public',
        transport: { type: 'discord', guild_id: '1', channel_id: '2' },
      },
    },
  };
}

function open(t, config = settings(), path = ':memory:') {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY, sender TEXT NOT NULL, body_json TEXT NOT NULL) STRICT;
  `);
  const outbox = new RoomOutbox(db, config);
  let closed = false;
  const close = () => {
    if (closed) return;
    db.close();
    closed = true;
  };
  t.after(close);
  return {
    db,
    outbox,
    config,
    close,
    enqueue(id, text) {
      const json = JSON.stringify(text);
      db.exec('BEGIN');
      db.prepare('INSERT INTO messages VALUES (?, ?, ?)').run(id, sender, json);
      outbox.enqueue(id, room, sender, json);
      db.exec('COMMIT');
    },
    body(id) {
      return db.prepare('SELECT body_json FROM messages WHERE id = ?').get(id)
        .body_json;
    },
  };
}

function mockTransport() {
  return {
    account: 'bot',
    connections: 0,
    sends: [],
    gets: [],
    posts: new Map(),
    async connect() {
      this.connections++;
      return this.account;
    },
    async send(binding, text, nonce) {
      this.sends.push({ binding, text, nonce });
      const id = String(this.sends.length + 100);
      this.posts.set(id, {
        id,
        author: this.account,
        text: text.trim(),
        webhook: false,
      });
      return id;
    },
    async get(binding, id) {
      this.gets.push({ binding, id });
      return this.posts.get(id);
    },
  };
}

test('ordered parts preserve Unicode and whitespace, and full confirmation erases local text', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'octagon-publications-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'platform.db');
  const { db, outbox, enqueue, body, close } = open(t, settings(), path);
  const secret = 'unique local publication body';
  const first = ` ${secret}${'x'.repeat(1986 - secret.length)}${joiner} \n`;
  const second = `😀 a user-supplied joiner${joiner}`;
  const text = first + second;
  enqueue(1, text);

  const transport = mockTransport();
  assert.equal(await outbox.read(1, transport), text);
  assert.equal(await outbox.read(999, transport), undefined);
  assert.deepEqual(transport.gets, []);

  const send = transport.send.bind(transport);
  transport.send = async (...args) => {
    assert.equal(body(1), JSON.stringify(text));
    return send(...args);
  };
  await outbox.flush(room, transport);
  assert.equal(transport.connections, 1);
  assert.deepEqual(
    transport.sends.map(({ text }) => text),
    [prefix + first + joiner, prefix + second],
  );
  assert.ok(
    transport.sends.every(
      ({ text, nonce }) => text.length <= 2000 && nonce.length <= 25,
    ),
  );
  assert.equal(new Set(transport.sends.map(({ nonce }) => nonce)).size, 2);
  assert.equal(body(1), 'null');
  assert.equal(outbox.matches(1, JSON.stringify(text)), true);
  assert.equal(outbox.matches(1, JSON.stringify(text + '?')), false);
  assert.equal(await outbox.read(1, transport), text);
  assert.equal(transport.connections, 1);
  assert.deepEqual(
    transport.gets.map(({ id }) => id),
    ['101', '102'],
  );

  transport.posts.get('101').text = prefix + 'Edited';
  assert.equal(await outbox.read(1, transport), 'Edited' + second);
  transport.posts.delete('102');
  assert.equal(await outbox.read(1, transport), '[Message unavailable]');
  transport.get = async () => {
    throw new Error(secret);
  };
  await assert.rejects(outbox.read(1, transport), {
    message: 'Message is unavailable',
  });

  for (const table of ['room_publications', 'room_publication_parts']) {
    assert.ok(
      !JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all()).includes(
        secret,
      ),
    );
  }
  close();
  assert.ok(!readFileSync(path).includes(Buffer.from(secret)));
});

test('restart quarantines a claimed part, and confirmation verifies exact text and publishing identity', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'octagon-publications-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'platform.db');
  const original = open(t, settings(), path);
  const text = 'body muted during operator review';
  original.enqueue(1, text);
  original.enqueue(2, 'next message');

  const transport = mockTransport();
  const { promise: claimed, resolve: onClaim } = Promise.withResolvers();
  const send = transport.send.bind(transport);
  transport.send = async (...args) => {
    await send(...args);
    onClaim();
    // Simulate a process dying after the remote post, before recording its ID.
    return new Promise(() => {});
  };
  void original.outbox.flush(room, transport);
  await claimed;
  original.close();
  transport.send = send;

  const { outbox, body } = open(t, settings(), path);
  const [entry] = outbox.review();
  assert.deepEqual(
    { ...entry },
    {
      partId: 1,
      messageId: 1,
      room,
      part: 1,
      state: 'uncertain',
      reason: 'interrupted',
    },
  );
  assert.equal(await outbox.read(1, transport), text);
  await outbox.flush(room, transport);
  assert.equal(transport.sends.length, 1);

  const post = transport.posts.get('101');
  transport.account = 'new-bot';
  assert.equal(await outbox.confirm(entry.partId, post.id, transport), false);
  transport.account = 'bot';
  post.author = 'other-account';
  assert.equal(await outbox.confirm(entry.partId, post.id, transport), false);
  post.author = 'bot';
  post.webhook = true;
  assert.equal(await outbox.confirm(entry.partId, post.id, transport), false);
  post.webhook = false;
  post.text += '?';
  assert.equal(await outbox.confirm(entry.partId, post.id, transport), false);
  assert.equal(body(1), JSON.stringify(text));
  post.text = prefix + text;

  assert.equal(await outbox.confirm(entry.partId, post.id, transport), true);
  assert.equal(outbox.retry(entry.partId), false);
  assert.deepEqual(outbox.review(), []);
  assert.equal(body(1), 'null');
  await outbox.flush(room, transport);
  assert.equal(transport.sends.length, 2);
  assert.equal(await outbox.read(2, transport), 'next message');
});

test('an ambiguous attempt blocks the room, an explicit retry reuses its nonce, and remote IDs stay unique', async (t) => {
  const { outbox, enqueue, body } = open(t);
  enqueue(1, 'same body');
  enqueue(2, 'same body');
  enqueue(3, 'last body');
  const transport = mockTransport();
  const send = transport.send.bind(transport);
  transport.send = async (...args) => {
    if (transport.sends.length === 1) {
      transport.sends.push({ text: args[1], nonce: args[2] });
      throw new Error('The same body could be echoed in an HTTP error');
    }
    return send(...args);
  };

  await outbox.flush(room, transport);
  const [entry] = outbox.review();
  assert.equal(entry.reason, 'send_unconfirmed');
  assert.equal(entry.messageId, 2);
  assert.equal(await outbox.confirm(entry.partId, '101', transport), false);
  await outbox.flush(room, transport);
  assert.equal(transport.sends.length, 2);
  assert.equal(body(2), '"same body"');
  assert.equal(outbox.retry(entry.partId), true);
  assert.equal(outbox.retry(entry.partId), false);
  await outbox.flush(room, transport);
  assert.equal(transport.sends[1].nonce, transport.sends[2].nonce);
  assert.equal(transport.sends[3].text, prefix + 'last body');
  assert.equal(await outbox.read(2, transport), 'same body');
  assert.deepEqual(outbox.review(), []);
});

test('a failed local cleanup rolls back confirmation and quarantines the remote post for review', async (t) => {
  const { db, outbox, enqueue, body } = open(t);
  enqueue(1, 'sent before local failure');
  const transport = mockTransport();
  db.exec(`
    CREATE TRIGGER reject_cleanup BEFORE UPDATE OF body_json ON messages
    BEGIN SELECT RAISE(ABORT, 'test cleanup failure'); END;
  `);
  await outbox.flush(room, transport);
  const [entry] = outbox.review();
  assert.equal(entry.reason, 'local_confirmation_failed');
  assert.equal(body(1), '"sent before local failure"');

  db.exec('DROP TRIGGER reject_cleanup');
  assert.equal(await outbox.confirm(entry.partId, '101', transport), true);
  assert.equal(body(1), 'null');
  assert.equal(transport.sends.length, 1);
});

test('a restarted queue checks saved binding and sender before connecting', async (t) => {
  const cases = [
    [
      'guild change',
      (config) => {
        config.rooms[room].transport.guild_id = '3';
      },
      'binding_changed',
    ],
    [
      'channel change',
      (config) => {
        config.rooms[room].transport.channel_id = '3';
      },
      'binding_changed',
    ],
    [
      'membership removal',
      (config) => {
        config.rooms[room].members = [];
      },
      'sender_unavailable',
    ],
    [
      'participant removal',
      (config) => {
        delete config.participants[sender];
      },
      'sender_unavailable',
    ],
  ];
  for (const [name, change, reason] of cases) {
    await t.test(name, async (t) => {
      const { db, config, enqueue } = open(t);
      enqueue(1, 'queued text');
      change(config);
      const restarted = new RoomOutbox(db, config);
      const transport = mockTransport();
      await restarted.flush(room, transport);
      const [entry] = restarted.review();
      assert.equal(entry.reason, reason);
      assert.equal(entry.state, 'failed');
      assert.deepEqual(transport.sends, []);
      assert.equal(transport.connections, 0);
      if (reason === 'binding_changed')
        assert.equal(
          await restarted.read(1, transport),
          '[Message unavailable]',
        );
    });
  }
});

test('aborting a flush preserves unstarted parts and records the result of a send already in progress', async (t) => {
  const { outbox, enqueue, body } = open(t);
  enqueue(1, 'x'.repeat(4000));
  const transport = mockTransport();
  const connect = transport.connect.bind(transport);
  const beforeClaim = new AbortController();
  transport.connect = async () => {
    beforeClaim.abort();
    return connect();
  };
  await outbox.flush(room, transport, beforeClaim.signal);
  assert.deepEqual(transport.sends, []);

  const duringSend = new AbortController();
  const send = transport.send.bind(transport);
  transport.connect = connect;
  transport.send = async (...args) => {
    duringSend.abort();
    return send(...args);
  };
  await outbox.flush(room, transport, duringSend.signal);
  assert.equal(transport.sends.length, 1);
  assert.deepEqual(outbox.review(), []);
  assert.notEqual(body(1), 'null');

  transport.send = send;
  await outbox.flush(room, transport);
  assert.equal(transport.sends.length, 3);
  assert.equal(body(1), 'null');
});
