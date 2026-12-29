const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, writeFileSync, rmSync, readFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { parse } = require('yaml');
const { parsePlatformConfig } = require('../dist/platform/config');
const { createClaudeCodeRuntime } = require('../dist/platform/claude-code');
const { checkPlatform } = require('../dist/platform/service');

test('Claude Code uses a local worker without a public URL and relay aliases require agent room membership', () => {
  const config = parse(readFileSync('platform.example.yaml', 'utf8'));
  config.participants.casey.runtime = {
    type: 'claude_code',
    workspace: '../work',
  };
  config.discord = { token_env: 'BOT' };
  config.channels.discord = {
    name: 'Discord',
    members: ['alex', 'casey'],
    transport: {
      type: 'discord',
      channel_id: '101',
      guild_id: '100',
      relay_targets: ['casey'],
    },
  };
  const parseConfig = () =>
    parsePlatformConfig(config, join(tmpdir(), 'octagon', 'octagon.yaml'));
  const c = parseConfig();
  assert.deepEqual(c.participants.casey.runtime, {
    type: 'claude_code',
    workspace: join(tmpdir(), 'work'),
    command: 'claude',
  });
  c.participants.casey.runtime.workspace = join(
    __dirname,
    'non-existent-workspace',
  );
  assert.throws(
    () =>
      checkPlatform(c, {
        OCTAGON_ALEX_TOKEN: 'a'.repeat(32),
        OCTAGON_BLAIR_TOKEN: 'b'.repeat(32),
        OCTAGON_CASEY_TOKEN: 'c'.repeat(32),
        BOT: 'bot',
      }),
    /Claude Code workspace/,
  );
  for (const bad of [['alex'], ['blair'], ['missing'], ['casey', 'casey']]) {
    config.channels.discord.transport.relay_targets = bad;
    assert.throws(parseConfig, /relay_targets|relay target/);
  }
});

test(
  'Claude Code uses only approved Octagon tools, keeps the token off argv and handles failures privately',
  { skip: process.platform === 'win32' },
  async (t) => {
    const workspace = mkdtempSync(join(tmpdir(), 'octagon-cli-worker-'));
    t.after(() => rmSync(workspace, { recursive: true, force: true }));
    const command = join(workspace, 'fake-claude');
    const runtime = {
      type: 'claude_code',
      command,
      workspace,
      model: 'test-model',
    };
    const options = {
      mcpUrl: 'http://127.0.0.1:4318/mcp',
      token: 'private-token-for-test',
      instructions: 'Role instructions',
    };
    const worker = createClaudeCodeRuntime(runtime, options);

    function script(body) {
      writeFileSync(command, '#!/usr/bin/env node\n' + body, { mode: 0o700 });
    }

    const start = (signal = new AbortController().signal) =>
      worker.start('Generic prompt', signal);
    await assert.rejects(start(), /launch failed/);
    script(`
   const args=process.argv.slice(2);
   const arg=flag=>args[args.indexOf(flag)+1];
   const assert=require('node:assert/strict');
   const mcp=JSON.parse(arg('--mcp-config')).mcpServers;
   assert.deepEqual(Object.keys(mcp),['octagon']);
   assert.equal(mcp.octagon.url,'http://127.0.0.1:4318/mcp');
   assert.equal(mcp.octagon.headers.Authorization,'Bearer \${OCTAGON_MCP_TOKEN}');
   assert.equal(process.env.OCTAGON_MCP_TOKEN,'private-token-for-test');
   assert.ok(!args.join(' ').includes(process.env.OCTAGON_MCP_TOKEN));
   assert.equal(process.env.OCTAGON_DISCORD_TOKEN,undefined);
   assert.equal(arg('--tools'),'');
   assert.equal(arg('--model'),'test-model');
   assert.equal(arg('--print'),'Generic prompt');
   assert.equal(arg('--permission-mode'),'dontAsk');
   assert.match(arg('--append-system-prompt'),/Role instructions/);
   assert.match(arg('--append-system-prompt'),/can_command/);
   for (const name of ['--strict-mcp-config','--restricted','--no-session-persistence'])assert.ok(args.includes(name));
   const tools=arg('--allowedTools').split(',');
   assert.ok(tools.includes('mcp__octagon__send_message'));
   assert.ok(tools.every(name=>name.startsWith('mcp__octagon__')));
   console.log(JSON.stringify({subtype:'success',is_error:false,result:'private output'}));
 `);
    assert.equal(await start(), undefined);
    for (const body of [
      "console.log('bad response private-contents')",
      "console.log(JSON.stringify({subtype:'success',is_error:true,result:'private-contents'}))",
      "console.log(JSON.stringify({subtype:'success',permission_denials:[{tool:'private-contents'}]}))",
      "console.error('private-contents');process.exit(1)",
    ]) {
      script(body);
      await assert.rejects(
        start(),
        (e) => e.message === 'Claude Code turn failed',
      );
    }
    script('setInterval(()=>{},1000)');
    const controller = new AbortController();
    const running = start(controller.signal);
    controller.abort();
    await assert.rejects(running, /turn failed/);
  },
);
