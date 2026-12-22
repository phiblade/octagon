import { existsSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { localEndpoint, participantTokens } from './config';
import { CoordinationCore } from './core';
import { createToolServer } from './http';
import { createCodexRuntime, savedCodexThread } from './codex';
import { createKindroidRuntime, validateKindroidRuntime } from './kindroid';
import { createProvider } from './providers';
import { Scheduler } from './scheduler';
import type { AgentRuntime, PlatformConfig } from './types';

function validateSettings(config: PlatformConfig, env: NodeJS.ProcessEnv) {
  const tokens = participantTokens(config, env);
  for (const { runtime } of Object.values(config.participants)) {
    if (runtime.type === 'kindroid') validateKindroidRuntime(runtime, env);
    if (
      runtime.type === 'codex' &&
      !statSync(runtime.workspace, { throwIfNoEntry: false })?.isDirectory()
    )
      throw new Error('Codex workspace must be an existing directory');
  }
  return tokens;
}

export function checkPlatform(config: PlatformConfig, env: NodeJS.ProcessEnv) {
  const tokens = validateSettings(config, env);
  if (!existsSync(config.database_path)) return tokens;
  let db: DatabaseSync | undefined;
  try {
    for (const [actor, { runtime }] of Object.entries(config.participants)) {
      if (runtime.type !== 'codex') continue;
      db ??= new DatabaseSync(config.database_path, { readOnly: true });
      savedCodexThread(db, actor, runtime.workspace);
    }
  } finally {
    db?.close();
  }
  return tokens;
}

export async function startPlatform(
  config: PlatformConfig,
  env: NodeJS.ProcessEnv,
  options: {
    fetch?: typeof fetch;
    log?: (event: string, agent: string) => void;
  } = {},
) {
  const tokens = validateSettings(config, env);
  const core = new CoordinationCore(config);
  let scheduler: Scheduler | undefined;
  const server = createToolServer(config.server, tokens, {
    call(actor, name, input) {
      const result = core.call(actor, name, input);
      if (name === 'send_message') scheduler?.tick();
      return result;
    },
  });
  let stopping: Promise<void> | undefined;

  function close() {
    return (stopping ??= (async () => {
      try {
        await server.close();
      } finally {
        try {
          await scheduler?.close();
        } finally {
          core.close();
        }
      }
    })());
  }

  try {
    const runtimes: Record<string, AgentRuntime> = {};
    const { host, public_url } = config.server;
    const boundPort = await server.listen();
    const mcpUrl =
      (public_url ?? `http://${localEndpoint(host)}:${boundPort}`) + '/mcp';
    for (const [actor, { runtime, role }] of Object.entries(
      config.participants,
    )) {
      const common = {
        token: tokens.get(actor)!,
        instructions: config.roles[role].instructions,
        mcpUrl,
      };
      switch (runtime.type) {
        case 'manual':
          break;
        case 'kindroid':
          runtimes[actor] = createKindroidRuntime(runtime, env, options.fetch);
          break;
        case 'codex':
          runtimes[actor] = createCodexRuntime(core.db, actor, runtime, common);
          break;
        default:
          runtimes[actor] = createProvider(runtime, {
            ...common,
            env,
            fetch: options.fetch,
            onTokenLimit: () => options.log?.('turn_token_limit', actor),
          });
      }
    }
    scheduler = new Scheduler(core, runtimes, options.log);
    scheduler.tick();
    return { port: boundPort, close, review: () => scheduler!.review() };
  } catch (error) {
    await close();
    throw error;
  }
}
