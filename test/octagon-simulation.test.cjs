const { test } = require('node:test');
const assert = require('node:assert/strict');
const { simulate } = require('../dist/octagon/simulate');
test('three-agent offline simulation shows quiet follow-up, queue rotation and host-only proactive initiation', async () => {
  const lines = [];
  await simulate((line) => lines.push(line));
  assert.ok(lines.some((line) => line.includes('host: ids=[] footer="0 | 1"')));
  assert.ok(
    lines.some((line) => line.includes('34.0s host: ids=[] footer="0 | 2"')),
  );
  assert.ok(lines.some((line) => line.includes('queue=mara > host')));
  assert.ok(!lines.some((line) => /s narrator:/.test(line)));
  assert.ok(
    lines.some(
      (line) =>
        line ===
        'final host: cached=3 pending=0 reactive=dormant proactive=armed',
    ),
  );
  assert.ok(
    lines.some(
      (line) =>
        line ===
        'final narrator: cached=3 pending=3 reactive=dormant proactive=disabled',
    ),
  );
});
