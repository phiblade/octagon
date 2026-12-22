import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import {
  hostHeaderValidation,
  originValidation,
  toNodeHandler,
  toWebRequest,
} from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { bindTools, mcpServer, ToolService } from './tools';
import { PlatformConfig, ToolError } from './types';

const maxRequestBodySize = 128 * 1024;

function digest(value: string) {
  return createHash('sha256').update(value).digest();
}

function json(res: ServerResponse, status: number, body: object) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

/** Stateless serving. Bind an authenticated actor on every request, including tool discovery. */
export function createToolServer(
  settings: PlatformConfig['server'],
  tokens: ReadonlyMap<string, string>,
  service: ToolService,
) {
  const principals = [...tokens].map(([actor, token]) => ({
    actor,
    hash: digest(token),
  }));
  const validHost = hostHeaderValidation(settings.allowed_hosts);
  const validOrigin = originValidation(settings.allowed_hosts);
  const mcp = createMcpHandler(
    ({ authInfo }) => {
      if (!authInfo?.clientId) throw new Error('Missing identity');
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
    const principal = principals.find(({ hash }) =>
      timingSafeEqual(hash, supplied),
    );
    if (!principal || !match) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="octagon"');
      return json(res, 401, { error: 'Participant token required' });
    }
    const { actor } = principal;
    if (req.url === '/mcp') {
      const auth = { clientId: actor, scopes: [], token: match[1] };
      return handle(Object.assign(req, { auth }), res);
    }
    const path = /^\/api\/tools\/([a-z_]+)$/.exec(req.url ?? '');
    if (!path) return json(res, 404, { error: 'Unknown endpoint' });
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
    const result = await bindTools(service, actor)(path[1], input);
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
