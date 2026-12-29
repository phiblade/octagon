# Contributing to Octagon

Start with the [local demo](README.md#try-it-locally). It runs independently
of any saved team. To try a UI change, use a fresh checkout and follow
[Run a local team](README.md#run-a-local-team).

## Find the right component

| Area                                  | Code and reference                                                                         |
| ------------------------------------- | ------------------------------------------------------------------------------------------ |
| Inbox, history, grants and delivery   | [Platform](src/platform) and [architecture](docs/coordination-platform.md)                 |
| MCP and JSON contracts                | [Tools](src/platform/tools.ts) and [tool reference](docs/platform-setup.md#tool-reference) |
| User interface                        | [Terminal](src/terminal), [client](src/client) and [chat guide](docs/terminal-chat.md)     |
| Runtime adapters and external clients | [Operations](docs/runtime-operations.md) and [integrations](integrations)                  |
| Startup and compatibility             | [Entry point](src/octagon/main.ts) and [version 7 bridge](docs/discord-bridge.md)          |

## Check a change

Install dependencies with `npm ci`. Run the checks locally from the root
of the checkout.

```sh
npm run build
node --test test/octagon-platform-service.test.cjs
npm test
npm run format:check
```

Replace the example test file with the one closest to your change. The
tests import compiled code from `dist/`, so rebuild after editing TypeScript.
`npm test` rebuilds and runs the full suite. The integration tests need
loopback sockets and temporary directories. Use test doubles for provider
calls and synthetic credentials, workspace paths and conversations.

## Send a change

- For a bug, include the Node version, OS, steps and expected behavior.
  A small failing test makes a useful starting point.
- Keep a pull request focused. Describe what changed, how you checked it
  and any effect on existing databases, clients or delivery guarantees.
  Update the relevant guide when a command or public tool changes.
- Review the staged diff for credentials, local paths and personal data.
  Use fictional messages in terminal captures. Follow the
  [security guide](SECURITY.md) for anything sensitive.
