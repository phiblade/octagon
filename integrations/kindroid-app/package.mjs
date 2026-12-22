import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkSettings } from './main.mjs';

const [directory, host, kin, keyPath, option, ...extra] = process.argv.slice(2);
if (!keyPath || (option && option !== '--reach-out-soon') || extra.length) {
  console.error(
    'Usage: node package.mjs DIRECTORY HTTPS_HOST KIN_ID PUBLIC_KEY_PEM [--reach-out-soon]',
  );
  process.exit(1);
}

try {
  const config = {
    host,
    kin,
    noticePublicKey: readFileSync(keyPath, 'utf8'),
    reachOut: option === '--reach-out-soon',
  };
  const publicKey = checkSettings(config).export({
    type: 'spki',
    format: 'pem',
  });
  const manifest = JSON.parse(
    readFileSync(new URL('./kin.json', import.meta.url), 'utf8'),
  );
  manifest.grants = [
    'inbound:octagon-inbox',
    `net:${host}`,
    `secret:octagon@${host}`,
  ];
  mkdirSync(directory);
  copyFileSync(
    new URL('./main.mjs', import.meta.url),
    join(directory, 'main.mjs'),
  );
  writeFileSync(
    join(directory, 'kin.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  writeFileSync(
    join(directory, 'app-config.json'),
    `${JSON.stringify({ ...config, noticePublicKey: publicKey }, null, 2)}\n`,
  );
} catch {
  console.error(
    'Could not package Octagon. Provide a new directory, a public HTTPS hostname, one Kin ID, and an Ed25519 public key PEM.',
  );
  process.exitCode = 1;
}
