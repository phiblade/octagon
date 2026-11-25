const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parse } = require('yaml');
const { ConversationRuntime } = require('../dist/octagon/runtime');
const { AgentTurnTerminated, RetryLater } = require('../dist/native/types');
const { fixture, message, transports } = require('./helpers/octagon.cjs');

test('DM runtime debounces, calls the provider, and durably posts its reply', async (t) => {
  const f = fixture(t);
  const api = transports(f.c, f.clock);
  api.host.agent.onSend = async () => ({
    text: 'action: reply\ntext: Work accepted.\n',
  });
  const statuses = [];
  api.host.status = {
    set: (status) => statuses.push(status),
    close: () => {},
  };
  const runtime = new ConversationRuntime(f.store, api, f.clock);

  try {
    runtime.start();
    runtime.ingest(message());
    await runtime.settled();
    assert.equal(api.host.agent.calls.length, 0);
    f.clock.advance(2000);
    await runtime.settled();

    assert.equal(api.host.agent.calls.length, 1);
    assert.equal(
      parse(api.host.agent.calls[0].payload).messages[0].text,
      'Hello',
    );
    assert.deepEqual(
      api.host.publication.posts.map((post) => post.content),
      ['Work accepted.'],
    );
    assert.equal(f.store.counts('host').pending, 0);
    assert.equal(f.store.active('host'), undefined);
    assert.deepEqual(
      statuses.map(({ phase, detail }) => ({ phase, detail })),
      [
        { phase: 'idle', detail: undefined },
        { phase: 'working', detail: 'Processing a message' },
        { phase: 'idle', detail: undefined },
        { phase: 'idle', detail: undefined },
      ],
    );
  } finally {
    await runtime.stop();
  }
});

test('an uncertain provider outcome leaves the agent visibly blocked', async (t) => {
  const f = fixture(t);
  const api = transports(f.c, f.clock);
  const statuses = [];
  api.host.status = {
    set: (status) => statuses.push(status),
    close: () => {},
  };
  api.host.agent.onSend = async () => {
    throw new Error('connection lost');
  };
  const runtime = new ConversationRuntime(f.store, api, f.clock);
  try {
    runtime.start();
    runtime.ingest(message());
    f.clock.advance(2000);
    await runtime.settled();
    assert.equal(statuses.at(-1).phase, 'blocked');
    assert.equal(statuses.at(-1).detail, 'Provider outcome unknown');
  } finally {
    await runtime.stop();
  }
});

test('a running provider turn waits without consuming reconciliation checks', async (t) => {
  const f = fixture(t);
  const api = transports(f.c, f.clock);
  const statuses = [];
  api.host.status = {
    set: (status) => statuses.push(status),
    close: () => {},
  };
  api.host.agent.onSend = async () => {
    throw new Error('observer stopped');
  };
  let checks = 0;
  api.host.agent.onReconcile = async () => {
    checks++;
    if (checks === 1)
      throw new RetryLater('Provider turn is still running', 15000);
    return { status: 'found', result: { text: 'actions: []\n' } };
  };
  const runtime = new ConversationRuntime(f.store, api, f.clock);
  try {
    runtime.start();
    runtime.ingest(message());
    f.clock.advance(2000);
    await runtime.settled();
    f.clock.advance(f.c.delivery.retry_base_ms);
    await runtime.settled();
    assert.equal(checks, 1);
    assert.equal(f.store.active('host').checks, 0);
    assert.equal(f.store.active('host').error, 'Provider turn still running');
    assert.equal(statuses.at(-1).phase, 'working');
    f.clock.advance(15000);
    await runtime.settled();
    assert.equal(checks, 2);
    assert.equal(f.store.active('host'), undefined);
  } finally {
    await runtime.stop();
  }
});

test('an interrupted provider turn reports its durable terminal state', async (t) => {
  const f = fixture(t);
  const api = transports(f.c, f.clock);
  const statuses = [];
  api.host.status = {
    set: (status) => statuses.push(status),
    close: () => {},
  };
  api.host.agent.onSend = async () => {
    throw new Error('observer stopped');
  };
  api.host.agent.onReconcile = async () => {
    throw new AgentTurnTerminated('interrupted');
  };
  const runtime = new ConversationRuntime(f.store, api, f.clock);
  try {
    runtime.start();
    runtime.ingest(message());
    f.clock.advance(2000);
    await runtime.settled();
    f.clock.advance(f.c.delivery.retry_base_ms);
    await runtime.settled();
    assert.equal(f.store.active('host').state, 'blocked');
    assert.equal(f.store.active('host').error, 'Provider turn interrupted');
    assert.equal(statuses.at(-1).phase, 'error');
    assert.equal(statuses.at(-1).detail, 'Provider turn interrupted');
    await runtime.stop();
    f.reopen();
    const resumedStatuses = [];
    const resumedApi = transports(f.c, f.clock);
    resumedApi.host.status = {
      set: (status) => resumedStatuses.push(status),
      close: () => {},
    };
    const resumed = new ConversationRuntime(f.store, resumedApi, f.clock);
    try {
      resumed.start();
      assert.equal(resumedStatuses.at(-1).phase, 'error');
      assert.equal(resumedStatuses.at(-1).detail, 'Provider turn interrupted');
    } finally {
      await resumed.stop();
    }
  } finally {
    await runtime.stop();
  }
});

test('private-note actions complete without invoking the hub', async (t) => {
  const f = fixture(t);
  const api = transports(f.c, f.clock);
  api.host.agent.onSend = async () => ({
    text: 'action: note\ntext: Check the issue after lunch.\n',
  });
  const runtime = new ConversationRuntime(f.store, api, f.clock);
  try {
    runtime.ingest(message());
    f.clock.advance(2000);
    await runtime.settled();
    assert.equal(api.host.publication.calls.length, 0);
    assert.equal(
      f.store.privateNotes('host')[0].text,
      'Check the issue after lunch.',
    );
  } finally {
    await runtime.stop();
  }
});

test('the runtime accepts opaque publication receipts from another hub', async (t) => {
  const f = fixture(t);
  const api = transports(f.c, f.clock);
  const published = [];
  api.host.agent.onSend = async () => ({
    text: 'action: reply\ntext: Hub-neutral reply.\n',
  });
  api.host.publication.publish = async (conversationId, publication) => {
    published.push({ conversationId, content: publication.content });
    return { remoteId: 'matrix:$opaque-event-id' };
  };
  const runtime = new ConversationRuntime(f.store, api, f.clock);
  try {
    runtime.ingest(message());
    f.clock.advance(2000);
    await runtime.settled();
    assert.deepEqual(published, [
      {
        conversationId: 'test:direct:host:200',
        content: 'Hub-neutral reply.',
      },
    ]);
    assert.equal(f.store.active('host'), undefined);
  } finally {
    await runtime.stop();
  }
});
