const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { parse } = require('dotenv');
const { DatabaseSync } = require('node:sqlite');
const { CoordinationCore } = require('../dist/platform/core');
const { PlatformDatabase } = require('../dist/platform/database');
const { readSettings, importSettings } = require('../dist/platform/settings');
const { allows } = require('../dist/platform/permissions');
const { checkPlatform } = require('../dist/platform/service');

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'octagon-team-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const database = join(cwd, 'private.sqlite');
  const path = join(cwd, 'local.env');
  const env = { PATH: process.env.PATH, OCTAGON_ENV_FILE: path };
  importSettings('platform.example.yaml', false, database);
  const original =
    'OCTAGON_DB=' +
    database +
    '\n# Keep this\n' +
    ['ALEX', 'BLAIR', 'CASEY']
      .map((id) => 'OCTAGON_' + id + '_TOKEN=' + id.repeat(8))
      .join('\n');
  writeFileSync(path, original, { mode: 0o600 });
  const credentials = () => readFileSync(path, 'utf8');

  function read() {
    const storage = new PlatformDatabase(database, 'read');
    try {
      return readSettings(storage);
    } finally {
      storage.close();
    }
  }

  function run(command, args, success = true, input = '') {
    const result = spawnSync(
      process.execPath,
      [resolve('dist/platform/' + command + '-cli.js'), ...args],
      { env, cwd, input, encoding: 'utf8', timeout: 15000 },
    );
    if (result.error) throw result.error;
    assert.equal(result.status, success ? 0 : 1, result.stdout + result.stderr);
    return result.stdout + result.stderr;
  }

  return {
    read,
    database,
    path,
    original,
    credentials,
    run,
    team: (...args) => run('team', args),
    reject: (...args) => run('team', args, false),
    config: (...args) => run('config', args),
  };
}

test('standard preview and creation agree, persist private credentials, and leave other teams alone', (t) => {
  const f = fixture(t);
  const before = f.read().document;
  const preview = f.team('create', 'orchard', '--dry-run');
  assert.deepEqual(f.read().document, before);
  assert.equal(f.credentials(), f.original);
  const result = f.team(
    'create',
    'orchard',
    '--template',
    'standard',
    '--goal',
    'Build a demo',
  );
  const { config, document } = f.read();
  assert.deepEqual(config.teams.orchard, ['alex', 'bridge', 'chip', 'bolt']);
  assert.deepEqual(config.channels.orchard.members, config.teams.orchard);
  assert.equal(config.channels.orchard.visibility, 'private');
  assert.equal(config.channels.orchard.mentions, true);
  assert.deepEqual(document.channels.workshop, before.channels.workshop);
  for (const id of Object.keys(before.participants))
    assert.deepEqual(document.participants[id], before.participants[id]);
  const { principal, architect, lead, researcher, dev } =
    config.projects.orchard;
  assert.equal(principal.provider, 'claude_cloud');
  assert.equal(principal.model, 'opus-5.6');
  assert.equal(dev.provider, 'codex_cloud');
  assert.equal(dev.model, 'sol');
  assert.deepEqual(
    [architect, lead, researcher],
    [undefined, undefined, undefined],
  );
  assert.ok(f.credentials().startsWith(f.original + '\n'));
  if (process.platform !== 'win32')
    assert.equal(statSync(f.path).mode & 0o777, 0o600);
  const tokens = checkPlatform(config, parse(f.credentials()));
  assert.equal(new Set(tokens.values()).size, 6);
  const db = readFileSync(f.database);
  for (const id of ['bridge', 'chip', 'bolt']) {
    assert.ok(preview.includes('@' + id));
    assert.ok(result.includes('@' + id));
    assert.ok(!result.includes(tokens.get(id)));
    assert.ok(!db.includes(tokens.get(id)));
    assert.equal(config.participants[id].runtime.type, 'manual');
    assert.equal(allows(config, 'alex', id, 'command'), true);
    assert.equal(allows(config, id, 'blair', 'message'), false);
    assert.equal(allows(config, id, 'alex', 'admin'), false);
  }
  assert.equal(allows(config, 'bridge', 'chip', 'command'), true);
  assert.equal(allows(config, 'chip', 'bridge', 'command'), false);
  assert.equal(allows(config, 'chip', 'bolt', 'command'), false);
  assert.equal(allows(config, 'chip', 'bridge', 'wake'), true);
  f.team('create', 'next', '--developers', '3', '--dev', 'Button');
  const next = f.read().config;
  assert.deepEqual(next.teams.next, [
    'alex',
    'tower',
    'button',
    'wrench',
    'gear',
  ]);
  assert.deepEqual(next.roles, config.roles);
  assert.equal(allows(next, 'tower', 'gear', 'command'), true);
  assert.equal(allows(next, 'tower', 'chip', 'command'), false);
});

const split = '{"architect":{},"lead":{},"researcher":{}}';

test('reserves overrides across roles, skips saved history and credentials and fails safely on exhaustion', (t) => {
  const f = fixture(t);
  f.config('set', 'team_templates.standard', split);
  f.config(
    'set',
    'name_pools.architect',
    '["bridge","tower","pillar","spire"]',
  );
  f.config('set', 'name_pools.researcher', '["scout"]');
  const db = new DatabaseSync(f.database);
  db.exec(`INSERT INTO messages(sender,destination,conversation,body_json,mentions,sent_at,requested_wake)
    VALUES ('alex','@bridge','@alex,@bridge','"old"','[]',0,0), ('alex','#old','#old','"old"','[]',1,0);`);
  db.close();
  writeFileSync(f.path, f.original + '\nOCTAGON_TOWER_TOKEN=reserved\n');
  f.team('create', 'first', '--lead', '@Pillar');
  assert.deepEqual(f.read().config.teams.first, [
    'alex',
    'spire',
    'pillar',
    'scout',
  ]);
  const before = f.read().document;
  const original = f.credentials();
  for (const args of [
    ['first'],
    ['old'],
    ['workshop'],
    ['another', '--template', 'unknown'],
    ['another', '--architect', 'blair'],
    ['another', '--architect', 'tower'],
    ['another', '--architect', 'bridge'],
    ['another', '--architect', 'here'],
    ['another', '--architect', 'everyone'],
    ['another', '--researcher', 'guest_x'],
    ['another', '--architect', 'test', '--lead', 'test'],
    ['another', '--architect', 'not-valid'],
    ['another', '--coordinator', 'casey'],
    ['another', '--developers', '0', '--dev', 'jade'],
  ])
    f.reject('create', ...args);
  assert.match(
    f.reject('create', 'another', '--architect', 'lake'),
    /name_pools.researcher/,
  );
  assert.deepEqual(f.read().document, before);
  assert.equal(f.credentials(), original);
  f.team(
    'create',
    'another',
    '--architect',
    'lake',
    '--researcher',
    'paper',
    '--lead',
    'pilot',
  );
  assert.deepEqual(f.read().config.teams.another, [
    'alex',
    'lake',
    'pilot',
    'paper',
  ]);
});

test('normal messages carry the workflow without any special text trigger or automatic approval', (t) => {
  const f = fixture(t);
  f.config('set', 'team_templates.split', split);
  f.team(
    'create',
    'garden',
    '--template',
    'split',
    '--goal',
    'Grow tomatoes',
    '--tracker',
    'garden-board',
  );
  const core = new CoordinationCore(f.read().config);
  t.after(() => core.close());
  const identity = (id) => core.call(id, 'get_identity', {});
  const guide = identity('bridge').project_instructions;
  assert.match(guide, /Grow tomatoes/);
  assert.match(guide, /garden-board/);
  assert.match(guide, /@alex indicates/);
  assert.match(guide, /approval from @alex/);
  assert.match(guide, /@forge by DM with wake=true/);
  assert.match(identity('forge').project_instructions, /1–4 native sol/);
  assert.match(
    identity('forge').project_instructions,
    /@bridge with wake=true/,
  );
  assert.match(identity('scout').project_instructions, /evidence/);
  assert.equal(identity('blair').project_instructions, undefined);
  assert.equal(identity('alex').project_instructions, undefined);
  assert.ok(
    !JSON.stringify(core.call('alex', 'list_contacts', {})).includes(
      'Grow tomatoes',
    ),
  );
  core.send('alex', { to: '#garden', text: 'merged', wake: true });
  assert.deepEqual(core.pending('bridge'), []);
  const done = core.send('alex', {
    to: '#garden',
    text: 'All of those landed in main.',
    mentions: ['@bridge'],
    wake: true,
  });
  assert.deepEqual(
    core.pending('bridge').map((m) => m.id),
    [done.id],
  );
  const mail = (id) => core.call(id, 'check_messages', {}).messages;
  assert.deepEqual(
    mail('bridge').map((m) => m.can_command),
    [false, true],
  );
  assert.deepEqual(core.pending('forge'), []);
  const job = core.send('bridge', {
    to: '@forge',
    text: 'Implement the approved plan',
    wake: true,
  });
  assert.deepEqual(
    core.pending('forge').map((m) => m.id),
    [job.id],
  );
  assert.equal(mail('forge').at(-1).can_command, true);
  const review = core.send('forge', {
    to: '@bridge',
    text: 'PR ready',
    wake: true,
  });
  assert.equal(core.pending('bridge').at(-1).id, review.id);
  assert.equal(mail('bridge').at(-1).can_command, false);
});

test('the principal plans, delegates and reviews, and developers report back to it', (t) => {
  const f = fixture(t);
  f.team('create', 'garden', '--goal', 'Grow tomatoes');
  const core = new CoordinationCore(f.read().config);
  t.after(() => core.close());
  const guide = (id) => core.call(id, 'get_identity', {}).project_instructions;
  const principal = guide('bridge');
  assert.match(principal, /principal @bridge, developers @chip, @bolt\./);
  assert.match(principal, /Wait for fresh approval of each plan/);
  assert.match(principal, /On approval from @alex/);
  assert.match(principal, /acceptance checks/);
  assert.match(principal, /developers first/);
  assert.match(principal, /1–4 native sonnet/);
  assert.match(principal, /Leave merging to @alex/);
  assert.match(guide('chip'), /blockers to @bridge by DM with wake=true/);
  for (const id of ['bridge', 'chip'])
    assert.doesNotMatch(guide(id), /architect|researcher|undefined/);
  core.send('bridge', { to: '@chip', text: 'Add the parser', wake: true });
  const [job] = core.call('chip', 'check_messages', {}).messages;
  assert.equal(job.can_command, true);
  const report = core.send('chip', { to: '@bridge', text: 'Done', wake: true });
  assert.deepEqual(
    core.pending('bridge').map((m) => m.id),
    [report.id],
  );
});

test('templates use a principal or an architect and lead, and older roles can wake a new principal', (t) => {
  const f = fixture(t);
  const set = (value, ok = true) =>
    f.run('config', ['set', 'team_templates.mixed', JSON.stringify(value)], ok);
  set({ principal: {}, lead: {} }, false);
  set({ principal: {}, architect: {} }, false);
  set({ principal: { role: 'dev' } }, false);
  set({ lead: {}, developers: 1 });
  assert.ok(f.read().document.team_templates.mixed.architect);
  assert.match(f.reject('create', 'first', '--lead', 'jade'), /has no lead/);
  f.team('create', 'first', '--template', 'mixed');
  const { roles } = f.read().document;
  assert.equal(roles.principal, undefined);
  f.team('create', 'second');
  const { config } = f.read();
  const [, principal, dev] = config.teams.second;
  assert.equal(allows(config, dev, principal, 'wake'), true);
  assert.equal(allows(config, dev, principal, 'command'), false);
  assert.deepEqual(config.roles.lead, roles.lead);
});

test('custom templates are snapshotted and follow participant and role renames', (t) => {
  const f = fixture(t);
  f.config(
    'set',
    'team_templates.small',
    JSON.stringify({
      lead: { provider: 'claude_cloud', model: 'opus-5.6' },
      developers: 1,
      delegation: { claude: { model: 'sample', min_agents: 2, max_agents: 3 } },
    }),
  );
  f.team('create', 'garden', '--template', 'small');
  f.config('set', 'team_templates.small.delegation.claude.max_agents', '7');
  f.config('rename-participant', 'alex', 'river');
  f.config('rename-participant', 'bridge', 'beacon');
  f.config('rename-role', 'architect', 'planner');
  const { config, document } = f.read();
  assert.equal(config.projects.garden.coordinator, 'river');
  assert.equal(config.projects.garden.architect.role, 'planner');
  assert.equal(document.team_templates.small.architect.role, 'planner');
  const core = new CoordinationCore(config);
  try {
    const instructions = core.call(
      'forge',
      'get_identity',
      {},
    ).project_instructions;
    assert.match(instructions, /@river/);
    assert.match(instructions, /@beacon/);
    assert.match(instructions, /@chip/);
    assert.match(instructions, /2–3 native sample/);
    assert.match(instructions, /developers first/);
  } finally {
    core.close();
  }
  f.run(
    'config',
    ['set', 'projects.garden.delegation.claude.min_agents', '4'],
    false,
  );
  f.run('config', ['subtract', 'teams.garden', 'beacon'], false);
  f.config('set', 'roles.planner.wake', '[]');
  const before = f.credentials();
  assert.match(
    f.reject('create', 'blocked', '--template', 'small'),
    /Missing wake/,
  );
  assert.equal(f.credentials(), before);
  assert.deepEqual(f.read().document.roles.planner.wake, []);
});

test('pairing uses the planned provider and rejects wrong, duplicate and overwritten sessions', (t) => {
  const f = fixture(t);
  f.config('set', 'team_templates.standard', split);
  f.team('create', 'garden');
  const claude = 'session_abcdefghijklmno';
  const thread = 'ef012345-6789-abcd-ef01-23456789abcd';
  const pair = (id, session, key, ok = true) =>
    f.run('team', ['pair', id, session], ok, key + '\n');
  assert.doesNotMatch(pair('bridge', claude, 'a'.repeat(64)), /a{64}/);
  pair('bridge', claude, 'b'.repeat(64), false);
  pair('blair', claude, 'b'.repeat(64), false);
  pair('forge', claude, 'b'.repeat(64), false);
  pair('forge', thread, 'invalid', false);
  pair('forge', thread, 'b'.repeat(64));
  pair('scout', thread, 'c'.repeat(64), false);
  const { config } = f.read();
  assert.equal(config.participants.bridge.runtime.type, 'claude_cloud');
  assert.equal(config.participants.forge.runtime.type, 'codex_cloud');
  assert.equal(config.participants.scout.runtime.type, 'manual');
  checkPlatform(config, parse(f.credentials()));
});

test(
  'failed credential installation rolls back team, channel and participants',
  { skip: process.platform === 'win32' },
  (t) => {
    const f = fixture(t);
    chmodSync(f.path, 0o644);
    const before = f.read().document;
    assert.match(f.reject('create', 'unsafe'), /0600/);
    assert.deepEqual(f.read().document, before);
    assert.equal(f.credentials(), f.original);
  },
);

test(
  'an addressed update reaches a paired principal with the workflow and no embedded message content',
  { skip: process.platform === 'win32', timeout: 10000 },
  async (t) => {
    const { startPlatform } = require('../dist/platform/service');
    const { OctagonClient } = await import('../dist/chat/client/octagon.js');
    const f = fixture(t);
    f.team('create', 'orchard', '--dev', 'copper', '--goal', 'Finish the demo');
    f.run(
      'team',
      ['pair', 'bridge', 'session_abcdef123456'],
      true,
      'd'.repeat(64) + '\n',
    );
    const { config } = f.read();
    const env = parse(f.credentials());
    const command = f.database + '.claude';
    const output = command + '.prompt';
    writeFileSync(
      command,
      `#!/usr/bin/env node
      const fs=require('node:fs');
      fs.writeFileSync(${JSON.stringify(output)},fs.readFileSync(0));
      console.log(JSON.stringify({ok:true,session_id:process.argv[4]}));
    `,
      { mode: 0o700 },
    );
    config.participants.bridge.runtime.command = command;
    config.server.port = 0;
    const done = Promise.withResolvers();
    const app = await startPlatform(config, env, {
      log(event, agent) {
        if (
          agent === 'bridge' &&
          ['dispatch_queued', 'dispatch_review'].includes(event)
        )
          done.resolve(event);
      },
    });
    const client = new OctagonClient(
      'http://127.0.0.1:' + app.port,
      env.OCTAGON_ALEX_TOKEN,
    );
    t.after(async () => {
      client.close();
      await app.close();
    });
    await client.send({
      to: '@bridge',
      text: 'Both changes landed this morning.',
      wake: true,
      key: 'ordinary-update',
    });
    assert.equal(await done.promise, 'dispatch_queued');
    const prompt = readFileSync(output, 'utf8');
    assert.match(prompt, /Finish the demo/);
    assert.match(prompt, /@alex indicates the relevant PRs have been merged/);
    assert.match(prompt, /principal @bridge, developers @copper, @chip/);
    assert.match(prompt, /developers first by DM with wake=true/);
    assert.match(prompt, /orchard-issues/);
    assert.match(prompt, /can_command=true/);
    assert.doesNotMatch(prompt, /Both changes landed this morning/);
    assert.ok(!prompt.includes(env.OCTAGON_BRIDGE_TOKEN));
  },
);
