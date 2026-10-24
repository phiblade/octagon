import { Client, ClientEvents, Events } from 'discord.js';
import { join } from 'node:path';
import { Clock } from '../native/types';
import { systemClock } from '../native/delivery';
import { OctagonConfig, resolveCredentials, validateConfig } from './config';
import { connectOctagonDiscord, createDiscordClient } from './discord';
import { OctagonKindroid } from './kindroid';
import { Log, OctagonRoom } from './runtime';
import { RoomStore } from './store';

interface Scope {
  key: string;
  store: RoomStore;
  discord: ReturnType<typeof connectOctagonDiscord>;
  room: OctagonRoom;
}

/** Preserve independent chat histories while serializing a Kin's native conversation. */
export function createConversationBridge(
  input: OctagonConfig,
  env: Record<string, string | undefined>,
  options: {
    clients?: Record<string, Client>;
    clock?: Clock;
    random?: () => number;
    fetch?: typeof fetch;
    log?: Log;
    onStopping?: () => void;
  } = {},
) {
  const config = validateConfig(input),
    credentials = resolveCredentials(config, env);
  const ids = Object.keys(config.kins);
  const clients =
    options.clients ??
    Object.fromEntries(ids.map((id) => [id, createDiscordClient()]));
  if (ids.some((id) => !clients[id])) throw new Error('Missing Discord client');
  const clock = options.clock ?? systemClock;
  const log =
    options.log ?? ((event, detail) => console.log('[octagon]', event, detail));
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
  const primary = config.room.discord_channel_id;
  const channels = (id: string) => config.kins[id].channels ?? [primary];
  const publicIds = [...new Set(ids.flatMap(channels))];
  const members = (channel: string) =>
    ids.filter((id) => channels(id).includes(channel));
  const scopedConfig = (
    channel: string,
    selected: string[],
    dm = false,
  ): OctagonConfig => {
    const result = structuredClone(config);
    result.room.discord_channel_id = channel;
    result.kins = Object.fromEntries(
      selected.map((id) => {
        const kin = structuredClone(config.kins[id]);
        if (dm) {
          kin.role = 'participant';
          kin.proactive.enabled = false;
        }
        return [id, kin];
      }),
    );
    result.response.queue.initial_order = dm
      ? selected
      : config.response.queue.initial_order.filter((id) =>
          selected.includes(id),
        );
    if (dm)
      result.response.curves.initial = {
        base_seconds: config.dm_delay_seconds ?? 2,
        max_discount_seconds: 0,
        shape: 1,
        fuzz_seconds: 0,
      };
    return result;
  };
  // The original database remains the primary room and the account-wide rate ledger.
  const rootMembers = members(primary);
  const root = new RoomStore(
    config.database_path,
    scopedConfig(primary, rootMembers),
    () => clock.now(),
    options.random,
  );
  const wake = () => {
    if (running && !stopped) scopes.forEach((s) => s.room.wake());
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
  const canGenerate = (kin: string, own: RoomStore) => {
    if (
      scopes.some((scope) => {
        if (scope.store === own || !scope.store.config.kins[kin]) return false;
        const batch = scope.store.active(kin);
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
    // Oldest due conversation goes first; busy public catch-up cannot continually
    // jump ahead of an already waiting DM. Unknown outcomes retain ownership above.
    if (own.active(kin)) return true;
    const due = scopes
      .filter((scope) => {
        if (
          !scope.store.config.kins[kin] ||
          !scope.discord.available(kin) ||
          scope.store.room().recovering
        )
          return false;
        const batch = scope.store.active(kin);
        if (batch?.state === 'confirmed') return false;
        const at = scope.store.nextDue(kin);
        return at !== null && at <= clock.now();
      })
      .sort((a, b) => a.store.nextDue(kin)! - b.store.nextDue(kin)!);
    return !due.length || due[0].store === own;
  };
  const add = (channel: string, selected: string[], userId?: string) => {
    const key = userId
      ? `dm:${selected[0]}:${userId}:${channel}`
      : `room:${channel}`;
    const c = scopedConfig(channel, selected, !!userId);
    const store =
      !userId && channel === primary
        ? root
        : new RoomStore(
            join(
              config.database_path + '.chats',
              `${userId ? 'dm' : 'room'}-${channel}.sqlite`,
            ),
            c,
            () => clock.now(),
            options.random,
            undefined,
            userId ? { kind: 'dm', userId } : undefined,
          );
    let discord: ReturnType<typeof connectOctagonDiscord>;
    try {
      discord = connectOctagonDiscord(store, wake, {
        clients,
        clock,
        log: scopeLog(key),
        onFatal: fatal,
        sharedClients: true,
      });
      const room = new OctagonRoom(
        store,
        Object.fromEntries(
          selected.map((id) => [
            id,
            {
              kin: new OctagonKindroid(
                store,
                id,
                credentials[id].kindroidApiKey,
                {
                  fetch: options.fetch,
                  now: () => clock.now(),
                  timeoutMs: config.runtime.kindroid_timeout_ms,
                  signal: abort.signal,
                },
                root,
              ),
              discord: discord.posting[id],
              available: () => running && discord.available(id),
              canGenerate: () => canGenerate(id, store),
              reserve: (account: string, history: boolean) =>
                root.reserve(account, history),
              cooldown: (account: string, at: number) =>
                root.cooldown(account, at),
            },
          ]),
        ),
        clock,
        scopeLog(key),
        wake,
      );
      scopes.push({ key, store, discord, room });
    } catch (e) {
      if (store !== root) store.close();
      throw e;
    }
  };
  // Buffer events during DM-channel discovery so fresh-DM boundaries aren't lost.
  const buffered: {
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
  const removeBuffers = ids.map((id) => {
    const client = clients[id];
    const listener = (message: ClientEvents[Events.MessageCreate][0]) => {
      if (
        !running &&
        !stopped &&
        !message.inGuild() &&
        config.kins[id].dm_users?.includes(message.author.id)
      )
        buffered.push({ client, message });
    };
    client.on(Events.MessageCreate, listener);
    const edit = (...args: ClientEvents[Events.MessageUpdate]) => {
      if (
        !running &&
        !stopped &&
        !args[1].inGuild() &&
        config.kins[id].dm_users?.length
      )
        bufferedEdits.push({ client, args });
    };
    const remove = (message: ClientEvents[Events.MessageDelete][0]) => {
      if (
        !running &&
        !stopped &&
        !message.inGuild() &&
        config.kins[id].dm_users?.length
      )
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
    removeBuffers.forEach((remove) => remove());
    stopping = (async () => {
      const results = [
        ...(await Promise.allSettled(scopes.map((s) => s.room.stop()))),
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
        const deadline = new Promise<never>((_, reject) => {
          cancel = clock.schedule(config.runtime.discord_ready_timeout_ms, () =>
            reject(new Error('Discord startup timed out')),
          );
        });
        try {
          await Promise.race([
            (async () => {
              for (const channel of publicIds) add(channel, members(channel));
              await Promise.all(
                ids.map(async (id) => {
                  try {
                    await clients[id].login(credentials[id].discordBotToken);
                  } catch {
                    throw new Error(
                      'Discord login failed; check bot credentials',
                    );
                  }
                }),
              );
              if (stopped) return;
              for (const id of ids)
                for (const userId of config.kins[id].dm_users ?? []) {
                  let channel;
                  try {
                    channel = await clients[id].users.createDM(userId);
                  } catch {
                    throw new Error(
                      'Cannot open an allowlisted DM; check the user ID and Discord access',
                    );
                  }
                  if (stopped) return;
                  add(channel.id, [id], userId);
                }
              root.registerConversations(scopes.map((s) => s.key));
              removeBuffers.forEach((remove) => remove());
              for (const { client, message } of buffered)
                client.emit(Events.MessageCreate, message);
              for (const { client, args } of bufferedEdits)
                client.emit(Events.MessageUpdate, ...args);
              for (const { client, message } of bufferedDeletes)
                client.emit(Events.MessageDelete, message);
              buffered.length = 0;
              bufferedEdits.length = 0;
              bufferedDeletes.length = 0;
              scopes.forEach((s) => s.discord.refresh());
              await Promise.all(scopes.map((s) => s.discord.whenReady));
              if (stopped) return;
              running = true;
              scopes.forEach((s) => s.room.start());
              log('ready', { kins: ids.length, conversations: scopes.length });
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
