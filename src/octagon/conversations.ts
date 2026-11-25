import { Client, ClientEvents, Events } from 'discord.js';
import { Clock, PermanentFailure } from '../native/types';
import { systemClock } from '../native/delivery';
import { OctagonConfig, resolveCredentials, validateConfig } from './config';
import { externalFailure } from './diagnostics';
import {
  allowsDiscordDM,
  discordDirectRoute,
  permittedDiscordRecipients,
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
import {
  connectOctagonDiscordRoom,
  DiscordRoomBinding,
  discordRoomConversation,
} from './discord-room';
import { createAgentBinding } from './provider';
import {
  agentDirectConversation,
  agentDirectRoute,
  permittedAgentTargets,
} from './agent-routing';
import { initializeOpenAIIdentities } from './openai-identity';
import {
  allowsRoom,
  permittedRoomTargets,
  resolveRoom,
  roomParticipants,
} from './room-policy';
import { GptPlanCloudPool } from './gpt-plan-cloud';
import { GptPlanLocalPool } from './gpt-plan';
import { Log, ConversationRuntime } from './runtime';
import { AgentStatusCoordinator } from './status';
import { ConversationStore } from './store';
import { Publication, PublicationTransport } from './hub';

interface Scope {
  key: string;
  store: ConversationStore;
  runtime: ConversationRuntime;
  publication?: PublicationTransport;
  publications?: Record<string, PublicationTransport>;
  available(agent: string): boolean;
  refresh(): void;
  whenReady: Promise<void>;
  stop(): Promise<void>;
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
  const roomScopes = new Map<string, Scope>();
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
  root.syncRoles(config);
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
  const previousContacts = new Map<string, Set<string>>();
  const recordAgentContact = (recipient: string, sender: string) => {
    const contacts = previousContacts.get(recipient) ?? new Set<string>();
    contacts.add(sender);
    previousContacts.set(recipient, contacts);
  };
  const canMessageAgent = (from: string, to: string) =>
    permittedAgentTargets(
      config,
      from,
      [...(previousContacts.get(from) ?? [])],
    ).includes(to);
  const admittedDiscordUsers = (agent: string) =>
    root
      .registeredConversations()
      .map(discordDirectRoute)
      .flatMap((route) => (route?.agent === agent ? [route.userId] : []));
  const discordRecipients = (agent: string) =>
    permittedDiscordRecipients(config, agent, admittedDiscordUsers(agent));
  const canMessageDiscordUser = (agent: string, userId: string) =>
    discordRecipients(agent).includes(userId);
  const messageRecipients = (agent: string) =>
    [
      ...new Set([
        ...permittedAgentTargets(
          config,
          agent,
          [...(previousContacts.get(agent) ?? [])],
        ).map((target) => `@${target}`),
        ...discordRecipients(agent).map((target) => `@${target}`),
        ...permittedRoomTargets(config, agent),
      ]),
    ].sort();
  const resolveMessageTarget = (from: string, to: string) => {
    if (!messageRecipients(from).includes(to)) return undefined;
    const reference = to.slice(1);
    if (to.startsWith('@')) {
      const registered = registeredAgentForBot(config, reference);
      const agent =
        registered ?? (config.agents[reference] ? reference : undefined);
      if (agent)
        return canMessageAgent(from, agent)
          ? { type: 'agent' as const, agent }
          : undefined;
      return /^[1-9]\d{0,19}$/.test(reference) &&
        canMessageDiscordUser(from, reference)
        ? { type: 'user' as const, protocol: 'discord', user: reference }
        : undefined;
    }
    if (to.startsWith('#')) {
      const room = resolveRoom(config, reference);
      return room && allowsRoom(config, room, from)
        ? { type: 'room' as const, room }
        : undefined;
    }
    return undefined;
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
          !scope.available(agent) ||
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
  const internalRemoteId = (scope: Scope, publication: Publication) =>
    `${scope.key}:${publication.id}`;
  const deliverInternal = async (
    sender: string,
    recipient: string,
    publication: Publication,
  ) => {
    if (!canMessageAgent(sender, recipient))
      throw new PermanentFailure('Internal agent route is not permitted');
    const scope = addInternal(recipient, sender);
    scope.store.receiveAgentMessage(
      publication.id,
      sender,
      publication.content,
      clock.now(),
    );
    recordAgentContact(recipient, sender);
    scope.runtime.wake();
    return { remoteId: internalRemoteId(scope, publication) };
  };
  const reconcileInternal = async (
    sender: string,
    recipient: string,
    publication: Publication,
  ) => {
    const scope = addInternal(recipient, sender);
    if (
      scope.store.hasAgentMessage(publication.id, sender, publication.content)
    ) {
      recordAgentContact(recipient, sender);
      return {
        status: 'found' as const,
        result: { remoteId: internalRemoteId(scope, publication) },
      };
    }
    if (!canMessageAgent(sender, recipient))
      throw new PermanentFailure('Internal agent route is not permitted');
    return { status: 'unknown' as const };
  };
  let openDiscordUser: (
    agent: string,
    userId: string,
  ) => Promise<Scope | undefined>;
  const withoutDestination = (publication: Publication): Publication => {
    const copy = { ...publication };
    delete copy.destination;
    return copy;
  };
  const deliverDiscordUser = async (
    sender: string,
    userId: string,
    publication: Publication,
  ) => {
    const registered = registeredAgentForBot(config, userId);
    if (registered) return deliverInternal(sender, registered, publication);
    if (!canMessageDiscordUser(sender, userId))
      throw new PermanentFailure('Discord user route is not permitted');
    const scope = await openDiscordUser(sender, userId);
    if (!scope?.publication)
      throw new PermanentFailure('Discord user route is unavailable');
    scope.store.expectOwnMessage(publication.nonce, sender);
    return scope.publication.publish(scope.key, withoutDestination(publication));
  };
  const reconcileDiscordUser = async (
    sender: string,
    userId: string,
    publication: Publication,
  ) => {
    const registered = registeredAgentForBot(config, userId);
    if (registered) return reconcileInternal(sender, registered, publication);
    if (!canMessageDiscordUser(sender, userId))
      throw new PermanentFailure('Discord user route is not permitted');
    const scope = await openDiscordUser(sender, userId);
    if (!scope?.publication)
      throw new PermanentFailure('Discord user route is unavailable');
    scope.store.expectOwnMessage(publication.nonce, sender);
    return scope.publication.reconcile(
      scope.key,
      withoutDestination(publication),
    );
  };
  const deliverRoom = async (
    sender: string,
    roomId: string,
    publication: Publication,
  ) => {
    if (!allowsRoom(config, roomId, sender))
      throw new PermanentFailure('Room route is not permitted');
    const scope = roomScopes.get(roomId);
    const transport = scope?.publications?.[sender];
    if (!scope || !transport)
      throw new PermanentFailure('Room route is unavailable');
    scope.store.expectOwnMessage(publication.nonce, sender);
    return transport.publish(scope.key, withoutDestination(publication));
  };
  const reconcileRoom = async (
    sender: string,
    roomId: string,
    publication: Publication,
  ) => {
    if (!allowsRoom(config, roomId, sender))
      throw new PermanentFailure('Room route is not permitted');
    const scope = roomScopes.get(roomId);
    const transport = scope?.publications?.[sender];
    if (!scope || !transport)
      throw new PermanentFailure('Room route is unavailable');
    scope.store.expectOwnMessage(publication.nonce, sender);
    return transport.reconcile(scope.key, withoutDestination(publication));
  };
  const routePublications = (
    sender: string,
    currentRecipient: string | undefined,
    current: PublicationTransport,
  ): PublicationTransport => ({
    publish(conversationId, publication) {
      const destination = publication.destination;
      if (destination?.type === 'agent')
        return deliverInternal(sender, destination.agent, publication);
      if (destination?.type === 'user') {
        if (destination.protocol !== 'discord')
          throw new PermanentFailure('Unsupported user-message protocol');
        return deliverDiscordUser(sender, destination.user, publication);
      }
      if (destination?.type === 'room')
        return deliverRoom(sender, destination.room, publication);
      return currentRecipient
        ? deliverInternal(sender, currentRecipient, publication)
        : current.publish(conversationId, publication);
    },
    reconcile(conversationId, publication) {
      const destination = publication.destination;
      if (destination?.type === 'agent')
        return reconcileInternal(sender, destination.agent, publication);
      if (destination?.type === 'user') {
        if (destination.protocol !== 'discord')
          throw new PermanentFailure('Unsupported user-message protocol');
        return reconcileDiscordUser(sender, destination.user, publication);
      }
      if (destination?.type === 'room')
        return reconcileRoom(sender, destination.room, publication);
      return currentRecipient
        ? reconcileInternal(sender, currentRecipient, publication)
        : current.reconcile(conversationId, publication);
    },
  });
  const addDiscord = (
    channel: string,
    selected: string[],
    userId: string,
  ): Scope => {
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
      {
        scope: key,
        shared: root,
        canMessageAgent,
        agentAliases: ids,
        messageRecipients,
        resolveMessageTarget,
      },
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
              publication: routePublications(
                id,
                undefined,
                discord.publication,
              ),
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
      const scope: Scope = {
        key,
        store,
        runtime,
        publication: discord.publication,
        available: (id) => discord.available(id),
        refresh: () => discord.refresh(),
        whenReady: discord.whenReady,
        stop: () => discord.stop(),
      };
      scopes.push(scope);
      return scope;
    } catch (e) {
      status.close();
      store.close();
      throw e;
    }
  };

  function addRoom(roomId: string): Scope {
    const existing = roomScopes.get(roomId);
    if (existing) return existing;
    const selected = roomParticipants(config, roomId);
    const settings = config.rooms[roomId];
    if (!settings || !selected.length)
      throw new Error('Invalid configured room');
    const binding: DiscordRoomBinding = {
      room: roomId,
      serverId: settings.server_id,
      channelId: settings.room_id,
      agents: Object.fromEntries(
        selected.map((agent) => [
          agent,
          { botId: config.agents[agent].discord_bot_id },
        ]),
      ),
    };
    const conversation = discordRoomConversation(binding);
    const key = conversation.id;
    const store = new ConversationStore(
      config.database_path,
      scopedConfig(selected),
      () => clock.now(),
      undefined,
      conversation,
      {
        scope: key,
        shared: root,
        canMessageAgent,
        agentAliases: ids,
        messageRecipients,
        resolveMessageTarget,
      },
    );
    const reporters = Object.fromEntries(
      selected.map((agent) => [agent, statuses.reporter(agent, key)]),
    );
    try {
      const discord = connectOctagonDiscordRoom(store, binding, wake, {
        clients,
        clock,
        log: scopeLog(key),
        onFatal: fatal,
        status: discordStatus,
      });
      const runtime = new ConversationRuntime(
        store,
        Object.fromEntries(
          selected.map((agent) => [
            agent,
            {
              ...createAgentBinding(
                store,
                agent,
                credentials[agent].providerApiKey,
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
              publication: routePublications(
                agent,
                undefined,
                discord.publications[agent],
              ),
              status: reporters[agent],
              available: () => running && discord.available(agent),
              canGenerate: () => canGenerate(agent, store),
            },
          ]),
        ),
        clock,
        scopeLog(key),
        wake,
      );
      const scope: Scope = {
        key,
        store,
        runtime,
        publications: discord.publications,
        available: (agent) => discord.available(agent),
        refresh: () => discord.refresh(),
        whenReady: discord.whenReady,
        stop: () => discord.stop(),
      };
      scopes.push(scope);
      roomScopes.set(roomId, scope);
      return scope;
    } catch (error) {
      Object.values(reporters).forEach((reporter) => reporter.close());
      store.close();
      throw error;
    }
  }

  function addInternal(recipient: string, sender: string): Scope {
    if (
      !config.agents[recipient] ||
      !config.agents[sender] ||
      recipient === sender
    )
      throw new PermanentFailure('Invalid internal agent route');
    const conversation = agentDirectConversation(recipient, sender);
    const key = conversation.id;
    const existing = scopes.find((scope) => scope.key === key);
    if (existing) return existing;
    const store = new ConversationStore(
      config.database_path,
      scopedConfig([recipient]),
      () => clock.now(),
      undefined,
      conversation,
      {
        scope: key,
        shared: root,
        canMessageAgent,
        agentAliases: ids,
        messageRecipients,
        resolveMessageTarget,
      },
    );
    if (store.hasAgentContact(sender)) recordAgentContact(recipient, sender);
    const status = statuses.reporter(recipient, key);
    try {
      const current: PublicationTransport = {
        publish: (_conversationId, publication) =>
          deliverInternal(recipient, sender, publication),
        reconcile: (_conversationId, publication) =>
          reconcileInternal(recipient, sender, publication),
      };
      const runtime = new ConversationRuntime(
        store,
        {
          [recipient]: {
            ...createAgentBinding(
              store,
              recipient,
              credentials[recipient].providerApiKey,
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
            publication: routePublications(recipient, sender, current),
            status,
            available: () => running && !stopped,
            canGenerate: () => canGenerate(recipient, store),
          },
        },
        clock,
        scopeLog(key),
        wake,
      );
      const scope: Scope = {
        key,
        store,
        runtime,
        available: (id) => id === recipient && running && !stopped,
        refresh: () => {},
        whenReady: Promise.resolve(),
        stop: async () => {},
      };
      scopes.push(scope);
      root.registerConversations([
        ...new Set([...root.registeredConversations(), key]),
      ]);
      if (running) runtime.start();
      return scope;
    } catch (error) {
      status.close();
      store.close();
      throw error;
    }
  }

  openDiscordUser = async (
    agent: string,
    userId: string,
  ): Promise<Scope | undefined> => {
    // Discord cannot create bot-to-bot DMs. Registered bot IDs are retained as
    // internal routing permissions for the agent-to-agent outbox.
    if (registeredAgentForBot(config, userId)) return undefined;
    const existing = scopes.find(
      (scope) => scope.key === `discord:direct:${agent}:${userId}`,
    );
    if (existing) return existing;
    try {
      const channel = await clients[agent].users.createDM(userId);
      if (stopped) return undefined;
      const scope = addDiscord(channel.id, [agent], userId);
      root.registerConversations([
        ...new Set([...root.registeredConversations(), scope.key]),
      ]);
      if (running) {
        scope.refresh();
        await scope.whenReady;
        scope.runtime.start();
      }
      return scope;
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
        const scope = addDiscord(message.channelId, [id], userId);
        root.registerConversations([
          ...new Set([
            ...root.registeredConversations(),
            ...scopes.map((item) => item.key),
          ]),
        ]);
        scope.refresh();
        void scope.whenReady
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
        ...(await Promise.allSettled(scopes.map((s) => s.stop()))),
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
          for (const room of Object.keys(config.rooms)) addRoom(room);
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
              const registered = root.registeredConversations();
              for (const id of registered) {
                const route = agentDirectRoute(id);
                if (
                  route &&
                  config.agents[route.recipient] &&
                  config.agents[route.sender]
                )
                  addInternal(route.recipient, route.sender);
              }
              for (const { agent, userId } of startupDiscordDMs(
                config,
                registered,
              ))
                await openDiscordUser(agent, userId);
              for (const { agent, message } of buffered)
                if (
                  !message.inGuild() &&
                  allowsDiscordDM(config, agent, message.author.id)
                )
                  addDiscord(message.channelId, [agent], message.author.id);
              root.registerConversations([
                ...new Set([
                  ...registered,
                  ...scopes.map((scope) => scope.key),
                ]),
              ]);
              const creates = buffered.splice(0);
              const edits = bufferedEdits.splice(0);
              const deletes = bufferedDeletes.splice(0);
              scopes.forEach((s) => s.refresh());
              await Promise.all(scopes.map((s) => s.whenReady));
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
