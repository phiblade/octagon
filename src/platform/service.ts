import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { localEndpoint, participantTokens } from './config';
import { checkRoomBindings } from './bindings';
import { checkFingerprintKey } from './fingerprints';
import { CoordinationCore } from './core';
import { ChatCommands } from './commands';
import { chatSnapshot } from './chat';
import { PlatformDatabase } from './database';
import type { RoomTransport } from './outer';
import { RoomDelivery } from './rooms';
import { createToolServer } from './http';
import { createCodexRuntime, savedCodexThread } from './codex';
import { createCloudRuntime } from './cloud';
import { WorkspaceEnrollment } from './enrollment';
import { Provisioning } from './provisioning';
import { listenOperator } from './team-operator';
import { createClaudeCodeRuntime } from './claude-code';
import {
  createOpenCodeRuntime,
  checkOpenCode,
  type OpenCodeTurn,
} from './opencode';
import { createKindroidRuntime, validateKindroidRuntime } from './kindroid';
import { createProvider } from './providers';
import { Scheduler } from './scheduler';
import { projectInstructions } from './team-templates';
import type { AgentRuntime, PlatformConfig } from './types';

function validateSettings(config: PlatformConfig, env: NodeJS.ProcessEnv) {
  if (env.OCTAGON_CLOUD_URL)
    WorkspaceEnrollment.checkUrl(env.OCTAGON_CLOUD_URL);
  const tokens = participantTokens(config, env);
  for (const { runtime, token_env } of Object.values(config.participants)) {
    if (runtime.type === 'opencode')
      checkOpenCode(
        runtime,
        'http://127.0.0.1:' + config.server.port + '/mcp',
        token_env,
      );
    if (runtime.type === 'kindroid') validateKindroidRuntime(runtime, env);
    if (runtime.type === 'codex_cloud' && runtime.steer_command) {
      if (!statSync(runtime.steer_command, { throwIfNoEntry: false })?.isFile())
        throw new Error('Codex Cloud steer_command must be an executable file');
      accessSync(runtime.steer_command, constants.X_OK);
    }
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
  let commands: ChatCommands | undefined;
  let ready = false;
  let rooms: RoomDelivery | undefined;
  let stopping: Promise<void> | undefined;
  const openCodeTurns = new Map<string, OpenCodeTurn>();
  let provisioning: Provisioning | undefined;
  let closeOperator: (() => void) | undefined;
  const enrollment =
    options.storage && env.OCTAGON_CLOUD_URL
      ? new WorkspaceEnrollment(env.OCTAGON_CLOUD_URL, core)
      : undefined;
  const cloud = new Map<string, string>();
  for (const [actor, { runtime }] of Object.entries(config.participants))
    if (runtime.type === 'codex_cloud' || runtime.type === 'claude_cloud')
      cloud.set(actor, runtime.token_sha256);
  const server = createToolServer(
    config.server,
    tokens,
    {
      call(actor, name, input) {
        if (stopping || !ready) throw new Error('Service unavailable');
        const invoke = () => core.call(actor, name, input);
        const turn = openCodeTurns.get(actor);
        const result = turn ? turn.call(name, input, invoke) : invoke();
        if (name === 'send_message') {
          scheduler?.tick();
          if ('to' in input && input.to.startsWith('#'))
            void rooms?.publish(input.to.slice(1));
        }
        if (rooms && (name === 'check_messages' || name === 'get_history'))
          return rooms.read(result, name === 'get_history');
        return result;
      },
    },
    cloud,
    (actor, room, text) => {
      if (stopping || !ready || !commands)
        throw new Error('Service unavailable');
      const result = commands.privateCommand(actor, room, text);
      scheduler?.tick();
      if ('id' in result) void rooms?.publish(room);
      return result;
    },
    (actor) => {
      if (stopping || !ready || !scheduler)
        throw new Error('Service unavailable');
      return chatSnapshot(config, core, scheduler, actor);
    },
    enrollment,
  );

  function close() {
    return (stopping ??= (async () => {
      try {
        closeOperator?.();
        const closing = await Promise.allSettled([
          provisioning?.close(),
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
    }
    const runtimes: Record<string, AgentRuntime> = {};
    const { host, public_url } = config.server;
    const boundPort = await server.listen();
    const mcpUrl =
      (public_url ?? `http://${localEndpoint(host)}:${boundPort}`) + '/mcp';

    function instructions(actor: string) {
      return [
        config.roles[config.participants[actor].role].instructions,
        projectInstructions(config, actor),
      ]
        .filter(Boolean)
        .join('\n');
    }

    for (const [actor, { runtime }] of Object.entries(config.participants)) {
      const common = {
        token: tokens.get(actor)!,
        instructions: instructions(actor),
        mcpUrl,
      };
      switch (runtime.type) {
        case 'opencode':
          runtimes[actor] = createOpenCodeRuntime(runtime, {
            ...common,
            actor,
            tokenEnv: config.participants[actor].token_env,
            turns: openCodeTurns,
            pending: () => core.pending(actor).map(({ id }) => id),
            mcpUrl: 'http://127.0.0.1:' + boundPort + '/mcp',
            log: options.log,
          });
          break;
        case 'manual':
          break;
        case 'kindroid':
          runtimes[actor] = createKindroidRuntime(runtime, env, options.fetch);
          break;
        case 'codex':
          runtimes[actor] = createCodexRuntime(core.db, actor, runtime, common);
          break;
        case 'codex_cloud':
        case 'claude_cloud':
          runtimes[actor] = createCloudRuntime(
            runtime,
            common.instructions,
            (event) => options.log?.(event, actor),
          );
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
    commands = new ChatCommands(config, core, scheduler);
    core.ingress.onCommand = (actor, room, post, afterCommit) => {
      const result = commands!.execute(
        { actor, room, externalAuthor: post.author, afterCommit },
        post.text,
      );
      if (!result) return;
      if ('reply' in result) {
        core.outbox.respond(room, result.reply);
        return;
      }
      return result;
    };
    await rooms?.connect();
    if (enrollment && options.storage) {
      provisioning = new Provisioning({
        storage: options.storage,
        config,
        env,
        enrollment,
        publish(next, actor) {
          // Preserve the config reference and every existing runtime/flight.
          Object.assign(config, next);
          for (const [id, token] of participantTokens(config, env))
            tokens.set(id, token);
          if (actor) {
            const { runtime } = config.participants[actor];
            if (
              runtime.type === 'codex_cloud' ||
              runtime.type === 'claude_cloud'
            ) {
              cloud.set(actor, runtime.token_sha256);
              runtimes[actor] = createCloudRuntime(
                runtime,
                instructions(actor),
                (event) => options.log?.(event, actor),
              );
            }
          }
          server.refreshCredentials();
          scheduler?.tick();
        },
      });
      closeOperator = await listenOperator(options.storage.path, (input) =>
        provisioning!.run(input),
      );
    }
    ready = true;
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
