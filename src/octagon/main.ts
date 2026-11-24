import { config as loadEnv } from 'dotenv';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseConfig, resolveCredentials } from './config';
import { createConversationBridge } from './conversations';

export function loadOctagonConfig(path: string) {
  let source: string;
  try {
    source = readFileSync(path, 'utf8');
  } catch {
    throw new Error(
      'Cannot read Octagon YAML; copy octagon.example.yaml to octagon.yaml or set OCTAGON_CONFIG',
    );
  }
  const config = parseConfig(source);
  const configDirectory = dirname(resolve(path));
  config.database_path = resolve(configDirectory, config.database_path);
  for (const agent of Object.values(config.agents))
    if (agent.agent.workspace)
      agent.agent.workspace = resolve(configDirectory, agent.agent.workspace);
  return config;
}

export async function main(args = process.argv.slice(2)): Promise<void> {
  if (
    args.length > 1 ||
    args.some((arg) => !['--check', '--help'].includes(arg))
  )
    throw new Error('Usage: npm start [-- --check|--help]');
  if (args[0] === '--help') {
    console.log(
      'Octagon: npm start; npm run check:octagon validates configuration without connecting.\nOCTAGON_CONFIG defaults to octagon.yaml; OCTAGON_ENV_FILE defaults to .env.',
    );
    return;
  }
  loadEnv({ path: process.env.OCTAGON_ENV_FILE ?? '.env' });
  const config = loadOctagonConfig(
    process.env.OCTAGON_CONFIG ?? 'octagon.yaml',
  );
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
  let live: ReturnType<typeof createConversationBridge>;
  try {
    live = createConversationBridge(config, process.env, {
      onStopping: armDeadline,
    });
  } catch {
    throw new Error(
      'Cannot initialize Octagon; check database path, ownership, schema and roster compatibility',
    );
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
