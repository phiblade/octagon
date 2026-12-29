import { participantTokens } from './config';
import { resetCodexThread } from './codex';
import { CoordinationCore } from './core';
import { PlatformDatabase } from './database';
import { readSettings } from './settings';
import { Scheduler } from './scheduler';
import { checkPlatform, startPlatform } from './service';

export async function platformMain(path: string, args: string[]) {
  const storage = new PlatformDatabase(
    path,
    args[0] === '--check' ? 'read' : 'existing',
  );
  try {
    await run(storage, args);
  } finally {
    storage.close();
  }
}

async function run(storage: PlatformDatabase, args: string[]) {
  const { config } = readSettings(storage);
  if (args.length === 1 && args[0] === '--check') {
    checkPlatform(config, process.env, storage);
    console.log(
      '[octagon] Version 8 configuration and credentials checked offline',
    );
    return;
  }
  if (args.length) {
    const [command, value, remoteId] = args;
    const review = command === '--review' && args.length === 1;
    const reset = command === '--reset-thread' && args.length === 2;
    const id = Number(value);
    const validId = /^[1-9]\d*$/.test(value) && Number.isSafeInteger(id);
    const resolve =
      ['--resolve', '--retry'].includes(command) &&
      args.length === 2 &&
      validId;
    const posts = command === '--review-posts' && args.length === 1;
    const retryPost =
      command === '--retry-post' && args.length === 2 && validId;
    const dropPost = command === '--drop-post' && args.length === 2 && validId;
    const confirmPost =
      command === '--confirm-post' &&
      args.length === 3 &&
      validId &&
      /^[1-9]\d{0,19}$/.test(remoteId);
    if (
      !review &&
      !resolve &&
      !reset &&
      !posts &&
      !retryPost &&
      !dropPost &&
      !confirmPost
    )
      throw new Error(
        'Usage: npm start [-- --check|--review|--resolve ID|--retry ID|--reset-thread ALIAS|--review-posts|--retry-post PART_ID|--drop-post PART_ID|--confirm-post PART_ID MESSAGE_ID]',
      );
    if (
      reset &&
      (!Object.prototype.hasOwnProperty.call(config.participants, value) ||
        config.participants[value].runtime.type !== 'codex')
    )
      throw new Error('Specify a configured Codex participant alias');
    const core = new CoordinationCore(config, Date.now, storage);
    try {
      if (posts) {
        console.log(JSON.stringify(core.outbox.review(), null, 2));
        return;
      }
      if (dropPost) {
        if (!core.outbox.drop(id))
          throw new Error('Unknown or unreviewable publication part');
        console.log(
          'Abandoned the remaining publication and cleared the local body. Published parts remain on Discord.',
        );
        return;
      }
      if (retryPost) {
        if (!core.outbox.retry(id))
          throw new Error('Unknown or unreviewable publication part');
        console.log('Released publication for retry on startup');
        return;
      }
      if (confirmPost) {
        if (!config.discord) throw new Error('No Discord channels configured');
        participantTokens(config, process.env);
        const { createDiscordTransport } = await import('./discord');
        const transport = createDiscordTransport(
          process.env[config.discord.token_env]!,
        );
        try {
          if (!(await core.outbox.confirm(id, remoteId, transport)))
            throw new Error('Publication could not be verified');
          console.log('Verified publication without reposting');
        } finally {
          await transport.close();
        }
        return;
      }
      if (reset) {
        resetCodexThread(core.db, value);
        console.log(
          `Detached the saved thread for ${value}. Check --review for any pending dispatches.`,
        );
        return;
      }
      const scheduler = new Scheduler(core, {});
      if (review) console.log(JSON.stringify(scheduler.review(), null, 2));
      else if (!scheduler.resolve(id, command === '--retry'))
        throw new Error('Unknown dispatch or already reviewed');
      else
        console.log(
          command === '--retry'
            ? 'Released for retry on startup'
            : 'Resolved without replay',
        );
    } finally {
      core.close();
    }
    return;
  }
  const service = await startPlatform(config, process.env, {
    storage,
    log: (event, agent) => console.log('[octagon]', event, agent),
  });
  console.log('[octagon] ready', {
    host: config.server.host,
    port: service.port,
    review: service.review().length,
    postsToReview: service.reviewPosts().length,
  });
  let stop!: () => void;
  const stopped = new Promise<void>((resolve) => {
    stop = resolve;
  });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    await stopped;
    await service.close();
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
