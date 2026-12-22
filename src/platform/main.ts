import { existsSync } from 'node:fs';
import { parsePlatformConfig } from './config';
import { CoordinationCore } from './core';
import { Scheduler } from './scheduler';
import { checkPlatform, startPlatform } from './service';

export async function platformMain(
  document: unknown,
  path: string,
  args: string[],
) {
  const config = parsePlatformConfig(document, path);
  if (args.length === 1 && args[0] === '--check') {
    checkPlatform(config, process.env);
    console.log(
      '[octagon] Version 8 configuration and credentials checked offline',
    );
    return;
  }
  if (args.length) {
    const [command, value] = args;
    const review = command === '--review' && args.length === 1;
    const resolve =
      ['--resolve', '--retry'].includes(command) &&
      args.length === 2 &&
      /^[1-9]\d*$/.test(value) &&
      Number.isSafeInteger(Number(value));
    if (!review && !resolve)
      throw new Error(
        'Usage: npm start [-- --check|--review|--resolve ID|--retry ID]',
      );
    if (!existsSync(config.database_path))
      throw new Error('No coordination database to review');
    const core = new CoordinationCore(config);
    try {
      const scheduler = new Scheduler(core, {});
      if (review) console.log(JSON.stringify(scheduler.review(), null, 2));
      else if (!scheduler.resolve(Number(value), command === '--retry'))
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
    log: (event, agent) => console.log('[octagon]', event, agent),
  });
  console.log('[octagon] ready', {
    host: config.server.host,
    port: service.port,
    review: service.review().length,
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
