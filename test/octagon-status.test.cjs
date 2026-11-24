const { test } = require('node:test');
const assert = require('node:assert/strict');
const { AgentStatusCoordinator } = require('../dist/octagon/status');

test('global status aggregates DM scopes without hiding active work', () => {
  const published = [];
  const coordinator = new AgentStatusCoordinator({
    set: (agent, status) => published.push({ agent, ...status }),
  });
  const first = coordinator.reporter('apple', 'dm:one');
  const second = coordinator.reporter('apple', 'dm:two');

  first.set({ phase: 'error', detail: 'Old failure', since: 1 });
  second.set({ phase: 'idle', since: 2 });
  second.set({ phase: 'working', detail: 'New work', since: 3 });
  second.set({ phase: 'idle', since: 4 });

  assert.deepEqual(
    published.map(({ phase, detail }) => ({ phase, detail })),
    [
      { phase: 'error', detail: 'Old failure' },
      { phase: 'working', detail: 'New work' },
      { phase: 'error', detail: 'Old failure' },
    ],
  );
  first.close();
  assert.equal(published.at(-1).phase, 'idle');
  second.close();
});
