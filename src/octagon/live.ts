import { Client } from 'discord.js';
import { Clock } from '../native/types';
import { systemClock } from '../native/delivery';
import { OctagonConfig, resolveCredentials, validateConfig } from './config';
import { connectOctagonDiscord } from './discord';
import { createAgentBinding } from './provider';
import { Log, OctagonRoom } from './runtime';
import { RoomStore } from './store';

/** Injectable network boundaries let tests exercise the complete real-adapter runner offline. */
export function createLiveOctagon(
  input: OctagonConfig,
  env: Record<string, string | undefined>,
  options: {
    clients?: Record<string, Client>;
    fetch?: typeof fetch;
    clock?: Clock;
    random?: () => number;
    log?: Log;
    onStopping?: () => void;
  } = {},
) {
  const config = validateConfig(input),
    credentials = resolveCredentials(config, env);
  const ids = Object.keys(config.agents);
  const channels = [
    ...new Set(ids.flatMap((id) => config.agents[id].channels ?? [])),
  ];
  if (
    channels.length !== 1 ||
    ids.some((id) => !config.agents[id].channels?.includes(channels[0]))
  )
    throw new Error(
      'Single-room runner requires one shared configured channel',
    );
  if (options.clients && ids.some((id) => !options.clients![id]))
    throw new Error('Missing Discord client');
  const clock = options.clock ?? systemClock,
    log =
      options.log ??
      ((event, detail) => console.log('[octagon]', event, detail));
  const abort = new AbortController();
  const store = new RoomStore(
    config.database_path,
    config,
    () => clock.now(),
    options.random,
    undefined,
    undefined,
    { channelId: channels[0] },
  );
  let room: OctagonRoom;
  let stopping: Promise<void> | undefined, starting: Promise<void> | undefined;
  let failed = false;
  let resolveClosed!: () => void, rejectClosed!: (error: Error) => void;
  const closed = new Promise<void>((resolve, reject) => {
    resolveClosed = resolve;
    rejectClosed = reject;
  });
  void closed.catch(() => {});
  const fatal = () => {
    failed = true;
    void stop().catch(() => {});
  };
  let discord: ReturnType<typeof connectOctagonDiscord>;
  try {
    discord = connectOctagonDiscord(store, () => room?.wake(), {
      clients: options.clients,
      clock,
      log,
      onFatal: fatal,
    });
    room = new OctagonRoom(
      store,
      Object.fromEntries(
        ids.map((id) => [
          id,
          {
            ...createAgentBinding(store, id, credentials[id].providerApiKey, {
              fetch: options.fetch,
              now: () => clock.now(),
              timeoutMs: config.runtime.provider_timeout_ms,
              signal: abort.signal,
            }),
            discord: discord.posting[id],
            available: () => discord.available(id),
          },
        ]),
      ),
      clock,
      (event, detail) => {
        log(event, detail);
        if (event === 'fatal') fatal();
      },
    );
  } catch (error) {
    store.close();
    throw error;
  }

  function stop(): Promise<void> {
    if (stopping) return stopping;
    options.onStopping?.();
    abort.abort();
    stopping = (async () => {
      const results = await Promise.allSettled([room.stop(), discord.stop()]);
      try {
        store.close();
        if (results.some((result) => result.status === 'rejected'))
          throw new Error('Shutdown failed');
        log('stopped', {});
        if (failed)
          rejectClosed(new Error('Octagon stopped after a runtime failure'));
        else resolveClosed();
      } catch {
        const error = new Error(
          'Octagon shutdown failed; durable work requires recovery',
        );
        rejectClosed(error);
        throw error;
      }
    })();
    return stopping;
  }

  return {
    store,
    room,
    closed,
    stop,
    start(): Promise<void> {
      if (stopping) return Promise.reject(new Error('Octagon is stopped'));
      if (starting) return starting;
      starting = (async () => {
        let cancel = () => {},
          removeAbort = () => {};
        const deadline = new Promise<never>((_resolve, reject) => {
          cancel = clock.schedule(config.runtime.discord_ready_timeout_ms, () =>
            reject(new Error('Discord startup timed out')),
          );
          const listener = () => reject(new Error('Octagon startup stopped'));
          abort.signal.addEventListener('abort', listener, { once: true });
          removeAbort = () =>
            abort.signal.removeEventListener('abort', listener);
        });
        try {
          log('starting', { agents: ids.length, reader: ids[0] });
          await Promise.race([
            (async () => {
              await Promise.all(
                ids.map(async (id) => {
                  try {
                    await discord.clients[id].login(
                      credentials[id].discordBotToken,
                    );
                  } catch {
                    throw new Error(
                      'Discord login failed; check configured bot credentials',
                    );
                  }
                }),
              );
              await discord.whenReady;
            })(),
            deadline,
          ]);
          if (stopping) return;
          room.start();
          log('ready', { agents: ids.length });
        } catch (error) {
          if (stopping && !failed) {
            await stopping;
            return;
          }
          failed = true;
          await stop();
          // All startup errors here originate from sanitized adapter/deadline paths.
          throw error;
        } finally {
          cancel();
          removeAbort();
        }
      })();
      return starting;
    },
  };
}
