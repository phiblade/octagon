const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { validateConfig } = require('../dist/octagon/config');
const { roleIds, roleTemplates } = require('../dist/octagon/roles');
const { ConversationStore } = require('../dist/octagon/store');
const { config } = require('./helpers/octagon.cjs');

test('bundled role templates and foreign-key assignments are durable and live', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'octagon-roles-test-'));
  const path = join(dir, 'octagon.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const c = config(2);
  c.agents.guest.role = 'researcher';

  let store = new ConversationStore(path, c, () => 0);
  assert.equal(store.role('guest').agent, 'guest');
  assert.equal(store.role('guest').role, 'researcher');
  assert.equal(store.role('guest').instructions, roleTemplates.researcher);
  assert.deepEqual(roleIds, [
    'generalist',
    'coordinator',
    'engineer',
    'reviewer',
    'researcher',
  ]);
  for (const template of Object.values(roleTemplates)) {
    assert.ok(template.length > 800);
    assert.match(template, /does not|do not|Never/);
    assert.match(template, /current turn's `allowed` list/);
    assert.match(template, /@digits/);
    assert.match(template, /#digits/);
  }

  c.agents.guest.role = 'engineer';
  store.syncRoles(c);
  assert.equal(store.role('guest').role, 'engineer');
  assert.equal(store.roleInstructions('guest'), roleTemplates.engineer);
  store.close();

  let db = new DatabaseSync(path);
  assert.equal(
    db.prepare('SELECT count(*) AS count FROM role_templates').get().count,
    5,
  );
  // Existing databases may predate this bundled role.
  db.prepare("DELETE FROM role_templates WHERE id='reviewer'").run();
  db.prepare(
    "UPDATE role_templates SET instructions='stale' WHERE id='engineer'",
  ).run();
  db.exec('PRAGMA foreign_keys=ON');
  assert.throws(
    () =>
      db
        .prepare(
          "INSERT INTO agent_roles(agent,role_id) VALUES('bad','missing')",
        )
        .run(),
    /FOREIGN KEY constraint failed/,
  );
  db.close();

  c.agents.guest.role = 'reviewer';
  assert.equal(validateConfig(c).agents.guest.role, 'reviewer');
  store = new ConversationStore(path, c, () => 0);
  assert.equal(store.role('guest').role, 'reviewer');
  assert.equal(store.roleInstructions('guest'), roleTemplates.reviewer);
  c.agents.guest.role = 'engineer';
  store.syncRoles(c);
  assert.equal(store.roleInstructions('guest'), roleTemplates.engineer);
  store.close();
});
