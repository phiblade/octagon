import type { DatabaseSync } from 'node:sqlite';
import { RoomAccessDenied, RoomDeleted, RoomRateLimit } from './outer';
import type { ExternalPost, RoomReader, RoomTransport } from './outer';
import type { DiscordRoom, PlatformConfig } from './types';

export async function bounded<T>(items: T[], run: (item: T) => Promise<void>) {
  let index = 0;
  const worker = async () => {
    while (index < items.length) await run(items[index++]);
  };
  await Promise.all(Array.from({ length: Math.min(4, items.length) }, worker));
}

/** Fetch only references from the caller's authorized local page. Nothing survives the request. */
export async function pageReader(
  db: DatabaseSync,
  config: PlatformConfig,
  transport: RoomTransport,
  messageIds: number[],
  deadline: AbortSignal,
): Promise<RoomReader> {
  const groups = new Map<DiscordRoom, string[]>();
  const pages = new Map<DiscordRoom, Map<string, ExternalPost | Error>>();
  const blocked = new Map<DiscordRoom, Error>();
  if (transport.getPage && messageIds.length) {
    const rows = db
      .prepare(
        `
      WITH visible AS (SELECT value AS id FROM json_each(?))
      SELECT room, external_post AS remote FROM room_ingress_posts
        WHERE message_id IN visible
      UNION ALL
      SELECT p.room, s.remote_id AS remote FROM room_publications p
        JOIN room_publication_parts s ON p.message_id=s.message_id
        WHERE p.message_id IN visible AND p.completed=1 AND s.state='confirmed'
        AND NOT EXISTS (SELECT 1 FROM room_publication_parts x
          WHERE x.message_id=p.message_id AND x.state<>'confirmed')
    `,
      )
      .all(JSON.stringify(messageIds));
    for (const row of rows) {
      const binding = config.channels[String(row.room)]?.transport;
      if (!binding || typeof row.remote !== 'string') continue;
      if (!groups.has(binding)) groups.set(binding, []);
      groups.get(binding)!.push(row.remote);
    }
    await bounded([...groups], async ([binding, ids]) => {
      const results = new Map<string, ExternalPost | Error>();
      pages.set(binding, results);
      ids.sort((a, b) =>
        BigInt(a) > BigInt(b) ? -1 : BigInt(a) < BigInt(b) ? 1 : 0,
      );
      // Allow for interleaved channel traffic. Sparse gaps and possible deletions
      // are checked individually below, never inferred from a missing list entry.
      const budget = Math.ceil(ids.length / 100) + 2;
      let pending = ids;
      for (
        let i = 0;
        i < budget && pending.length > 1 && !deadline.aborted;
        i++
      ) {
        const wanted = pending.slice(0, 100);
        try {
          const posts = await transport.getPage!(binding, wanted);
          if (!posts.size) break;
          for (const id of wanted) {
            const post = posts.get(id);
            if (post) results.set(id, post);
          }
          pending = pending.filter((id) => !results.has(id));
        } catch (error) {
          if (roomWide(error)) blocked.set(binding, error);
          break;
        }
      }
    });
  }
  return {
    async get(binding, id) {
      const post = pages.get(binding)?.get(id);
      if (post instanceof Error) throw post;
      if (post) return post;
      const problem = blocked.get(binding);
      if (problem) throw problem;
      deadline.throwIfAborted();
      try {
        return await transport.get(binding, id);
      } catch (error) {
        if (roomWide(error)) blocked.set(binding, error);
        throw error;
      }
    },
  };
}

function roomWide(error: unknown): error is Error {
  return (
    error instanceof RoomDeleted ||
    error instanceof RoomAccessDenied ||
    error instanceof RoomRateLimit
  );
}
