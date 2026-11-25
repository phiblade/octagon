import {
  Client,
  ClientEvents,
  Events,
  Message,
  PermissionFlagsBits,
} from 'discord.js';
import { DiscordPosting } from '../native/discord-posting';
import { discordMessage } from '../native/discord-ingestion';
import { Clock, IncomingMessage, PermanentFailure } from '../native/types';
import { systemClock } from '../native/delivery';
import {
  AgentStatusTransport,
  agentParticipant,
  humanParticipant,
  HubMessage,
  HubMessageReference,
  Publication,
  PublicationTransport,
  RoomConversation,
  roomConversation,
} from './hub';
import { ConversationIngestion } from './ingestion';
import { Log } from './runtime';
import { ConversationStore } from './store';

export interface DiscordRoomBinding {
  room: string;
  serverId: string;
  channelId: string;
  agents: Record<string, { botId: string }>;
}

export function discordRoomConversation(
  binding: DiscordRoomBinding,
): RoomConversation {
  return roomConversation(
    { protocol: 'discord', account: binding.room },
    binding.room,
    Object.entries(binding.agents).map(([agent, settings]) =>
      agentParticipant(agent, agent, {
        protocol: 'discord',
        id: settings.botId,
      }),
    ),
    binding.channelId,
  );
}

export function discordRoomHubMessage(
  conversation: RoomConversation,
  binding: DiscordRoomBinding,
  message: IncomingMessage,
): HubMessage {
  if (
    message.channelId !== binding.channelId ||
    message.serverId !== binding.serverId ||
    message.isDM ||
    !/^[1-9]\d{0,19}$/.test(message.id) ||
    !/^[1-9]\d{0,19}$/.test(message.authorId)
  )
    throw new Error('Invalid Discord room event');
  const authorAgent = Object.entries(binding.agents).find(
    ([, settings]) => settings.botId === message.authorId,
  )?.[0];
  const author = authorAgent
    ? {
        ...conversation.participants.find(
          (participant) => participant.id === authorAgent,
        )!,
        display_name: message.speaker,
      }
    : humanParticipant('discord', message.authorId, message.speaker);
  const mentioned = new Set(message.mentionedUserIds ?? []);
  const wakeAgents = Object.entries(binding.agents)
    .filter(
      ([agent, settings]) =>
        agent !== authorAgent && mentioned.has(settings.botId),
    )
    .map(([agent]) => agent)
    .sort();
  return {
    id: `discord:message:${message.id}`,
    sequence: message.id,
    conversation_id: conversation.id,
    author,
    text: message.content,
    timestamp: message.timestamp,
    revision: message.version ?? 0,
    ...(message.nonce ? { nonce: message.nonce } : {}),
    wake_agents: wakeAgents,
    source: { protocol: 'discord', id: message.id },
  };
}

export function discordRoomMessageReference(
  conversation: RoomConversation,
  id: string,
): HubMessageReference {
  return {
    id: `discord:message:${id}`,
    sequence: id,
    conversation_id: conversation.id,
  };
}

function discordPublication(publication: Publication) {
  return {
    id: publication.id,
    batch_id: publication.batch_id,
    position: publication.position,
    content: publication.content,
    nonce: publication.nonce,
    allowed_mentions: JSON.stringify({
      parse: [],
      users: publication.mention_ids,
      replied_user: false,
    }),
    state: publication.state,
    attempts: publication.attempts,
    checks: publication.checks,
    retry_at: publication.retry_at,
    error: publication.error,
    discord_id: publication.remote_id,
  };
}

async function checkDiscordRoom(
  store: ConversationStore,
  binding: DiscordRoomBinding,
  agent: string,
  client: Client,
) {
  if (client.user?.id !== binding.agents[agent]?.botId)
    throw new PermanentFailure(
      'Discord bot identity does not match the room roster',
    );
  const channel = await client.channels.fetch(binding.channelId);
  if (
    !channel ||
    !channel.isTextBased() ||
    channel.isDMBased() ||
    !('guildId' in channel) ||
    channel.guildId !== binding.serverId ||
    !('permissionsFor' in channel) ||
    !('send' in channel)
  )
    throw new PermanentFailure(
      'Configured Discord room must be a guild text channel or thread',
    );
  const permissions = channel.permissionsFor(client.user!);
  const send = channel.isThread()
    ? PermissionFlagsBits.SendMessagesInThreads
    : PermissionFlagsBits.SendMessages;
  if (
    !permissions?.has([
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.ReadMessageHistory,
      send,
    ])
  )
    throw new PermanentFailure(
      'Discord room requires view, history, and send permissions',
    );
  return channel;
}

/** One durable shared room, observed by one reader and writable by every member bot. */
export function connectOctagonDiscordRoom(
  store: ConversationStore,
  binding: DiscordRoomBinding,
  wake: () => void,
  options: {
    clients: Record<string, Client>;
    clock?: Clock;
    log?: Log;
    onFatal?: () => void;
    status?: AgentStatusTransport & { refresh(agentId: string): void };
  },
) {
  const ids = Object.keys(binding.agents);
  if (!ids.length || ids.some((id) => !store.config.agents[id]))
    throw new Error('Discord room binding has invalid participants');
  if (store.conversation?.id !== discordRoomConversation(binding).id)
    throw new Error('Discord room binding does not match the conversation');
  const reader = ids[0];
  const clients = options.clients;
  const clock = options.clock ?? systemClock;
  const log = options.log ?? (() => {});
  const ready = new Set<string>();
  const revisions = new Map<string, number>();
  const timers = new Map<string, () => void>();
  const editTimers = new Set<() => void>();
  const detach: (() => void)[] = [];
  let stopped = false;
  let initialized = false;
  let pendingEdits = 0;
  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  const whenReady = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  void whenReady.catch(() => {});

  const intake = new ConversationIngestion(
    store,
    {
      async fetch(before) {
        const channel = await checkDiscordRoom(
          store,
          binding,
          reader,
          clients[reader],
        );
        const messages = await channel.messages.fetch({
          limit: 100,
          before,
          cache: false,
        });
        return [...messages.values()].map((message) =>
          discordRoomHubMessage(
            store.conversation as RoomConversation,
            binding,
            discordMessage(message),
          ),
        );
      },
    },
    wake,
    log,
  );

  const fatal = () => {
    if (stopped) return;
    stopped = true;
    ready.clear();
    for (const cancel of timers.values()) cancel();
    for (const cancel of editTimers) cancel();
    void intake.stop();
    rejectReady(new Error('Discord room startup or ingestion failed'));
    options.onFatal?.();
  };
  const guard = (action: () => void) => {
    if (stopped) return;
    try {
      action();
    } catch {
      fatal();
    }
  };
  const retry = (agent: string) => {
    timers.get(agent)?.();
    if (!stopped)
      timers.set(
        agent,
        clock.schedule(store.config.delivery.retry_max_ms, () => {
          timers.delete(agent);
          validate(agent);
        }),
      );
  };
  const recover = () => {
    if (
      stopped ||
      initialized ||
      pendingEdits ||
      !ready.has(reader)
    )
      return;
    initialized = true;
    void intake
      .ready()
      .then(() => {
        if (!stopped && !store.state().recovering) {
          store.setConversationLabel(binding.room);
          resolveReady();
          wake();
        }
      })
      .catch((error) => {
        initialized = false;
        if (stopped) return;
        if (error instanceof PermanentFailure) {
          fatal();
          return;
        }
        log('discord_room_backfill_retry', { room: binding.room });
        retry(reader);
      });
  };
  const disconnect = (agent: string) => {
    revisions.set(agent, (revisions.get(agent) ?? 0) + 1);
    ready.delete(agent);
    if (agent === reader) {
      initialized = false;
      intake.disconnect();
    }
    wake();
  };
  const validate = (agent: string) => {
    const client = clients[agent];
    if (stopped || !client?.isReady()) return;
    guard(() => disconnect(agent));
    if (stopped) return;
    const revision = revisions.get(agent);
    timers.get(agent)?.();
    timers.delete(agent);
    void checkDiscordRoom(store, binding, agent, client)
      .then(() => {
        if (
          stopped ||
          revisions.get(agent) !== revision ||
          !client.isReady()
        )
          return;
        ready.add(agent);
        options.status?.refresh(agent);
        log('discord_room_ready', { agent, room: binding.room });
        if (agent === reader) recover();
        wake();
      })
      .catch((error) => {
        if (stopped || revisions.get(agent) !== revision) return;
        if (error instanceof PermanentFailure) {
          fatal();
          return;
        }
        log('discord_room_ready_retry', { agent, room: binding.room });
        retry(agent);
      });
  };
  const on = <K extends keyof ClientEvents>(
    client: Client,
    event: K,
    listener: (...args: ClientEvents[K]) => void,
  ) => {
    client.on(event, listener);
    detach.push(() => client.off(event, listener));
  };

  for (const agent of ids) {
    const client = clients[agent];
    on(client, Events.ClientReady, () => validate(agent));
    on(client, Events.ShardResume, () => validate(agent));
    on(client, Events.ShardReady, () => validate(agent));
    on(client, Events.ShardReconnecting, () => guard(() => disconnect(agent)));
    on(client, Events.ShardDisconnect, () => guard(() => disconnect(agent)));
  }

  const readerClient = clients[reader];
  on(readerClient, Events.MessageCreate, (message: Message) => {
    if (
      message.channelId === binding.channelId &&
      message.guildId === binding.serverId
    )
      guard(() =>
        intake.create(
          discordRoomHubMessage(
            store.conversation as RoomConversation,
            binding,
            discordMessage(message),
          ),
        ),
      );
  });
  on(readerClient, Events.MessageUpdate, (_old, message) => {
    if (stopped || message.channelId !== binding.channelId) return;
    if (!message.partial) {
      guard(() =>
        intake.edit(
          discordRoomHubMessage(
            store.conversation as RoomConversation,
            binding,
            discordMessage(message),
          ),
        ),
      );
      return;
    }
    pendingEdits++;
    guard(() => intake.disconnect());
    const finish = () => {
      pendingEdits--;
      if (!pendingEdits) {
        initialized = false;
        recover();
      }
    };
    const fetchEdit = () => {
      if (stopped) return;
      void message
        .fetch()
        .then((full: Message) => {
          if (stopped) return;
          guard(() =>
            intake.edit(
              discordRoomHubMessage(
                store.conversation as RoomConversation,
                binding,
                discordMessage(full),
              ),
            ),
          );
          finish();
        })
        .catch((error: { code?: number }) => {
          if (stopped) return;
          if (error?.code === 10008) {
            guard(() =>
              intake.delete([
                discordRoomMessageReference(
                  store.conversation as RoomConversation,
                  message.id,
                ),
              ]),
            );
            finish();
          } else {
            const cancel = clock.schedule(
              store.config.delivery.retry_max_ms,
              () => {
                editTimers.delete(cancel);
                fetchEdit();
              },
            );
            editTimers.add(cancel);
          }
        });
    };
    fetchEdit();
  });
  on(readerClient, Events.MessageDelete, (message) =>
    guard(() =>
      intake.delete([
        discordRoomMessageReference(
          store.conversation as RoomConversation,
          message.id,
        ),
      ]),
    ),
  );
  on(readerClient, Events.MessageBulkDelete, (messages) =>
    guard(() =>
      intake.delete(
        [...messages.keys()].map((id) =>
          discordRoomMessageReference(
            store.conversation as RoomConversation,
            id,
          ),
        ),
      ),
    ),
  );

  const publications: Record<string, PublicationTransport> =
    Object.fromEntries(
      ids.map((agent) => {
        const posting = new DiscordPosting(
          {
            config: () => ({
              channelId: binding.channelId,
              botId: binding.agents[agent].botId,
            }),
            ingest: (_id, message) => {
              const result = store.observe(
                discordRoomHubMessage(
                  store.conversation as RoomConversation,
                  binding,
                  message,
                ),
              );
              wake();
              return result;
            },
            discordReceipt: (nonce) => store.publicationReceipt(nonce),
          },
          agent,
          clients[agent],
        );
        const publication: PublicationTransport = {
          async publish(conversationId, outgoing) {
            if (conversationId !== store.conversation!.id)
              throw new PermanentFailure(
                'Refusing to publish outside the room',
              );
            if (outgoing.destination)
              throw new PermanentFailure(
                'Refusing to publish an unresolved target through Discord',
              );
            const result = await posting.post(
              binding.channelId,
              discordPublication(outgoing),
            );
            return { remoteId: result.messageId };
          },
          async reconcile(conversationId, outgoing) {
            if (conversationId !== store.conversation!.id)
              throw new PermanentFailure(
                'Refusing to reconcile outside the room',
              );
            if (outgoing.destination)
              throw new PermanentFailure(
                'Refusing to reconcile an unresolved target through Discord',
              );
            const result = await posting.reconcile(
              binding.channelId,
              discordPublication(outgoing),
            );
            return result.status === 'found'
              ? {
                  status: 'found' as const,
                  result: { remoteId: result.result.messageId },
                }
              : result;
          },
        };
        return [agent, publication];
      }),
    );

  return {
    publications,
    whenReady,
    available: (agent: string) => ready.has(agent),
    refresh: () => ids.forEach(validate),
    async stop() {
      if (stopped) return;
      stopped = true;
      detach.forEach((remove) => remove());
      for (const cancel of timers.values()) cancel();
      for (const cancel of editTimers) cancel();
      await intake.stop();
    },
  };
}
