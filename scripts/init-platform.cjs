const { randomBytes } = require('node:crypto');
const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { parse } = require('yaml');

// Deliberately keep an existing Discord configuration and credentials untouched.
if (existsSync('octagon.yaml') || existsSync('.env')) {
  console.error(
    'Existing octagon.yaml or .env detected. See docs/platform-setup.md for side-by-side setup.',
  );
  process.exitCode = 1;
} else {
  const config = readFileSync(
    join(__dirname, '..', 'platform.example.yaml'),
    'utf8',
  );
  const secrets = Object.values(parse(config).participants)
    .map(
      ({ token_env }) =>
        token_env + '=' + randomBytes(32).toString('base64url'),
    )
    .join('\n');
  const options = { flag: 'wx', mode: 0o600 };
  writeFileSync('.env', secrets + '\n', options);
  writeFileSync('octagon.yaml', config, options);
  console.log(
    'Created octagon.yaml and .env with three local identities. Run npm start.',
  );
}
