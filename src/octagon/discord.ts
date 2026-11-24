import {
  Client,
  ClientEvents,
  Events,
  GatewayIntentBits,
  Message,
  Partials,
} from 'discord.js';
import { discordMessage } from '../native/discord-ingestion';
import { DiscordPosting } from '../native/discord-posting';
import { systemClock } from '../native/delivery';
import { Clock, PermanentFailure } from '../native/types';
import { OctagonIngestion } from './ingestion';
import { Log } from './runtime';
import { ConversationStore } from './store';

export function createDiscordClient(): Client {
  return new Client({
    intents: [
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.DirectMessages,
    ],
    partials: [Partials.Message, Partials.Channel],
    rest: { retries: 0, timeout: 30000 },
  });
}

export async function checkDiscordDM(
  store: ConversationStore,
  id: string,
  client: Client,
) {
  if (client.user?.id !== store.config.agents[id].discord_bot_id)
    throw new PermanentFailure(
      'Discord bot identity does not match the roster',
    );
  const channel = await client.channels.fetch(store.channelId);
  if (
    !channel ||
    !channel.isTextBased() ||
    !store.conversation ||
    !channel.isDMBased() ||
    !('recipientId' in channel) ||
    channel.recipientId !== store.conversation.userId ||
    !('send' in channel)
  )
    throw new PermanentFailure(
      'Conversation must be the allowlisted Discord DM',
    );
  return channel;
}

/** One bot owns each allowlisted DM scope. */
export function connectOctagonDiscord(
  store: ConversationStore,
  wake: () => void,
  options: {
    clients?: Record<string, Client>;
    clock?: Clock;
    log?: Log;
    onFatal?: () => void;
    sharedClients?: boolean;
  } = {},
) {
  const ids = Object.keys(store.config.agents),
    reader = ids[0];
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
  const intake = new OctagonIngestion(
    store,
    {
      async fetch(before) {
        const channel = await checkDiscordDM(store, reader, clients[reader]);
        const messages = await channel.messages.fetch({
          limit: 100,
          before,
          cache: false,
        });
        return [...messages.values()].map(discordMessage);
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
    void checkDiscordDM(store, id, clients[id])
      .then((channel) => {
        if (stopped || revisions.get(id) !== revision || !clients[id].isReady())
          return;
        guard(() => {
          if (id === reader)
            store.setConversationLabel(
              'recipient' in channel
                ? (channel.recipient?.username ?? store.conversation!.userId)
                : store.conversation!.userId,
            );
          ready.add(id);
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
    if (store.conversation?.userId === user.id)
      guard(() => store.setConversationLabel(user.username));
  });
  on(client, Events.MessageCreate, (message: Message) => {
    if (message.channelId === store.channelId)
      guard(() => intake.create(discordMessage(message)));
  });
  on(client, Events.MessageUpdate, (_old, message) => {
    if (stopped || message.channelId !== store.channelId) return;
    if (!message.partial) {
      guard(() => intake.edit(discordMessage(message)));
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
          guard(() => intake.edit(discordMessage(full)));
          finish();
        })
        .catch((error: { code?: number }) => {
          if (stopped) return;
          if (error?.code === 10008) {
            guard(() => intake.delete(message.channelId, [message.id]));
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
    guard(() => intake.delete(message.channelId, [message.id])),
  );
  on(client, Events.MessageBulkDelete, (messages, channel) =>
    guard(() => intake.delete(channel.id, [...messages.keys()])),
  );
  const posting = Object.fromEntries(
    ids.map((id) => [
      id,
      new DiscordPosting(
        {
          config: () => ({
            channelId: store.channelId,
            botId: store.config.agents[id].discord_bot_id,
            dmUserId: store.conversation?.userId,
          }),
          ingest: (_id, message) => {
            const result = store.observe(message);
            wake();
            return result;
          },
          discordReceipt: (nonce) => store.discordReceipt(nonce),
        },
        id,
        clients[id],
      ),
    ]),
  );
  let stopping: Promise<void> | undefined;
  return {
    clients,
    posting,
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
