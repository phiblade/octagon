const { test } = require('node:test');
const assert = require('node:assert/strict');
const { OctagonCodex } = require('../dist/octagon/codex');
const { fixture, config } = require('./helpers/octagon.cjs');

function codexConfig() {
  const c = config(1);
  c.accounts.openai = {
    provider: 'openai',
    api_key_env: 'OPENAI_API_KEY',
  };
  c.agents.host.account = 'openai';
  c.agents.host.agent = {
    type: 'gpt-api',
    id: 'gpt-6.2-astra',
    session_id: 'sess_octagon_host',
  };
  return c;
}

const batch = {
  id: 'batch-1',
  bridge_id: 'host',
  payload: 'source:\n  type: dm\nmessages: []',
};

test('Codex sends one turn to its durable managed session and returns final text', async (t) => {
  const f = fixture(t, codexConfig());
  let call;
  const client = {
    beta: {
      agents: {
        sessions: {
          stream(sessionId, params, options) {
            call = { sessionId, params, options };
            return {
              async finalResult() {
                return {
                  output_text: 'action: reply\ntext: Work completed.\n',
                  turn_id: 'turn_123',
                };
              },
            };
          },
        },
      },
    },
  };
  const api = new OctagonCodex(f.store, 'host', 'sk-test', { client }, f.store);
  assert.deepEqual(await api.send('gpt-6.2-astra', batch), {
    text: 'action: reply\ntext: Work completed.\n',
    nativeId: 'turn_123',
  });
  assert.equal(call.sessionId, 'sess_octagon_host');
  assert.equal(call.params.input, batch.payload);
  assert.equal(call.params.idempotencyKey, batch.id);
  assert.ok(call.options.signal);
  assert.deepEqual(await api.reconcile('gpt-6.2-astra', batch), {
    status: 'unknown',
  });
});

test('Codex fails closed when a managed turn has no final response', async (t) => {
  const f = fixture(t, codexConfig());
  const client = {
    beta: {
      agents: {
        sessions: {
          stream() {
            return {
              async finalResult() {
                return { output_text: '', turn_id: 'turn_empty' };
              },
            };
          },
        },
      },
    },
  };
  const api = new OctagonCodex(f.store, 'host', 'sk-test', { client }, f.store);
  await assert.rejects(api.send('gpt-6.2-astra', batch), /outcome unknown/);
});
