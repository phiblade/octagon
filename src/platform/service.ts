import { existsSync, statSync } from 'node:fs';
import { localEndpoint, participantTokens } from './config';
import { checkRoomBindings } from './bindings';
import { checkFingerprintKey } from './fingerprints';
import { CoordinationCore } from './core';
import { PlatformDatabase } from './database';
import type { RoomTransport } from './outer';
import { RoomDelivery } from './rooms';
import { createToolServer } from './http';
import { createCodexRuntime, savedCodexThread } from './codex';
import { createClaudeCodeRuntime } from './claude-code';
import { createKindroidRuntime, validateKindroidRuntime } from './kindroid';
import { createProvider } from './providers';
import { Scheduler } from './scheduler';
import type { AgentRuntime, PlatformConfig } from './types';

function validateSettings(config: PlatformConfig, env: NodeJS.ProcessEnv) {
  const tokens = participantTokens(config, env);
  for (const { runtime } of Object.values(config.participants)) {
    if (runtime.type === 'kindroid') validateKindroidRuntime(runtime, env);
    if (
      (runtime.type === 'codex' || runtime.type === 'claude_code') &&
      !statSync(runtime.workspace, { throwIfNoEntry: false })?.isDirectory()
    )
      throw new Error(
        `${runtime.type === 'codex' ? 'Codex' : 'Claude Code'} workspace must be an existing directory`,
      );
  }
  return tokens;
}

export function checkPlatform(
  config: PlatformConfig,
  env: NodeJS.ProcessEnv,
  storage?: PlatformDatabase,
) {
  const tokens = validateSettings(config, env);
  if (!storage && !existsSync(config.database_path)) return tokens;
  const reader = storage ?? new PlatformDatabase(config.database_path, 'read');
  const { db } = reader;
  try {
    checkRoomBindings(db, config);
    checkFingerprintKey(db);
    for (const [actor, { runtime }] of Object.entries(config.participants)) {
      if (runtime.type !== 'codex') continue;
      savedCodexThread(db, actor, runtime.workspace);
    }
  } finally {
    if (!storage) reader.close();
  }
  return tokens;
}

export async function startPlatform(
  config: PlatformConfig,
  env: NodeJS.ProcessEnv,
  options: {
    storage?: PlatformDatabase;
    fetch?: typeof fetch;
    roomTransport?: RoomTransport;
    log?: (event: string, agent: string) => void;
  } = {},
) {
  const tokens = validateSettings(config, env);
  const core = new CoordinationCore(config, Date.now, options.storage);
  let scheduler: Scheduler | undefined;
  let rooms: RoomDelivery | undefined;
  let stopping: Promise<void> | undefined;
  const server = createToolServer(config.server, tokens, {
    call(actor, name, input) {
      if (stopping) throw new Error('Service closing');
      const result = core.call(actor, name, input);
      if (name === 'send_message') {
        scheduler?.tick();
        if ('to' in input && input.to.startsWith('#'))
          void rooms?.publish(input.to.slice(1));
      }
      if (rooms && (name === 'check_messages' || name === 'get_history'))
        return rooms.read(result, name === 'get_history');
      return result;
    },
  });

  function close() {
    return (stopping ??= (async () => {
      try {
        const closing = await Promise.allSettled([
          server.close(),
          scheduler?.close(),
          rooms?.close(),
        ]);
        if (closing.some(({ status }) => status === 'rejected'))
          throw new Error('An Octagon runtime or transport failed to close');
      } finally {
        core.close();
      }
    })());
  }

  try {
    if (config.discord) {
      const transport =
        options.roomTransport ??
        (await import('./discord')).createDiscordTransport(
          env[config.discord.token_env]!,
        );
      rooms = new RoomDelivery(
        core,
        config,
        transport,
        () => scheduler?.tick(),
        options.log,
      );
      await rooms.connect();
    }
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
        case 'claude_code':
          runtimes[actor] = createClaudeCodeRuntime(runtime, common);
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
    rooms?.start();
    scheduler.tick();
    return {
      port: boundPort,
      close,
      review: () => scheduler!.review(),
      reviewPosts: () => core.outbox.review(),
      refreshRooms: () => rooms?.refresh(),
    };
  } catch (error) {
    await close();
    throw error;
  }
}
