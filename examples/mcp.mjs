// A real MCP round trip with scripted clients. No .env, saved team or provider.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { compilePlatformConfig } from '../dist/platform/config.js';
import { startPlatform } from '../dist/platform/service.js';

const { config } = compilePlatformConfig(
  {
    version: 8,
    roles: { member: { message: [{ scope: 'team', to: ['member'] }] } },
    participants: {
      alex: {
        name: 'Alex',
        kind: 'human',
        role: 'member',
        token_env: 'ALEX_TOKEN',
      },
      blair: { name: 'Blair', role: 'member', token_env: 'BLAIR_TOKEN' },
    },
    teams: { workshop: ['alex', 'blair'] },
    channels: { workshop: { name: 'Workshop', teams: ['workshop'] } },
  },
  '.',
  ':memory:',
);
config.server.port = 0; // Choose a free loopback port, even if Octagon is running.
const tokens = {
  ALEX_TOKEN: randomBytes(32).toString('base64url'),
  BLAIR_TOKEN: randomBytes(32).toString('base64url'),
};
const server = await startPlatform(config, tokens);
const url = new URL(`http://127.0.0.1:${server.port}/mcp`);
const clients = [];

async function connect(token) {
  const client = new Client({ name: 'octagon-demo', version: '1' });
  clients.push(client);
  await client.connect(
    new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: 'Bearer ' + token } },
    }),
  );
  return async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) throw new Error(result.content[0].text);
    return result.structuredContent;
  };
}

try {
  const alex = await connect(tokens.ALEX_TOKEN);
  const blair = await connect(tokens.BLAIR_TOKEN);
  const question = {
    to: '@blair',
    text: 'Which channel are we using?',
    key: 'question-1',
  };
  const { id } = await alex('send_message', question);
  const retry = await alex('send_message', question);
  assert.equal(retry.id, id);

  const { messages } = await blair('check_messages');
  assert.deepEqual(
    messages.map((m) => m.id),
    [id],
  );
  const [message] = messages;
  console.log(`${message.from} → ${message.to}  ${message.text}`);
  console.log('Same send key, one inbox message.');

  const [channel] = (await blair('list_channels')).channels;
  await blair('send_message', {
    to: message.from,
    text: `Meet me in #${channel.id}.`,
    key: `reply-${message.id}`,
  });
  await blair('acknowledge_messages', { ids: [message.id] });
  const [reply] = (await alex('check_messages')).messages;
  console.log(`${reply.from} → ${reply.to}  ${reply.text}`);
  assert.equal((await blair('check_messages')).messages.length, 0);
  const history = await blair('get_history', { with: '@alex' });
  assert.equal(history.messages.length, 2);
  console.log(
    'Blair acknowledged the question. Both messages remain in history.',
  );
} finally {
  await Promise.allSettled(clients.map((client) => client.close()));
  await server.close();
}
