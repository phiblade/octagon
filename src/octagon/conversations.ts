import { Client, ClientEvents, Events } from 'discord.js';
import { Clock } from '../native/types';
import { systemClock } from '../native/delivery';
import { OctagonConfig, resolveCredentials, validateConfig } from './config';
import { externalFailure } from './diagnostics';
import {
  allowsDiscordDM,
  registeredAgentForBot,
  startupDiscordDMs,
} from './dm-policy';
import {
  connectOctagonDiscord,
  createDiscordClient,
  createDiscordStatusTransport,
  DiscordDirectBinding,
  discordDirectConversation,
} from './discord';
import { createAgentBinding } from './provider';
import { initializeOpenAIIdentities } from './openai-identity';
import { GptPlanCloudPool } from './gpt-plan-cloud';
import { GptPlanLocalPool } from './gpt-plan';
import { Log, ConversationRuntime } from './runtime';
import { AgentStatusCoordinator } from './status';
import { ConversationStore } from './store';

interface Scope {
  key: string;
  store: ConversationStore;
  discord: ReturnType<typeof connectOctagonDiscord>;
  runtime: ConversationRuntime;
}

/** Preserve independent DM histories while serializing each agent's provider conversation. */
export function createConversationBridge(
  input: OctagonConfig,
  env: Record<string, string | undefined>,
  options: {
    clients?: Record<string, Client>;
    clock?: Clock;
    fetch?: typeof fetch;
    log?: Log;
    onStopping?: () => void;
  } = {},
) {
  const config = validateConfig(input),
    credentials = resolveCredentials(config, env);
  const ids = Object.keys(config.agents);
  const clients =
    options.clients ??
    Object.fromEntries(ids.map((id) => [id, createDiscordClient()]));
  if (ids.some((id) => !clients[id])) throw new Error('Missing Discord client');
  const clock = options.clock ?? systemClock;
  const log =
    options.log ?? ((event, detail) => console.log('[octagon]', event, detail));
  const discordStatus = createDiscordStatusTransport(clients, log);
  const statuses = new AgentStatusCoordinator(discordStatus);
  const scopes: Scope[] = [];
  const abort = new AbortController();
  let running = false,
    stopped = false,
    failed = false;
  let starting: Promise<void> | undefined, stopping: Promise<void> | undefined;
  let resolveClosed!: () => void, rejectClosed!: (e: Error) => void;
  const closed = new Promise<void>((resolve, reject) => {
    resolveClosed = resolve;
    rejectClosed = reject;
  });
  void closed.catch(() => {});
  const scopedConfig = (selected: string[]): OctagonConfig => {
    const result = structuredClone(config);
    result.agents = Object.fromEntries(
      selected.map((id) => [id, structuredClone(config.agents[id])]),
    );
    return result;
  };
  const ledgerConfig = structuredClone(config);
  ledgerConfig.agents = {};
  // One connection owns all conversation scopes and the account-wide rate ledger.
  const root = new ConversationStore(
    config.database_path,
    ledgerConfig,
    () => clock.now(),
    undefined,
    undefined,
    { scope: 'ledger' },
  );
  const gptPlanLocal = new GptPlanLocalPool(config, root, {
    signal: abort.signal,
    timeoutMs: config.runtime.provider_timeout_ms,
    secretValues: Object.fromEntries(
      Object.entries(credentials).map(([id, value]) => [id, value.secrets]),
    ),
  });
  const gptPlanCloud = new GptPlanCloudPool(config, root, {
    signal: abort.signal,
    timeoutMs: config.runtime.provider_timeout_ms,
  });
  const wake = () => {
    if (running && !stopped) scopes.forEach((s) => s.runtime.wake());
  };
  const fatal = () => {
    failed = true;
    void stop();
  };
  const scopeLog =
    (key: string): Log =>
    (event, detail) => {
      log(event, { ...detail, conversation: key });
      if (event === 'fatal') fatal();
    };
  const canGenerate = (agent: string, own: ConversationStore) => {
    if (
      scopes.some((scope) => {
        if (scope.store === own || !scope.store.config.agents[agent])
          return false;
        const batch = scope.store.active(agent);
        return (
          batch &&
          (batch.state === 'in_flight' ||
            batch.state === 'uncertain' ||
            (batch.state === 'blocked' &&
              (batch.checks > 0 ||
                batch.error !== 'Permanent provider rejection')))
        );
      })
    )
      return false;
    // Oldest due DM goes first. Unknown provider outcomes retain ownership above.
    if (own.active(agent)) return true;
    const due = scopes
      .filter((scope) => {
        if (
          !scope.store.config.agents[agent] ||
          !scope.discord.available(agent) ||
          scope.store.state().recovering
        )
          return false;
        const batch = scope.store.active(agent);
        if (batch?.state === 'confirmed') return false;
        const at = scope.store.nextDue(agent);
        return at !== null && at <= clock.now();
      })
      .sort((a, b) => a.store.nextDue(agent)! - b.store.nextDue(agent)!);
    return !due.length || due[0].store === own;
  };
  const add = (channel: string, selected: string[], userId: string): Scope => {
    const agent = selected[0];
    const binding: DiscordDirectBinding = {
      agent,
      botId: config.agents[agent].discord_bot_id,
      channelId: channel,
      userId,
    };
    const conversation = discordDirectConversation(binding);
    const key = conversation.id;
    const existing = scopes.find((scope) => scope.key === key);
    if (existing) return existing;
    const c = scopedConfig(selected);
    const store = new ConversationStore(
      config.database_path,
      c,
      () => clock.now(),
      undefined,
      conversation,
      { scope: key, shared: root },
    );
    const status = statuses.reporter(agent, key);
    let discord: ReturnType<typeof connectOctagonDiscord>;
    try {
      discord = connectOctagonDiscord(store, binding, wake, {
        clients,
        clock,
        log: scopeLog(key),
        onFatal: fatal,
        sharedClients: true,
        status: discordStatus,
      });
      const runtime = new ConversationRuntime(
        store,
        Object.fromEntries(
          selected.map((id) => [
            id,
            {
              ...createAgentBinding(
                store,
                id,
                credentials[id].providerApiKey,
                {
                  fetch: options.fetch,
                  now: () => clock.now(),
                  timeoutMs: config.runtime.provider_timeout_ms,
                  signal: abort.signal,
                  gptPlanLocal,
                  gptPlanCloud,
                },
                root,
              ),
              publication: discord.publication,
              status,
              available: () => running && discord.available(id),
              canGenerate: () => canGenerate(id, store),
            },
          ]),
        ),
        clock,
        scopeLog(key),
        wake,
      );
      const scope = { key, store, discord, runtime };
      scopes.push(scope);
      return scope;
    } catch (e) {
      status.close();
      store.close();
      throw e;
    }
  };
  const open = async (
    agent: string,
    userId: string,
  ): Promise<Scope | undefined> => {
    // Discord cannot create bot-to-bot DMs. Registered bot IDs are retained as
    // internal routing permissions for the agent-to-agent outbox.
    if (registeredAgentForBot(config, userId)) return undefined;
    try {
      const channel = await clients[agent].users.createDM(userId);
      if (stopped) return undefined;
      return add(channel.id, [agent], userId);
    } catch (error) {
      throw externalFailure(
        `Cannot open Discord DM for agent ${agent} and user ${userId}`,
        error,
      );
    }
  };
  // Buffer events during channel discovery so fresh-DM boundaries aren't lost.
  const buffered: {
    agent: string;
    client: Client;
    message: ClientEvents[Events.MessageCreate][0];
  }[] = [];
  const bufferedEdits: {
    client: Client;
    args: ClientEvents[Events.MessageUpdate];
  }[] = [];
  const bufferedDeletes: {
    client: Client;
    message: ClientEvents[Events.MessageDelete][0];
  }[] = [];
  const scopeKey = (agent: string, userId: string) =>
    `discord:direct:${agent}:${userId}`;
  const removeDiscovery = ids.map((id) => {
    const client = clients[id];
    const listener = (message: ClientEvents[Events.MessageCreate][0]) => {
      if (stopped || message.inGuild()) return;
      const userId = message.author.id;
      if (!allowsDiscordDM(config, id, userId)) return;
      if (scopes.some((scope) => scope.key === scopeKey(id, userId))) return;
      if (!running) {
        buffered.push({ agent: id, client, message });
        return;
      }
      try {
        const scope = add(message.channelId, [id], userId);
        root.registerConversations([
          ...new Set([
            ...root.registeredConversations(),
            ...scopes.map((item) => item.key),
          ]),
        ]);
        scope.discord.refresh();
        void scope.discord.whenReady
          .then(() => {
            if (stopped) return;
            scope.runtime.start();
            client.emit(Events.MessageCreate, message);
          })
          .catch(() => fatal());
      } catch {
        fatal();
      }
    };
    client.on(Events.MessageCreate, listener);
    const edit = (...args: ClientEvents[Events.MessageUpdate]) => {
      if (!running && !stopped && !args[1].inGuild())
        bufferedEdits.push({ client, args });
    };
    const remove = (message: ClientEvents[Events.MessageDelete][0]) => {
      if (!running && !stopped && !message.inGuild())
        bufferedDeletes.push({ client, message });
    };
    client.on(Events.MessageUpdate, edit);
    client.on(Events.MessageDelete, remove);
    return () => {
      client.off(Events.MessageCreate, listener);
      client.off(Events.MessageUpdate, edit);
      client.off(Events.MessageDelete, remove);
    };
  });

  async function stop(): Promise<void> {
    if (stopping) return stopping;
    stopped = true;
    running = false;
    abort.abort();
    options.onStopping?.();
    removeDiscovery.forEach((remove) => remove());
    stopping = (async () => {
      const results = [
        ...(await Promise.allSettled([
          gptPlanLocal.close(),
          Promise.resolve(gptPlanCloud.close()),
        ])),
        ...(await Promise.allSettled(scopes.map((s) => s.runtime.stop()))),
        ...(await Promise.allSettled(scopes.map((s) => s.discord.stop()))),
        ...(await Promise.allSettled(ids.map((id) => clients[id].destroy()))),
      ];
      let cleanupFailed = results.some(
        (result) => result.status === 'rejected',
      );
      for (const store of new Set([root, ...scopes.map((s) => s.store)])) {
        try {
          store.close();
        } catch {
          cleanupFailed = true;
        }
      }
      if (cleanupFailed) throw new Error('Conversation bridge shutdown failed');
      log('stopped', {});
      if (failed)
        rejectClosed(new Error('Conversation bridge stopped after a failure'));
      else resolveClosed();
    })().catch(() => {
      rejectClosed(new Error('Conversation bridge shutdown failed'));
    });
    return stopping;
  }

  return {
    closed,
    stop,
    scopes,
    start(): Promise<void> {
      if (starting) return starting;
      if (stopped) return Promise.reject(new Error('Bridge is stopped'));
      starting = (async () => {
        let cancel: (() => void) | undefined;
        try {
          await initializeOpenAIIdentities(
            config,
            Object.fromEntries(
              Object.entries(credentials).map(([id, value]) => [
                id,
                value.providerApiKey,
              ]),
            ),
            root,
            {
              fetch: options.fetch,
              timeoutMs: config.runtime.provider_timeout_ms,
              signal: abort.signal,
              secretValues: Object.fromEntries(
                Object.entries(credentials).map(([id, value]) => [
                  id,
                  value.secrets,
                ]),
              ),
            },
          );
          await gptPlanLocal.initialize();
          await gptPlanCloud.initialize();
          const deadline = new Promise<never>((_, reject) => {
            cancel = clock.schedule(
              config.runtime.discord_ready_timeout_ms,
              () => reject(new Error('Discord startup timed out')),
            );
          });
          await Promise.race([
            (async () => {
              await Promise.all(
                ids.map(async (id) => {
                  try {
                    await clients[id].login(credentials[id].discordBotToken);
                  } catch (error) {
                    throw externalFailure(
                      `Discord login failed for agent ${id}`,
                      error,
                    );
                  }
                }),
              );
              if (stopped) return;
              for (const [agent, settings] of Object.entries(config.agents))
                for (const userId of settings.dm_whitelist ?? []) {
                  const peer = registeredAgentForBot(config, userId);
                  if (peer && allowsDiscordDM(config, agent, userId))
                    log('internal_dm_route_deferred', {
                      agent,
                      peer,
                      reason: 'agent outbox is not implemented yet',
                    });
                }
              const registered = root.registeredConversations();
              for (const { agent, userId } of startupDiscordDMs(
                config,
                registered,
              ))
                await open(agent, userId);
              for (const { agent, message } of buffered)
                if (
                  !message.inGuild() &&
                  allowsDiscordDM(config, agent, message.author.id)
                )
                  add(message.channelId, [agent], message.author.id);
              root.registerConversations([
                ...new Set([
                  ...registered,
                  ...scopes.map((scope) => scope.key),
                ]),
              ]);
              const creates = buffered.splice(0);
              const edits = bufferedEdits.splice(0);
              const deletes = bufferedDeletes.splice(0);
              scopes.forEach((s) => s.discord.refresh());
              await Promise.all(scopes.map((s) => s.discord.whenReady));
              if (stopped) return;
              running = true;
              scopes.forEach((s) => s.runtime.start());
              for (const { client, message } of creates)
                client.emit(Events.MessageCreate, message);
              for (const { client, args } of edits)
                client.emit(Events.MessageUpdate, ...args);
              for (const { client, message } of deletes)
                client.emit(Events.MessageDelete, message);
              log('ready', {
                agents: ids.length,
                conversations: scopes.length,
              });
            })(),
            deadline,
          ]);
        } catch (e) {
          failed = true;
          await stop();
          throw e;
        } finally {
          cancel?.();
        }
      })();
      return starting;
    },
  };
}
