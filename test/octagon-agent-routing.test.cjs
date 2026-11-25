const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { parse } = require('yaml');
const {
  agentDirectConversation,
  agentDirectRoute,
  permittedAgentTargets,
} = require('../dist/octagon/agent-routing');
const { ConversationStore } = require('../dist/octagon/store');
const { config } = require('./helpers/octagon.cjs');

test('internal agent conversations have stable directed identities', () => {
  const conversation = agentDirectConversation('guest', 'host');
  assert.equal(conversation.id, 'octagon:direct:guest:host');
  assert.deepEqual(agentDirectRoute(conversation.id), {
    recipient: 'guest',
    sender: 'host',
  });
  assert.equal(agentDirectRoute('discord:direct:guest:host'), undefined);
});

test('internal targets union current policy and prior contacts with blacklist veto', () => {
  const c = config(3);
  c.agents.guest.dm_whitelist = [c.agents.host.discord_bot_id];
  assert.deepEqual(permittedAgentTargets(c, 'host'), ['guest']);
  c.agents.host.allowed_recipients = ['visitor'];
  assert.deepEqual(permittedAgentTargets(c, 'host'), ['guest', 'visitor']);
  c.agents.host.allowed_recipients = [];
  assert.deepEqual(permittedAgentTargets(c, 'host', ['visitor']), [
    'guest',
    'visitor',
  ]);
  c.agents.visitor.dm_blacklist = [c.agents.host.discord_bot_id];
  assert.deepEqual(permittedAgentTargets(c, 'host', ['visitor']), ['guest']);
  c.agents.guest.dm_blacklist = [c.agents.host.discord_bot_id];
  assert.deepEqual(permittedAgentTargets(c, 'host', ['guest', 'visitor']), []);
});

test('internal agent delivery and prior contact survive restart', (t) => {
  const c = config(2);
  c.agents = { guest: c.agents.guest };
  let now = 0;
  const conversation = agentDirectConversation('guest', 'host');
  const directory = mkdtempSync(join(tmpdir(), 'octagon-contact-test-'));
  const path = join(directory, 'octagon.sqlite');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let store = new ConversationStore(
    path,
    c,
    () => now,
    undefined,
    conversation,
    { scope: conversation.id },
  );
  try {
    assert.equal(
      store.receiveAgentMessage(
        'publication-1',
        'host',
        'Please inspect this.',
        0,
      ),
      'created',
    );
    assert.equal(
      store.receiveAgentMessage(
        'publication-1',
        'host',
        'Please inspect this.',
        0,
      ),
      'duplicate',
    );
    assert.equal(
      store.hasAgentMessage('publication-1', 'host', 'Please inspect this.'),
      true,
    );
    now = store.nextDue('guest');
    const batch = store.prepare('guest');
    const payload = parse(batch.payload);
    assert.equal(payload.source.name, 'host');
    assert.equal(payload.messages.length, 1);
    assert.equal(payload.messages[0].from, 'host');
    assert.equal(payload.messages[0].text, 'Please inspect this.');
    assert.throws(() =>
      store.receiveAgentMessage('publication-1', 'host', 'Changed text.', 0),
    );
    assert.equal(store.hasAgentContact('host'), true);
    store.close();
    store = new ConversationStore(
      path,
      c,
      () => now,
      undefined,
      conversation,
      { scope: conversation.id },
    );
    assert.equal(store.hasAgentContact('host'), true);
  } finally {
    store.close();
  }
});
