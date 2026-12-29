const { randomBytes } = require('node:crypto');
const {
  existsSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} = require('node:fs');
const { join } = require('node:path');
const { parse } = require('yaml');
const { databasePath } = require('../dist/platform/config');
const { importSettings } = require('../dist/platform/settings');

function initialize() {
  const envFile = process.env.OCTAGON_ENV_FILE ?? '.env';
  const database = databasePath();
  if (existsSync('octagon.yaml') || existsSync(envFile) || existsSync(database))
    throw new Error(
      'Existing database, environment or octagon.yaml detected. Use npm run config -- import FILE to upgrade or see docs/platform-setup.md for side-by-side setup.',
    );
  const example = join(__dirname, '..', 'platform.example.yaml');
  const participants = parse(readFileSync(example, 'utf8')).participants;
  const secrets = Object.values(participants)
    .map(
      ({ token_env }) =>
        token_env + '=' + randomBytes(32).toString('base64url'),
    )
    .join('\n');
  writeFileSync(envFile, secrets + '\n', { mode: 0o600, flag: 'wx' });
  try {
    importSettings(example, false, database);
  } catch (error) {
    unlinkSync(envFile);
    throw error;
  }
  console.log(
    'Created a local team in',
    database,
    'and three tokens in',
    envFile,
  );
}

try {
  initialize();
} catch (error) {
  console.error('[octagon]', error.message);
  process.exitCode = 1;
}
