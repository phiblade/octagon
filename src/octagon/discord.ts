import {
  ActivityType,
  Client,
  ClientEvents,
  Events,
  GatewayIntentBits,
  Message,
  Partials,
  PresenceData,
} from 'discord.js';
import { discordMessage } from '../native/discord-ingestion';
import { DiscordPosting } from '../native/discord-posting';
import { systemClock } from '../native/delivery';
import {
  Chunk,
  Clock,
  IncomingMessage,
  PermanentFailure,
} from '../native/types';
import {
  AgentStatus,
  AgentStatusTransport,
  agentParticipant,
  DirectConversation,
  directConversation,
  HubMessage,
  HubMessageReference,
  humanParticipant,
  Publication,
  PublicationTransport,
} from './hub';
import { ConversationIngestion } from './ingestion';
import { Log } from './runtime';
import { ConversationStore } from './store';

export interface DiscordDirectBinding {
  agent: string;
  botId: string;
  channelId: string;
  userId: string;
}

export interface DiscordStatusTransport extends AgentStatusTransport {
  refresh(agentId: string): void;
}

function statusText(status: AgentStatus): string {
  const prefix = {
    idle: 'Available',
    working: 'Working',
    blocked: 'Blocked',
    error: 'Needs attention',
  }[status.phase];
  const detail = status.detail?.replace(/[\r\n\u2028\u2029]+/g, ' ').trim();
  return [...(detail ? `${prefix}: ${detail}` : prefix)].slice(0, 128).join('');
}

export function discordStatusPresence(status: AgentStatus): PresenceData {
  const text = statusText(status);
  return {
    status:
      status.phase === 'idle'
        ? 'online'
        : status.phase === 'blocked'
          ? 'idle'
          : 'dnd',
    activities: [{ type: ActivityType.Custom, name: text, state: text }],
  };
}

/** Cache semantic status and publish it whenever the corresponding bot is ready. */
export function createDiscordStatusTransport(
  clients: Record<string, Client>,
  log: Log = () => {},
): DiscordStatusTransport {
  const desired = new Map<string, AgentStatus>();
  const applied = new Map<string, string>();
  const apply = (agentId: string, force = false) => {
    const client = clients[agentId],
      status = desired.get(agentId);
    if (!client || !status || !client.isReady() || !client.user) return;
    const presence = discordStatusPresence(status);
    const fingerprint = JSON.stringify(presence);
    if (!force && applied.get(agentId) === fingerprint) return;
    try {
      client.user.setPresence(presence);
      applied.set(agentId, fingerprint);
      log('discord_status', { agent: agentId, phase: status.phase });
    } catch {
      log('discord_status_error', { agent: agentId });
    }
  };
  return {
    set(agentId, status) {
      desired.set(agentId, status);
      apply(agentId);
    },
    refresh(agentId) {
      apply(agentId, true);
    },
  };
}

export function discordDirectConversation(
  binding: DiscordDirectBinding,
): DirectConversation {
  return directConversation(
    { protocol: 'discord', account: binding.agent },
    agentParticipant(binding.agent, binding.agent, {
      protocol: 'discord',
      id: binding.botId,
    }),
    humanParticipant('discord', binding.userId),
    binding.userId,
  );
}

export function discordHubMessage(
  conversation: DirectConversation,
  binding: DiscordDirectBinding,
  message: IncomingMessage,
): HubMessage {
  if (
    message.channelId !== binding.channelId ||
    !message.isDM ||
    !/^[1-9]\d{0,19}$/.test(message.id) ||
    !/^[1-9]\d{0,19}$/.test(message.authorId)
  )
    throw new Error('Invalid Discord direct-message event');
  const local = conversation.participants.find(
    (participant) => participant.kind === 'agent',
  )!;
  const peer = conversation.participants.find(
    (participant) => participant.kind === 'human',
  )!;
  const author =
    message.authorId === binding.botId
      ? { ...local, display_name: message.speaker }
      : message.authorId === binding.userId
        ? { ...peer, display_name: message.speaker }
        : humanParticipant('discord', message.authorId, message.speaker);
  return {
    id: `discord:message:${message.id}`,
    sequence: message.id,
    conversation_id: conversation.id,
    author,
    text: message.content,
    timestamp: message.timestamp,
    revision: message.version ?? 0,
    ...(message.nonce ? { nonce: message.nonce } : {}),
    source: { protocol: 'discord', id: message.id },
  };
}

export function discordMessageReference(
  conversation: DirectConversation,
  id: string,
): HubMessageReference {
  return {
    id: `discord:message:${id}`,
    sequence: id,
    conversation_id: conversation.id,
  };
}

function discordPublication(publication: Publication): Chunk {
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

export function createDiscordClient(): Client {
  return new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.DirectMessages,
    ],
    partials: [Partials.Message, Partials.Channel],
    rest: { retries: 0, timeout: 30000 },
  });
}

export async function checkDiscordDM(
  store: ConversationStore,
  binding: DiscordDirectBinding,
  client: Client,
) {
  if (client.user?.id !== binding.botId)
    throw new PermanentFailure(
      'Discord bot identity does not match the roster',
    );
  const channel = await client.channels.fetch(binding.channelId);
  if (
    !channel ||
    !channel.isTextBased() ||
    !store.conversation ||
    !channel.isDMBased() ||
    !('recipientId' in channel) ||
    channel.recipientId !== binding.userId ||
    !('send' in channel)
  )
    throw new PermanentFailure(
      'Conversation must be the configured Discord DM',
    );
  return channel;
}

/** One bot owns each policy-admitted DM scope. */
export function connectOctagonDiscord(
  store: ConversationStore,
  binding: DiscordDirectBinding,
  wake: () => void,
  options: {
    clients?: Record<string, Client>;
    clock?: Clock;
    log?: Log;
    onFatal?: () => void;
    sharedClients?: boolean;
    status?: DiscordStatusTransport;
  } = {},
) {
  const ids = Object.keys(store.config.agents),
    reader = ids[0];
  if (ids.length !== 1 || reader !== binding.agent)
    throw new Error('Discord direct binding must select exactly one agent');
  if (store.conversation?.id !== discordDirectConversation(binding).id)
    throw new Error('Discord binding does not match the conversation');
  const clients =
    options.clients ??
    Object.fromEntries(ids.map((id) => [id, createDiscordClient()]));
  if (ids.some((id) => !clients[id])) throw new Error('Missing Discord client');
  const clock = options.clock ?? systemClock,
    log = options.log ?? (() => {});
  const ready = new Set<string>(),
    revisions = new Map<string, number>();
  const timers = new Map<string, () => void>(),
    editTimers = new Set<() => void>();
  const detach: (() => void)[] = [];
  let stopped = false,
    initialized = false,
    pendingEdits = 0;
  let resolveReady!: () => void, rejectReady!: (error: Error) => void;
  const whenReady = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  // Stop/fatal can precede the caller awaiting login/readiness.
  void whenReady.catch(() => {});
  const intake = new ConversationIngestion(
    store,
    {
      async fetch(before) {
        const channel = await checkDiscordDM(store, binding, clients[reader]);
        const messages = await channel.messages.fetch({
          limit: 100,
          before,
          cache: false,
        });
        return [...messages.values()].map((message) =>
          discordHubMessage(
            store.conversation!,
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
    try {
      intake.disconnect();
    } catch {
      /* No further generations after a local failure. */
    }
    for (const cancel of timers.values()) cancel();
    for (const cancel of editTimers) cancel();
    log('discord_fatal', {
      error:
        'Discord identity, permissions, or local persistence failed; inspect configuration/state',
    });
    rejectReady(new Error('Discord startup or ingestion failed'));
    options.onFatal?.();
  };
  const guard = (action: () => void) => {
    if (!stopped)
      try {
        action();
      } catch {
        fatal();
      }
  };
  const retry = (id: string) => {
    timers.get(id)?.();
    if (!stopped)
      timers.set(
        id,
        clock.schedule(store.config.delivery.retry_max_ms, () => {
          timers.delete(id);
          validate(id);
        }),
      );
  };
  const recover = () => {
    if (stopped || pendingEdits || !ready.has(reader)) return;
    if (!initialized) {
      if (ready.size !== ids.length) return;
      initialized = true;
    }
    void intake
      .ready()
      .then(() => {
        if (!stopped && !store.state().recovering) {
          resolveReady();
          wake();
        }
      })
      .catch((error) => {
        if (stopped) return;
        if (error instanceof PermanentFailure) {
          fatal();
          return;
        }
        log('discord_backfill_retry', { agent: reader });
        retry(reader);
      });
  };
  const disconnect = (id: string) => {
    revisions.set(id, (revisions.get(id) ?? 0) + 1);
    ready.delete(id);
    if (id === reader) intake.disconnect();
    wake();
  };
  const validate = (id: string) => {
    if (stopped || !clients[id].isReady()) return;
    guard(() => disconnect(id));
    if (stopped) return;
    const revision = revisions.get(id);
    timers.get(id)?.();
    timers.delete(id);
    void checkDiscordDM(store, binding, clients[id])
      .then((channel) => {
        if (stopped || revisions.get(id) !== revision || !clients[id].isReady())
          return;
        guard(() => {
          if (id === reader)
            store.setConversationLabel(
              'recipient' in channel
                ? (channel.recipient?.username ?? binding.userId)
                : binding.userId,
            );
          ready.add(id);
          options.status?.refresh(id);
          log('discord_ready', { agent: id });
          if (id === reader || !initialized) recover();
          wake();
        });
      })
      .catch((error) => {
        if (stopped || revisions.get(id) !== revision) return;
        if (error instanceof PermanentFailure) {
          fatal();
          return;
        }
        log('discord_ready_retry', { agent: id });
        retry(id);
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
  for (const id of ids) {
    const client = clients[id];
    on(client, Events.ClientReady, () => validate(id));
    on(client, Events.ShardResume, () => validate(id));
    on(client, Events.ShardReady, () => validate(id));
    on(client, Events.ShardReconnecting, () => guard(() => disconnect(id)));
    on(client, Events.ShardDisconnect, (event) => {
      guard(() => disconnect(id));
      if ([4004, 4013, 4014].includes(event?.code)) fatal();
    });
    for (const event of [Events.Error, Events.ShardError] as const)
      on(client, event, () => {
        if (!stopped) log('discord_connection_error', { agent: id });
      });
  }
  const client = clients[reader];
  on(client, Events.UserUpdate, (_old, user) => {
    if (binding.userId === user.id)
      guard(() => store.setConversationLabel(user.username));
  });
  on(client, Events.MessageCreate, (message: Message) => {
    if (message.channelId === binding.channelId)
      guard(() =>
        intake.create(
          discordHubMessage(
            store.conversation!,
            binding,
            discordMessage(message),
          ),
        ),
      );
  });
  on(client, Events.MessageUpdate, (_old, message) => {
    if (stopped || message.channelId !== binding.channelId) return;
    if (!message.partial) {
      guard(() =>
        intake.edit(
          discordHubMessage(
            store.conversation!,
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
      if (!pendingEdits) recover();
    };
    const fetchEdit = () => {
      if (stopped) return;
      void message
        .fetch()
        .then((full: Message) => {
          if (stopped) return;
          guard(() =>
            intake.edit(
              discordHubMessage(
                store.conversation!,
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
                discordMessageReference(store.conversation!, message.id),
              ]),
            );
            finish();
          } else {
            log('discord_edit_retry', { agent: reader });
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
  on(client, Events.MessageDelete, (message) =>
    guard(() =>
      intake.delete([discordMessageReference(store.conversation!, message.id)]),
    ),
  );
  on(client, Events.MessageBulkDelete, (messages) =>
    guard(() =>
      intake.delete(
        [...messages.keys()].map((id) =>
          discordMessageReference(store.conversation!, id),
        ),
      ),
    ),
  );
  const nativePosting = new DiscordPosting(
    {
      config: () => ({
        channelId: binding.channelId,
        botId: binding.botId,
        dmUserId: binding.userId,
      }),
      ingest: (_id, message) => {
        const result = store.observe(
          discordHubMessage(store.conversation!, binding, message),
        );
        wake();
        return result;
      },
      discordReceipt: (nonce) => store.publicationReceipt(nonce),
    },
    reader,
    clients[reader],
  );
  const publication: PublicationTransport = {
    async publish(conversationId, outgoing) {
      if (conversationId !== store.conversation!.id)
        throw new PermanentFailure(
          'Refusing to publish outside the conversation',
        );
      if (outgoing.destination)
        throw new PermanentFailure(
          'Refusing to publish an internal agent message through Discord',
        );
      const result = await nativePosting.post(
        binding.channelId,
        discordPublication(outgoing),
      );
      return { remoteId: result.messageId };
    },
    async reconcile(conversationId, outgoing) {
      if (conversationId !== store.conversation!.id)
        throw new PermanentFailure(
          'Refusing to reconcile outside the conversation',
        );
      if (outgoing.destination)
        throw new PermanentFailure(
          'Refusing to reconcile an internal agent message through Discord',
        );
      const result = await nativePosting.reconcile(
        binding.channelId,
        discordPublication(outgoing),
      );
      return result.status === 'found'
        ? { status: 'found', result: { remoteId: result.result.messageId } }
        : result;
    },
  };
  let stopping: Promise<void> | undefined;
  return {
    clients,
    publication,
    intake,
    whenReady,
    refresh: () => ids.forEach(validate),
    available: (id: string) =>
      !stopped && initialized && ready.has(id) && clients[id].isReady(),
    stop(): Promise<void> {
      if (stopping) return stopping;
      stopped = true;
      ready.clear();
      for (const remove of detach) remove();
      for (const cancel of timers.values()) cancel();
      for (const cancel of editTimers) cancel();
      rejectReady(new Error('Discord connection stopped'));
      stopping = Promise.all([
        intake.stop(),
        ...(options.sharedClients
          ? []
          : ids.map((id) => clients[id].destroy())),
      ]).then(() => {});
      return stopping;
    },
  };
}
