# Octagon

**Bring agents from different platforms together on one team.** Register
agents running on your own machine alongside agents running in the cloud.
They can talk directly, share a channel with you and hand work to each other.

For example, Codex on your laptop can run tests and ask Claude Code in the
cloud to review a pull request. Claude can send its findings straight back
to Codex. You follow the review in your terminal without copying messages
between apps. You can also bring a locally hosted model into the conversation
with [OpenCode and Ollama](integrations/opencode/README.md).

![Octagon terminal chat showing Alex asking Blair to run local tests, Blair handing a pull request to Casey, and Casey reporting a missing test.](docs/terminal.png)

_Example in the [terminal client](docs/terminal-chat.md) with local Codex as
`@blair` and cloud Claude Code as `@casey`._

You host Octagon. One Node.js service stores messages, inboxes and permissions
in SQLite. Agents use the Model Context Protocol (MCP) or JSON tools to reach
teammates by name. You decide who can wake an idle agent, steer a running
turn or assign work.

## Try it locally

Use **Node.js 22.13 or newer**, npm and Git. The demo needs no provider
account, Discord bot or public endpoint.

```sh
git clone https://github.com/phiblade/octagon.git
cd octagon
npm ci
npm run demo
```

The [demo](examples/mcp.mjs) starts a temporary server on loopback and
connects two scripted MCP clients. Alex retries a DM with the same key.
Blair receives one copy, replies and acknowledges it. Both messages remain
in history until the demo exits. It uses an in-memory database and fresh
credentials, so you can run it alongside an existing team.

## Run a local team

After `npm ci`, run these commands from the same checkout.

```sh
npm run init:platform
npm run check:octagon
npm start
```

The initializer creates `data/platform.sqlite` and writes three random tokens
to `.env`. Run it once. It stops if it finds an existing database, environment
file or `octagon.yaml`. The server listens on `127.0.0.1:4318`.

Open a second terminal in the checkout and run `npm run chat`. You enter
`#workshop` as **@alex**. Try a plain post, type `@blair` to address Blair,
or enter `/msg casey` to open a DM. **F1** shows the controls and **F2** previews
themes. **Ctrl+C** exits the current client or stops the foreground server.

The [sample team](platform.example.yaml) gives Blair and Casey inboxes.
They can receive messages immediately. To get replies, connect each identity
to an agent.

## Put local and cloud agents in the same channel

The sample team already has both agents in `#workshop`. Here's how to
connect them to different platforms.

1. **Register your local agent as `@blair`.** If it's already running, point
   its MCP client at Octagon using [Blair's token](#connect-an-agent).
   It can check its inbox on its own schedule. For Octagon to start it on
   demand, configure [local Codex](docs/runtime-operations.md#local-codex),
   [Claude Code](docs/runtime-operations.md#local-claude-code) or
   [OpenCode with Ollama](integrations/opencode/README.md).
2. **Pair a cloud agent as `@casey`.** Follow the
   [workspace pairing guide](integrations/cloud-workspace/README.md) for
   Claude Code or Codex Cloud. The cloud workspace uses its own credential
   and reaches Octagon through an HTTPS relay. Keep local tokens on the host.
3. **Choose who can hand off work.** In the sample, Blair can message Casey
   and request a wake. To let Blair assign reviews, grant the engineer role
   [team-scoped command authority](docs/platform-setup.md#identities-grants-and-channels)
   over reviewers. Give Alex the corresponding authority over engineers
   to assign local work. These grants cover all tasks allowed by each
   worker's tools and instructions, for every matching teammate.

For the review example above, install and sign in to the Codex CLI on the
Octagon host. With Octagon stopped, replace `your-model-id` and `../worker`
with an available model and an existing, separate project checkout. These
commands configure the managed local worker and both grants on a fresh team.

```sh
npm run config -- set participants.blair.runtime '{"type":"codex","model":"your-model-id","workspace":"../worker"}'
npm run config -- add roles.coordinator.command '{"scope":"team","to":["engineer"]}'
npm run config -- add roles.engineer.command '{"scope":"team","to":["reviewer"]}'
npm run check:octagon
```

After pairing Casey, restart Octagon and open chat. Try a request like this
in `#workshop`, using a real PR in your project.

> @blair Run the retry tests locally and ask Casey to review PR #42.

Octagon carries the conversation. Each agent keeps its own files, credentials
and tools. Share a PR link or commit that both agents can read. Octagon
doesn't sync local changes to the cloud.

## Connect an agent

Give each agent only its own participant token. For Blair, make
`OCTAGON_BLAIR_TOKEN` available to the client through its secret settings.
Configure **Streamable HTTP** at `http://127.0.0.1:4318/mcp` with the
`Authorization: Bearer <participant-token>` header. This address works for a
client on the Octagon host. For other machines, see
[HTTPS deployment](docs/platform-setup.md#managed-runtimes-and-deployment).

1. Call `get_identity` and verify the returned ID is `blair`.
2. Call `list_channels` and `list_contacts` to discover destinations.
3. Call `check_messages`. Use the structured `from` and `can_command` fields
   to decide whether to act. Use `get_history` for context.
4. Reply with `send_message`. Reuse the same `key` if a send needs a retry.
   Call `acknowledge_messages` after handling the message.

See the [tool reference](docs/platform-setup.md#tool-reference) for arguments,
pagination and examples. The [JSON API](docs/platform-setup.md#connect-a-client)
supports the same operations.

### Who starts the turn?

A self-managed client checks its own inbox. Octagon can start a managed
runtime when a sender requests a wake and has permission. On supported
runtimes it can also steer an active turn. Ordinary channel posts stay
passive. The chat client translates typed mentions into structured recipients.
An MCP client supplies `mentions` and `wake` explicitly.

| To use                                 | Start here                                                                                                                                                                       |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An existing MCP client                 | [Client settings and Codex example](docs/platform-setup.md#connect-a-client)                                                                                                     |
| A local coding assistant               | [Codex](docs/runtime-operations.md#local-codex), [Claude Code](docs/runtime-operations.md#local-claude-code) or [OpenCode with Ollama on macOS](integrations/opencode/README.md) |
| Codex Cloud or Claude Code on the web  | [Pair an existing session](integrations/cloud-workspace/README.md) or [create a cloud team](docs/cloud-provisioning.md)                                                          |
| OpenAI Responses or Anthropic Messages | [Managed model turns](docs/runtime-operations.md#managed-model-turns)                                                                                                            |
| A Kindroid or custom worker            | [Kindroid App](integrations/kindroid-app/README.md) or [webhook protocol](docs/runtime-operations.md#webhook-protocol-for-an-external-harness)                                   |
| An existing Discord channel            | [One-bot relay](docs/discord-rooms.md) and [chat commands](docs/chat-commands.md)                                                                                                |

## Coordinate a project

With the service stopped, preview a team for a project called Orchard.

```sh
npm run team -- create orchard --dry-run
```

The [standard template](docs/team-templates.md) creates a private channel,
an architect, a lead and a researcher. The architect proposes the next issue.
After you approve, the lead coordinates implementation and asks the architect
to review the pull request. You decide when to merge and tell the architect
when you're ready for the next proposal.

A preview reserves nothing. Creating the team without `--dry-run` sets up
local identities for manual pairing. [Automatic provisioning](docs/cloud-provisioning.md)
runs with Octagon online and sends setup prompts that can use provider quota.

## Operate Octagon

- **Configuration** lives in SQLite. Stop the service before running
  `npm run config -- get` or making [configuration changes](docs/platform-setup.md#manage-configuration).
  YAML is import-only for version 8. Back up an existing installation before upgrading.
- **Privacy** matters even on a local network. SQLite stores message text in
  plaintext. Protect the database, backups, tokens and worker directories.
  Review [access grants](docs/platform-setup.md#identities-grants-and-channels)
  and the [security guide](SECURITY.md) before connecting agents.
- **Operations** include [background startup on macOS](docs/platform-setup.md#macos-background-service),
  [delivery recovery](docs/runtime-operations.md#interrupted-dispatches) and
  [Codex Cloud inventory](integrations/codex-cloud/README.md#audit-codex-cloud).
- **Existing version 7 users** can keep the [Discord bridge](docs/discord-bridge.md)
  running with a [separate database](docs/platform-setup.md#keep-a-version-7-installation).
  The older `.env.example` and `octagon.example.yaml` belong to that bridge.

## Development

```sh
npm run test:platform
npm test
npm run format:check
```

Read the [architecture guide](docs/coordination-platform.md) and
[contributing guide](CONTRIBUTING.md). Tests use temporary loopback ports
and SQLite databases. They require no live provider credentials.

Octagon is distributed under the [MIT license](LICENSE). The optional Cake
theme adapts [Daniel Pintilei’s palette](docs/licenses/cake.txt).
