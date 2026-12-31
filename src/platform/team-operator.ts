import { createServer, request } from 'node:http';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { aliasSchema } from './config';
import { repository } from './team-templates';

const name = z.string().min(1).max(64);
const environmentId = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.~-]{0,200}$/);
const localPath = z
  .string()
  .min(1)
  .max(4096)
  .refine((p) => resolve(p) === p && !p.includes('\0'));

export const operation = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('create'),
    team: aliasSchema,
    template: aliasSchema,
    coordinator: name.optional(),
    goal: z.string().max(2000).optional(),
    tracker: z.string().max(500).optional(),
    developers: z.int().nonnegative().max(100).optional(),
    overrides: z.strictObject({
      principal: z.array(name).max(1).optional(),
      architect: z.array(name).max(1).optional(),
      lead: z.array(name).max(1).optional(),
      researcher: z.array(name).max(1).optional(),
      dev: z.array(name).max(100).optional(),
    }),
    preview: z.boolean().optional(),
    repo: repository,
    checkout: localPath,
    codexEnv: environmentId.optional(),
    steerCommand: localPath.optional(),
  }),
  z.strictObject({ action: z.literal('status'), team: aliasSchema }),
  z.strictObject({
    action: z.literal('resume'),
    team: aliasSchema,
    agent: aliasSchema.optional(),
    session: z.string().min(1).max(100).optional(),
    noSession: z.boolean().optional(),
    checkout: localPath.optional(),
    codexEnv: environmentId.optional(),
  }),
]);

export type Operation = z.infer<typeof operation>;

export interface Progress {
  team: string;
  repo: string;
  agents: {
    id: string;
    role: string;
    provider: string;
    model: string;
    environment: string;
    state: string;
    session?: string;
    actualModel?: string;
    reason?: string;
    busy?: boolean;
  }[];
}

// The database owner is the operator. Authenticate both ends by filesystem
// ownership and a non-shared directory, never by a participant credential.
function socketPath(db: string, create: boolean) {
  const path = resolve(db);
  const key = createHash('sha256').update(path).digest('hex').slice(0, 16);
  const dir = join(dirname(path), '.octagon-' + key);
  if (create) mkdirSync(dir, { mode: 0o700, recursive: true });
  const info = lstatSync(dir);
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    info.mode & 0o077
  )
    throw new Error('Expected a private operator directory');
  const socket = join(dir, 'op');
  if (Buffer.byteLength(socket) >= (process.platform === 'darwin' ? 104 : 108))
    throw new Error(
      'Operator socket path too long. Use a shorter database directory.',
    );
  return socket;
}

export async function listenOperator(
  db: string,
  run: (input: Operation) => Promise<Progress>,
) {
  const path = socketPath(db, true);
  // Only called after obtaining Octagon's exclusive database lock.
  const stale = lstatSync(path, { throwIfNoEntry: false });
  if (stale?.isSocket()) unlinkSync(path);
  const server = createServer({ requestTimeout: 10000 }, async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    try {
      if (
        req.url !== '/team' ||
        req.method !== 'POST' ||
        req.headers.origin ||
        req.headers.host !== 'localhost' ||
        req.headers['content-type'] !== 'application/json'
      )
        throw new Error();
      let data = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        data += chunk;
        if (data.length > 32768) throw new Error();
      }
      const value = operation.parse(JSON.parse(data));
      try {
        res.end(JSON.stringify(await run(value)));
      } catch (error) {
        res.statusCode = 409;
        res.end(
          JSON.stringify({
            error:
              error instanceof Error ? error.message : 'Team operation failed',
          }),
        );
      }
    } catch {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: 'Invalid team operation' }));
    }
  });
  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(path, ok);
  });
  return () => {
    server.closeAllConnections();
    server.close();
  };
}

export async function operatorRequest(
  db: string,
  input: Operation,
): Promise<Progress> {
  if (!operation.safeParse(input).success)
    throw new Error(
      'Invalid provisioning options. Check project, OWNER/REPO, environment and paths.',
    );
  const offline = new Error(
    'Start Octagon with OCTAGON_CLOUD_URL and the same OCTAGON_DB to manage cloud teams.',
  );
  let socket: string;
  try {
    socket = socketPath(db, false);
  } catch {
    throw offline;
  }
  return new Promise((ok, fail) => {
    const req = request(
      {
        socketPath: socket,
        method: 'POST',
        path: '/team',
        headers: { host: 'localhost', 'content-type': 'application/json' },
        agent: false,
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (part) => (data += part));
        res.once('error', () => fail(offline));
        res.on('end', () => {
          try {
            const value = JSON.parse(data);
            if (res.statusCode !== 200) fail(new Error(value.error));
            else ok(value);
          } catch {
            fail(offline);
          }
        });
      },
    );
    req.setTimeout(15000, () => req.destroy());
    req.on('error', () => fail(offline));
    req.end(JSON.stringify(input));
  });
}
