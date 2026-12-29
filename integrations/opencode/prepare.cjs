const { mkdirSync, writeFileSync, realpathSync, statSync } = require('node:fs');
const { resolve, join } = require('node:path');
const { openCodeConfig } = require('../../dist/platform/opencode');

const args = process.argv.slice(2);
const reasoning = args.at(-1) === '--reasoning';
if (reasoning) args.pop();
const [dir, tokenEnv, port = '4318', projects] = args;
if (
  args.length > 4 ||
  !dir ||
  !/^OCTAGON_[A-Z0-9_]+_TOKEN$/.test(tokenEnv) ||
  !/^\d+$/.test(port) ||
  Number(port) < 1 ||
  Number(port) > 65535
)
  throw new Error(
    'Usage: node integrations/opencode/prepare.cjs DIRECTORY OCTAGON_AGENT_TOKEN [PORT] [WORKSPACE] [--reasoning]',
  );
const root = resolve(dir);
process.umask(0o077);
for (const suffix of [
  '',
  'work',
  'tmp',
  'home',
  'home/.local',
  'home/.cache',
  'home/.config',
  'home/.config/opencode',
]) {
  const path = join(root, suffix);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (realpathSync(path) !== path || statSync(path).mode & 0o077)
    throw new Error('Choose a private directory without symlinks.');
}
const workspace = projects ? resolve(projects) : undefined;
const config = openCodeConfig(
  'http://127.0.0.1:' + port + '/mcp',
  tokenEnv,
  workspace,
  reasoning,
);
writeFileSync(
  join(root, 'home/.config/opencode/opencode.json'),
  JSON.stringify(config, null, 2) + '\n',
  { mode: 0o600, flag: 'wx' },
);
console.log('Prepared OpenCode worker for', workspace ?? join(root, 'work'));
