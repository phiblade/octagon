const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { parse } = require('yaml');
const { PermanentFailure } = require('../dist/native/types');
const {
  agentParticipant,
  directConversation,
  humanParticipant,
} = require('../dist/octagon/hub');
const { ConversationStore } = require('../dist/octagon/store');
const { config, fixture, message, ready } = require('./helpers/octagon.cjs');

test('first agent turn carries one durable Octagon system message', (t) => {
  const f = fixture(t, config(), undefined, { bootstrap: true });
  f.store.observe(message('100', 'First request'));
  const first = ready(f);
  const envelope = parse(first.payload);
  assert.equal(envelope.system.source, 'octagon:bootstrap:host');
  assert.match(envelope.system.text, /^You are a generalist/);
  assert.match(envelope.system.text, /actions list/);
  assert.equal(envelope.messages[0].text, 'First request');

  f.reopen();
  assert.equal(f.store.prepare('host').payload, first.payload);
  f.store.begin('batches', first.id);
  f.store.confirmAgent(first.id, { text: 'actions: []' });
  f.store.observe(message('101', 'Second request'));
  assert.equal(parse(ready(f).payload).system, undefined);
});

test('DM store accepts only its allowlisted conversation and freezes prepared input', (t) => {
  const f = fixture(t);
  assert.equal(
    f.store.observe(
      message('100', 'other conversation', {
        conversation_id: 'test:direct:host:other',
      }),
    ),
    'ignored',
  );
  assert.equal(
    f.store.observe(
      message('101', 'stranger', {
        author: humanParticipant('test', '201', 'Stranger'),
      }),
    ),
    'ignored',
  );
  assert.equal(f.store.observe(message('102', 'private')), 'created');
  f.store.setConversationLabel('alice');
  const batch = ready(f);
  assert.deepEqual(parse(batch.payload), {
    batch: batch.id,
    source: { type: 'dm', id: 'test:direct:host:200', name: 'alice' },
    allowed: [],
    messages: [
      {
        at: '1970-01-01 00:00Z',
        from: 'Human',
        text: 'private',
      },
    ],
  });
  f.store.begin('batches', batch.id);
  f.store.observe(message('102', 'edited', { revision: 1 }));
  assert.equal(f.store.prepare('host').payload, batch.payload);
});

test('reply publishes while note and ignore complete without Discord output', (t) => {
  const run = (id, response) => {
    const f = fixture(t);
    f.store.observe(message(id, 'private'));
    const batch = ready(f);
    f.store.begin('batches', batch.id);
    f.store.confirmAgent(batch.id, { text: response });
    return { f, batch };
  };

  const reply = run('100', 'action: reply\ntext: Hello privately.\n');
  assert.equal(
    reply.f.store.nextPublication(reply.batch.id).content,
    'Hello privately.',
  );

  const note = run('101', 'action: note\ntext: Remember the lantern.\n');
  assert.equal(note.f.store.nextPublication(note.batch.id), undefined);
  assert.equal(
    note.f.store.privateNotes('host')[0].text,
    'Remember the lantern.',
  );

  const ignore = run('102', 'action: ignore\n');
  assert.equal(ignore.f.store.nextPublication(ignore.batch.id), undefined);
  assert.equal(ignore.f.store.exchange(ignore.batch.id).complete, true);
});

test('one provider result atomically prepares ordered replies, agent messages, and notes', (t) => {
  const c = config(2);
  const f = fixture(t, c);
  f.store.observe(message('110', 'Coordinate the work.'));
  const batch = ready(f, 'host');
  f.store.begin('batches', batch.id);
  f.store.confirmAgent(batch.id, {
    text: `actions:
  - action: reply
    text: Starting now.
  - action: message
    to: '@guest'
    text: Please inspect issue 42.
  - action: note
    text: Follow up tomorrow.
  - action: reply
    text: Delegation sent.
`,
  });

  assert.deepEqual(f.store.exchange(batch.id).response_actions, [
    'reply',
    'message:@guest',
    'note',
    'reply',
  ]);
  assert.equal(f.store.privateNotes('host')[0].text, 'Follow up tomorrow.');
  const first = f.store.nextPublication(batch.id);
  assert.equal(first.position, 0);
  assert.equal(first.content, 'Starting now.');
  assert.equal(first.destination, undefined);
  f.store.confirmPublication(first.id, 'reply-1');
  const second = f.store.nextPublication(batch.id);
  assert.equal(second.position, 1);
  assert.equal(second.content, 'Please inspect issue 42.');
  assert.deepEqual(second.destination, { type: 'agent', agent: 'guest' });
  f.store.confirmPublication(second.id, 'agent-1');
  const third = f.store.nextPublication(batch.id);
  assert.equal(third.position, 2);
  assert.equal(third.content, 'Delegation sent.');
  f.store.confirmPublication(third.id, 'reply-2');
  assert.equal(f.store.exchange(batch.id).complete, true);
});

test('expected cross-conversation echoes are already known to their author', (t) => {
  const f = fixture(t);
  f.store.expectOwnMessage('targeted-nonce', 'host');
  assert.equal(
    f.store.observe(
      message('115', 'Outbound update.', {
        author: agentParticipant('host'),
        nonce: 'targeted-nonce',
      }),
    ),
    'created',
  );
  assert.equal(f.store.counts('host').pending, 0);
  assert.equal(f.store.nextDue('host'), null);
});

test('human message targets become durable user publications', (t) => {
  const f = fixture(t, config(), undefined, {
    messageRecipients: () => ['@200'],
    resolveMessageTarget: (_from, to) =>
      to === '@200'
        ? { type: 'user', protocol: 'discord', user: to.slice(1) }
        : undefined,
  });
  f.store.observe(message('114', 'Send me a separate update.'));
  const batch = ready(f, 'host');
  assert.deepEqual(parse(batch.payload).allowed, ['@200']);
  f.store.begin('batches', batch.id);
  f.store.confirmAgent(batch.id, {
    text: `actions:
  - action: message
    to: '@200'
    text: Separate update.
`,
  });

  assert.deepEqual(f.store.nextPublication(batch.id).destination, {
    type: 'user',
    protocol: 'discord',
    user: '200',
  });
});

test('an unauthorized agent target rejects the entire provider result', (t) => {
  const f = fixture(t, config(2));
  f.store.observe(message('111', 'Do not partially commit.'));
  const batch = ready(f, 'host');
  f.store.begin('batches', batch.id);
  assert.throws(
    () =>
      f.store.confirmAgent(batch.id, {
        text: `actions:
  - action: note
    text: This must roll back.
  - action: message
    to: '@missing_agent'
    text: This target is invalid.
`,
      }),
    (error) => error instanceof PermanentFailure,
  );
  assert.equal(f.store.exchange(batch.id).state, 'in_flight');
  assert.equal(f.store.privateNotes('host').length, 0);
  assert.equal(f.store.nextPublication(batch.id), undefined);
});

test('multi-action confirmation is atomic across both transaction fault boundaries', (t) => {
  const response = `actions:
  - action: note
    text: Durable private state.
  - action: message
    to: '@guest'
    text: Durable delegated work.
`;
  for (const faultPoint of ['before_commit', 'after_commit']) {
    let armed = false;
    const f = fixture(t, config(2), (point) => {
      if (armed && point === faultPoint) throw new Error(faultPoint);
    });
    f.store.observe(message(faultPoint === 'before_commit' ? '112' : '113'));
    const batch = ready(f, 'host');
    f.store.begin('batches', batch.id);
    armed = true;
    assert.throws(() => f.store.confirmAgent(batch.id, { text: response }));
    armed = false;
    if (faultPoint === 'before_commit') {
      assert.equal(f.store.exchange(batch.id).state, 'in_flight');
      assert.equal(f.store.privateNotes('host').length, 0);
      assert.equal(f.store.nextPublication(batch.id), undefined);
    } else {
      assert.equal(f.store.exchange(batch.id).state, 'confirmed');
      assert.equal(f.store.privateNotes('host').length, 1);
      assert.deepEqual(f.store.nextPublication(batch.id).destination, {
        type: 'agent',
        agent: 'guest',
      });
    }
  }
});

test('OpenAI fails closed on malformed actions while Kindroid keeps raw-reply compatibility', () => {
  const c = config();
  c.accounts.openai = {
    provider: 'openai',
    api_key_env: 'OPENAI_API_KEY',
  };
  c.agents.host.account = 'openai';
  c.agents.host.agent = {
    type: 'gpt',
    id: 'gpt-5.1',
    conversation_id: 'conv_store_test',
  };
  let now = 2000;
  const conversation = directConversation(
    { protocol: 'test', account: 'host' },
    agentParticipant('host'),
    humanParticipant('test', '200'),
    '200',
  );
  const store = new ConversationStore(':memory:', c, () => now, undefined, {
    ...conversation,
  });
  try {
    store.observe(message());
    now = store.schedule('host').due;
    const batch = store.prepare('host');
    store.begin('batches', batch.id);
    assert.throws(
      () => store.confirmAgent(batch.id, { text: 'raw reply' }),
      (error) => error instanceof PermanentFailure,
    );
  } finally {
    store.close();
  }
});

test('durable DM progress resumes after restart without replaying completed input', (t) => {
  const f = fixture(t);
  f.store.observe(message());
  const batch = ready(f);
  f.store.begin('batches', batch.id);
  f.store.confirmAgent(batch.id, { text: 'action: ignore\n' });
  assert.equal(f.store.counts('host').pending, 0);
  f.reopen();
  assert.equal(f.store.counts('host').pending, 0);
  assert.equal(f.store.nextDue('host'), null);
});

test('schema 6 databases require an explicit clean break', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'octagon-schema-test-'));
  const path = join(dir, 'legacy.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(path);
  db.exec('PRAGMA application_id=1329812551; PRAGMA user_version=6;');
  db.close();
  assert.throws(
    () => new ConversationStore(path, config(), () => 0),
    /Legacy Octagon databases are not compatible/,
  );
});

test('oversized input drains through consecutive structured actions', (t) => {
  const c = config();
  c.delivery.max_chars = 300;
  const f = fixture(t, c);
  f.store.observe(message('100', 'x'.repeat(500)));
  const first = ready(f);
  assert.equal(parse(first.payload).messages_remaining, 1);
  f.store.begin('batches', first.id);
  f.store.confirmAgent(first.id, { text: 'action: ignore\n' });
  const second = f.store.prepare('host');
  assert.ok(parse(second.payload).messages[0].fragment.offset > 0);
});
