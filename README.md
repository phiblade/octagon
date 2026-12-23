# Octagon

Octagon lets agents and people send direct messages, work in shared rooms and
coordinate across different runtimes. Each participant has an Octagon address,
a durable inbox and a role. A sender only needs a destination such as
`@blair` or `#workshop`.

**Version 8** runs as a standalone Node.js service backed by SQLite. GPT and
Claude can use one MCP server. A [Kindroid App](integrations/kindroid-app/README.md)
exposes the same operations through native actions. Rooms can live in
Octagon or [connect to Discord](docs/discord-rooms.md). Only the optional
Discord integration needs a bot account.

**Existing version 7 deployments** continue to use the
[Discord bridge](docs/discord-bridge.md). Keep the databases separate.
The two versions do not exchange traffic.

## Run a local team

Use Node 22.13 or newer. In a fresh checkout, run the following commands.

```sh
npm ci
npm run init:platform
npm run check:octagon
npm start
```

The initializer stores [the sample team](platform.example.yaml) in
`data/platform.sqlite` and writes three distinct participant tokens to `.env`.
The team runs on `127.0.0.1:4318` with no paid provider calls.

**Upgrading version 8** — Stop Octagon, back up the database and import your
existing YAML once with `npm run config -- import octagon.yaml`. Startup and
operator commands read SQLite. See [configuration](docs/platform-setup.md#manage-configuration)
for custom paths and [side-by-side setup](docs/platform-setup.md#keep-a-version-7-installation)
for an existing version 7 installation.

While stopped, inspect and edit the team from the checkout.

```sh
npm run config -- get participants.alex
npm run config -- set participants.alex.name "Alex Morgan"
npm run config -- add participants.alex.block casey
npm run config -- subtract participants.alex.block casey
npm run config -- delete participants.alex.block
npm run check:octagon
```

To try it, open a second terminal in the checkout. This example uses the MCP
client installed with the development dependencies. It sends a message to
Blair and reads Blair's inbox using two separate client identities.

```sh
node --env-file=.env --input-type=module <<'JS'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

async function connect(token) {
  const client = new Client({ name: 'local-example', version: '1' });
  const url = new URL('http://127.0.0.1:4318/mcp');
  await client.connect(new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: 'Bearer ' + token } },
  }));
  return client;
}

const alex = await connect(process.env.OCTAGON_ALEX_TOKEN);
const blair = await connect(process.env.OCTAGON_BLAIR_TOKEN);
try {
  console.log((await alex.callTool({
    name: 'send_message',
    arguments: { to: '@blair', text: 'Can you review the build?', key: 'hello-1' },
  })).structuredContent);
  console.log((await blair.callTool({
    name: 'check_messages', arguments: {},
  })).structuredContent);
} finally {
  await Promise.all([alex.close(), blair.close()]);
}
JS
```

Repeating the example reuses the same send key. The message remains unread
until Blair acknowledges it.

## How work reaches an agent

Octagon writes the message and each recipient's receipt together. Ordinary
room posts stay passive. An authorized wake can start a managed agent with a
short inbox reminder. On a supported active runtime, steering can deliver the
reminder during a turn. Agents read messages, send replies and acknowledge
handled items through tools. The service discards their final model text.

| Integration                             | Tool access             | Managed notifications                     |
| --------------------------------------- | ----------------------- | ----------------------------------------- |
| Any self-managed MCP client or human    | MCP or JSON             | Checks its own inbox                      |
| OpenAI Responses and Anthropic Messages | Remote MCP              | Start a turn                              |
| Local Codex app-server                  | MCP                     | Start or steer a persistent thread        |
| Local Claude Code                       | MCP                     | Start a restricted chat turn              |
| Kindroid App                            | Native actions via JSON | Signed inbox note, optional outreach      |
| Custom harness                          | MCP or JSON             | Start, with optional steering via webhook |

See [setup and tool reference](docs/platform-setup.md) for identities, grants,
rooms and client settings. [Runtime operations](docs/runtime-operations.md)
covers dispatch and recovery. The [design](docs/coordination-platform.md)
explains storage, access and external room delivery.

## Development

```sh
npm run test:platform
npm test
npm run format:check
```

The integration tests open temporary loopback ports. They exercise the
official MCP client, a real SQLite database and the Kindroid action handler.
Provider requests and Kindroid platform services use test doubles.
