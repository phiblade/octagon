const { execFileSync } = require('node:child_process');
const { closeSync, mkdirSync, openSync } = require('node:fs');
const { dirname, join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const label = 'org.phiblade.octagon';
const root = resolve(__dirname, '..');
const log = join(root, 'data', 'octagon.log');

// A registered job can be between restarts (PID "-"). A failed list command
// must never be mistaken for an unregistered job.
function jobPid() {
  const listing = execFileSync('/bin/launchctl', ['list'], {
    encoding: 'utf8',
  });
  for (const line of listing.split('\n')) {
    const [pid, , name] = line.trim().split(/\s+/);
    if (name === label) return Number(pid) || 0;
  }
}

function register() {
  if (jobPid() !== undefined) {
    console.log(label, 'is already registered. No changes made.');
    return;
  }
  execFileSync('npm', ['run', 'build'], { cwd: root, stdio: 'inherit' });
  // Keep npm's temporary PATH and credentials out of the job definition.
  const env = {
    PATH: [
      dirname(process.execPath),
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
      '/usr/sbin',
      '/sbin',
    ].join(':'),
  };
  for (const key of ['OCTAGON_ENV_FILE', 'OCTAGON_DB', 'OCTAGON_CONFIG']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  const entry = 'dist/octagon/main.js';
  execFileSync(process.execPath, [entry, '--check'], {
    cwd: root,
    env: { HOME: process.env.HOME, ...env },
    stdio: 'inherit',
  });
  mkdirSync(dirname(log), { recursive: true, mode: 0o700 });
  closeSync(openSync(log, 'a', 0o600));
  execFileSync(
    '/bin/launchctl',
    [
      'submit',
      '-l',
      label,
      '-o',
      log,
      '-e',
      log,
      '--',
      '/usr/bin/env',
      '-C',
      root,
      ...Object.entries(env).map(([key, value]) => key + '=' + value),
      process.execPath,
      entry,
    ],
    { stdio: 'inherit' },
  );
  console.log('Registered', label, 'for this login. Log:', log);
}

function running(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

async function unregister() {
  const pid = jobPid();
  if (pid === undefined) {
    console.log(label, 'is already unregistered.');
    return;
  }
  execFileSync('/bin/launchctl', ['remove', label], { stdio: 'inherit' });
  // remove returns before Octagon has necessarily released its SQLite lock.
  const deadline = Date.now() + 15000;
  while (jobPid() !== undefined || running(pid)) {
    if (Date.now() >= deadline)
      throw new Error(
        'Octagon is still stopping. Wait before editing the configuration.',
      );
    await delay(100);
  }
  console.log('Stopped and unregistered', label);
}

async function main(action) {
  if (process.platform !== 'darwin')
    throw new Error('These launchctl commands require macOS.');
  if (action === 'register') return register();
  if (action === 'unregister') return unregister();
  throw new Error('Use npm run macos:register or npm run macos:unregister');
}

main(process.argv[2]).catch((error) => {
  console.error('[octagon]', error.message);
  process.exitCode = 1;
});
