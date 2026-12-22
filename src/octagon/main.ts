import { config as loadEnv } from 'dotenv';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { databasePath } from '../platform/config';
import {
  readConfigDocument,
  resolveCredentials,
  validateConfig,
} from './config';
import { localFailure } from './diagnostics';

function readConfiguration(path: string) {
  let source: string;
  try {
    source = readFileSync(path, 'utf8');
  } catch {
    throw new Error(
      'Cannot read version 7 YAML. For version 8 use npm run init:platform or npm run config -- import FILE',
    );
  }
  return readConfigDocument(source);
}

export function loadOctagonConfig(
  path: string,
  value = readConfiguration(path),
) {
  const config = validateConfig(value);
  const configDirectory = dirname(resolve(path));
  config.database_path = resolve(configDirectory, config.database_path);
  for (const agent of Object.values(config.agents))
    if (agent.agent.workspace)
      agent.agent.workspace = resolve(configDirectory, agent.agent.workspace);
  return config;
}

export async function main(args = process.argv.slice(2)): Promise<void> {
  if (args.length === 1 && args[0] === '--help') {
    console.log(
      'Use npm start or npm run check:octagon. Version 8 also supports npm start -- --review, --resolve ID, --retry ID, --reset-thread ALIAS, --review-posts, --retry-post PART_ID, --drop-post PART_ID or --confirm-post PART_ID MESSAGE_ID while stopped.\nOCTAGON_DB defaults to data/platform.sqlite. Use npm run config -- --help for settings. OCTAGON_CONFIG selects legacy version 7 YAML. OCTAGON_ENV_FILE defaults to .env.',
    );
    return;
  }
  loadEnv({ path: process.env.OCTAGON_ENV_FILE ?? '.env' });
  const path = process.env.OCTAGON_CONFIG ?? 'octagon.yaml';
  const database = databasePath();
  if (
    process.env.OCTAGON_DB !== undefined ||
    existsSync(database) ||
    !existsSync(path)
  ) {
    const { platformMain } = await import('../platform/main');
    return platformMain(database, args);
  }
  const document = readConfiguration(path);
  if (
    document &&
    typeof document === 'object' &&
    'version' in document &&
    document.version === 8
  ) {
    throw new Error(
      'Version 8 YAML is import-only. Run npm run config -- import FILE before starting Octagon',
    );
  }
  if (args.length > 1 || (args.length && args[0] !== '--check'))
    throw new Error('Usage: npm start [-- --check|--help]');
  const config = loadOctagonConfig(path, document);
  resolveCredentials(config, process.env);
  if (args[0] === '--check') {
    console.log(
      '[octagon] configuration and credential references are valid; no database opened or network connections made',
    );
    return;
  }
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const armDeadline = () => {
    if (deadline) return;
    deadline = setTimeout(() => {
      console.error(
        '[octagon] shutdown grace period expired; unfinished work will reconcile on restart',
      );
      process.exit(1);
    }, config.runtime.shutdown_timeout_ms);
    deadline.unref();
  };
  const { createConversationBridge } = await import('./conversations');
  let live: ReturnType<typeof createConversationBridge>;
  try {
    live = createConversationBridge(config, process.env, {
      onStopping: armDeadline,
    });
  } catch (error) {
    throw localFailure('Cannot initialize Octagon', error);
  }
  const stop = () => {
    armDeadline();
    void live.stop().catch(() => {
      process.exitCode = 1;
    });
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    await live.start();
    await live.closed;
  } finally {
    stop();
    await live.stop();
    if (deadline) clearTimeout(deadline);
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

if (require.main === module)
  void main().catch((error) => {
    console.error(
      '[octagon]',
      error instanceof Error ? error.message : 'Startup failed',
    );
    process.exitCode = 1;
  });
