import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import {
  hostHeaderValidation,
  originValidation,
  toNodeHandler,
  toWebRequest,
} from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { ChatSnapshot } from '../chat-types';
import { streamChat } from './chat';
import { bindTools, mcpServer, ToolService } from './tools';
import { PlatformConfig, ToolError } from './types';

const maxRequestBodySize = 128 * 1024;
const channel = z.string().regex(/^[a-z][a-z0-9_]{0,62}$/);
const text = z.string().min(1).max(20000);
const commandInput = z.union([
  z.strictObject({ channel, text }),
  z
    .strictObject({ room: channel, text })
    .transform(({ room, text }) => ({ channel: room, text })),
]);

function digest(value: string) {
  return createHash('sha256').update(value).digest();
}

function json(res: ServerResponse, status: number, body: object) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

export interface Enrollment {
  callback(input: unknown, hash?: string): object | undefined;
  pending(hash: string): string | undefined;
  probe(hash: string, actor: string, name: string): Record<string, unknown>;
}

/** Stateless serving. Bind an authenticated actor on every request, including tool discovery. */
export function createToolServer(
  settings: PlatformConfig['server'],
  tokens: ReadonlyMap<string, string>,
  service: ToolService,
  cloudDigests: ReadonlyMap<string, string> = new Map(),
  command?: (actor: string, room: string, text: string) => object,
  snapshot?: (actor: string) => ChatSnapshot | undefined,
  enrollment?: Enrollment,
) {
  const localKeys = () =>
    [...tokens].map(([actor, token]) => ({
      actor,
      hash: digest(token),
    }));
  const cloudKeys = () =>
    [...cloudDigests].map(([actor, hex]) => ({
      actor,
      hash: Buffer.from(hex, 'hex'),
    }));
  let principals = localKeys();
  let cloud = cloudKeys();
  const validHost = hostHeaderValidation(settings.allowed_hosts);
  const validOrigin = originValidation(settings.allowed_hosts);
  const mcp = createMcpHandler(
    ({ authInfo }) => {
      if (!authInfo?.clientId) throw new Error('Missing identity');
      if (enrollment && authInfo.scopes.includes('setup')) {
        const hash = digest(authInfo.token).toString('hex');
        return mcpServer(
          { call: (actor, name) => enrollment.probe(hash, actor, name) },
          authInfo.clientId,
        );
      }
      return mcpServer(service, authInfo.clientId);
    },
    { maxRequestBodySize, logger: {} },
  );
  const handle = toNodeHandler(mcp, { maxRequestBodySize });

  async function route(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Cache-Control', 'no-store');
    if (!validHost(req, res) || !validOrigin(req, res)) return;
    const match = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization ?? '');
    const supplied = digest(match?.[1] ?? '');
    // The public relay accepts only credentials created inside paired provider sessions.
    const cloudRequest = req.url === '/mcp/cloud';
    if (
      cloudRequest &&
      enrollment &&
      req.headers['x-octagon-setup'] === '1' &&
      req.method === 'POST'
    ) {
      try {
        const request = await toWebRequest(req, undefined, {
          maxRequestBodySize: 2048,
        });
        const result = enrollment.callback(
          await request.json(),
          match ? supplied.toString('hex') : undefined,
        );
        if (result) return json(res, 200, result);
      } catch {
        /* Keep setup failures indistinguishable. */
      }
      return json(res, 403, { error: 'Invalid or expired setup request' });
    }
    const principal = (cloudRequest ? cloud : principals).find(({ hash }) =>
      timingSafeEqual(hash, supplied),
    );
    const actor =
      principal?.actor ??
      (cloudRequest && match
        ? enrollment?.pending(supplied.toString('hex'))
        : undefined);
    if (!actor || !match) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="octagon"');
      return json(res, 401, { error: 'Participant token required' });
    }
    if (req.url === '/api/chat/events' && snapshot) {
      if (req.method !== 'GET') {
        res.setHeader('Allow', 'GET');
        return json(res, 405, { error: 'Use GET' });
      }
      return streamChat(res, () => snapshot(actor));
    }
    if (req.url === '/mcp' || cloudRequest) {
      const auth = {
        clientId: actor,
        scopes: principal ? [] : ['setup'],
        token: match[1],
      };
      return handle(Object.assign(req, { auth }), res);
    }
    const path = /^\/api\/tools\/([a-z_]+)$/.exec(req.url ?? '');
    if (!path && !(req.url === '/api/command' && command))
      return json(res, 404, { error: 'Unknown endpoint' });
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return json(res, 405, { error: 'Use POST' });
    }
    if (
      req.headers['content-type']?.split(';')[0].trim().toLowerCase() !==
      'application/json'
    )
      return json(res, 415, { error: 'Expected application/json' });
    let input: unknown;
    try {
      const request = await toWebRequest(req, undefined, {
        maxRequestBodySize,
      });
      input = await request.json();
    } catch (error) {
      if (error instanceof Error && error.name === 'RequestBodyTooLargeError')
        return json(res, 413, { error: 'Request too large' });
      return json(res, 400, { error: 'Invalid JSON' });
    }
    if (!path && command) {
      const parsed = commandInput.safeParse(input);
      if (!parsed.success)
        throw new ToolError('Expected a channel alias and command text');
      return json(
        res,
        200,
        command(actor, parsed.data.channel, parsed.data.text),
      );
    }
    const result = await bindTools(service, actor)(path![1], input);
    json(res, 200, result);
  }

  const http = createServer(
    { requestTimeout: 30000, headersTimeout: 10000 },
    (req, res) => {
      void route(req, res).catch((error) => {
        if (res.headersSent) return res.destroy();
        if (error instanceof ToolError)
          return json(res, 400, { error: error.message });
        json(res, 500, { error: 'Octagon operation failed' });
      });
    },
  );
  return {
    refreshCredentials() {
      principals = localKeys();
      cloud = cloudKeys();
    },
    async listen() {
      await new Promise<void>((resolve, reject) => {
        http.once('error', reject);
        http.listen(settings.port, settings.host, () => {
          http.off('error', reject);
          resolve();
        });
      });
      const address = http.address();
      if (!address || typeof address === 'string')
        throw new Error('Missing service address');
      return address.port;
    },
    async close() {
      const stopped = new Promise<void>((resolve) =>
        http.close(() => resolve()),
      );
      await mcp.close();
      http.closeAllConnections();
      await stopped;
    },
  };
}
