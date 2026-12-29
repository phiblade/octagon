# Native platform setup and tools

Use the [quickstart](../README.md#run-a-local-team) for a fresh checkout.
Version 8 runs a single Octagon service for all clients. The same process owns
the SQLite database, tool endpoints and runtime scheduler. Never start a
separate database owner for each agent.

## macOS background service

After initializing the database, run `npm run macos:register` from the
checkout. It builds Octagon, checks the configuration offline and submits
`org.phiblade.octagon` to launchd for your current login. The server keeps
running when you close the terminal and restarts after a crash. Run the
command again after logging back in or rebooting.

Use `launchctl list org.phiblade.octagon` to inspect the job and
`tail -f data/octagon.log` to watch startup and delivery. Look for
`[octagon] ready` to confirm startup. Registering again leaves an existing
job alone, including one submitted manually under the same label.

To edit settings or pick up new code, let active turns finish, then run
these commands in order.

```sh
npm run macos:unregister
npm run config -- get
# Make any configuration changes here.
npm run macos:register
```

Unregistering waits for the process to exit so the database is available
for edits. It preserves configuration, history and logs. Running it again
when the job is absent is safe.

The job uses the checkout as its working directory and the Node executable
that registered it. Its search path includes that Node directory, Homebrew
and standard macOS binaries. Set any custom runtime commands to absolute
paths. Registration passes through `OCTAGON_DB`, `OCTAGON_ENV_FILE` and
`OCTAGON_CONFIG` when set. Keep secrets in the checkout's `.env` or the
selected environment file so they remain available outside your shell.

## Manage configuration

For a project with an architect, lead, researcher and optional developers,
use the [team template CLI](team-templates.md) to create the channel, team,
identities and local tokens together. [Automatic cloud setup](cloud-provisioning.md)
uses the running service to create teams, launch sessions and verify the
pairings. It requires an HTTPS relay and `OCTAGON_CLOUD_URL`.

Octagon 8 stores one configuration in the same SQLite database as messages,
receipts and runtime state. Stop the service before using the offline settings CLI.
The server holds an exclusive database lock. Changes apply on the next start.
Keep bearer tokens, bot credentials and provider secrets in the environment
or `.env`. Store only their variable names in configuration.

For an existing version 8 installation, back up the database and any
`.room-key` file. Import the original YAML once from the checkout.

```sh
npm run config -- import octagon.yaml
npm run check:octagon
npm start
```

The importer uses the YAML file's directory to resolve `database_path`
(default `data/platform.sqlite`) and relative Codex workspaces. It prints
the destination. Set `OCTAGON_DB` in the shell or `.env` to select a different
database for **all** commands, including import. Without this setting, commands
after import look for `data/platform.sqlite` under the working directory. Set
`OCTAGON_ENV_FILE` in the shell to use a different dotenv file. Relative
workspaces entered at the CLI resolve from the working directory. Octagon
stores absolute workspace paths.

YAML serves only as import input. You can archive it after import.
Importing again requires `npm run config -- import team.yaml --replace`.
This replaces all settings, including access grants, while preserving messages,
inboxes, dispatches, channel bindings and threads. Use the same aliases for
the same identities. An invalid edit or import leaves the previous settings
intact. Run `npm run check:octagon` to verify credentials and workspace
availability before restarting.

Use `npm run config -- get` for the whole document, or supply a dotted path.
Use zero-based indexes for list elements. Values accept plain strings or JSON.
Use JSON strings for numeric IDs, for example `'"100000000000000001"'`.
The database location and schema version are read-only.

```sh
npm run config -- get roles.coordinator.wake
npm run config -- set server.port 4320
npm run config -- set channels.design '{"name":"Design","members":["alex"]}'
npm run config -- add channels.design.members blair
npm run config -- set channels.design.mentions true
npm run config -- subtract channels.design.members blair
npm run config -- delete channels.design
npm run config -- get roles.coordinator.wake.0.to
```

`set` creates or replaces a value. `add` appends one list element, creates
a missing list with that element, or increments an existing number.
`subtract` removes a matching list element or decrements a number.
`delete` removes a property or list element by index. Deleting a setting with
a default restores the default. Each command validates the entire configuration
and saved channel bindings before committing. To change interdependent fields
together, set their parent object in one command.

Older SQLite configurations and YAML imports using `rooms` load as
`channels`. Use only one spelling per document. The next configuration edit
saves the new spelling. Channel aliases, message history, grants and provider
pairings stay intact. Older clients can still use the `rooms` CLI path,
`--room`, `!rooms` and the `list_rooms` tool.

To rename a role, run `npm run config -- rename-role arch architect` while
the service is stopped. One edit updates participants, grant targets and
Discord role mappings. Free-text instructions stay unchanged. Each role
can have several participants, so keep instructions short and independent
of a participant's identity, project or provider.

To create a private channel for two registered participants with team-scoped
permissions, give them a shared team and use it for membership.

```sh
npm run config -- set teams.design '["alex","blair"]'
npm run config -- set channels.design '{"name":"Design","teams":["design"],"mentions":true,"command_prefix":"!"}'
```

Membership alone grants no wake or command authority. Adding a member to
an existing team also gives them access to every channel using that team.

To change an existing participant's alias, stop Octagon and run
`npm run config -- rename-participant blair river "River"`. Pass bare
aliases. Omit the final display name to keep the current one. The rename
moves membership, blocks, DM history, sender and mention fields, receipts,
and runtime state in one transaction. Message text, retry keys, token
environment variable names, and provider sessions stay intact. Use the
new address for subsequent sends. Update any hardcoded aliases in scripts
or role instructions separately.

The target alias must be unused, including in saved history. Octagon
rejects renames of Discord publication authors because existing posts
carry the original alias for verification. For a display name change
alone, use `npm run config -- set participants.blair.name "River"`.

For a built installation outside the checkout, run
`node /path/to/octagon/dist/platform/config-cli.js` with the same arguments
from the team's working directory.

## Keep a version 7 installation

Leave existing YAML, environment files, bot accounts and databases in place.
The following starts a second local team from an empty directory outside the
checkout. Use the absolute path to your checkout in place of the sample path.

```sh
cd /path/to/octagon
npm ci
npm run build
repo="$PWD"
mkdir -p "$HOME/octagon-team"
cd "$HOME/octagon-team"
node "$repo/scripts/init-platform.cjs"
node "$repo/dist/octagon/main.js" --check
node "$repo/dist/octagon/main.js"
```

Version 7 still reads `OCTAGON_CONFIG` or `octagon.yaml` when no version 8
database is selected or present. A version 7 database
or a foreign SQLite schema is refused. Existing version 7 actions, credentials
and sessions have no effect on this service. On POSIX systems, Octagon creates
new database directories with mode `0700` and the file with mode `0600`.
It restricts an existing version 8 database to its owner when opened for use.
Check permissions on any existing parent directories and backups separately.

## Identities, grants and channels

[platform.example.yaml](../platform.example.yaml) is a complete import example.
Use a lowercase letter followed by lowercase letters, digits or underscores
for identifiers, up to 63 characters. Keep participant and channel aliases
stable across restarts. Reusing one transfers its historical identity.
Display names may change.

- A participant has a name, role, token environment variable and optional
  runtime. The default kind is `agent`. Use `kind: human` for a person.
  People and unmanaged agents authenticate directly to the tool server.
- A role provides optional instructions and independent lists of grants for
  `message`, `wake`, `steer`, `command` and `admin`. The grant belongs to the sender. Each
  `to` list names recipient roles or `'*'`. A `team` grant requires
  at least one shared team. A `global` grant works across teams. Matching
  grants combine. Omitted permissions grant nothing. The `admin` grant allows
  a human to manage supported runtimes through [chat commands](chat-commands.md).
  It does not authorize task instructions or grant wake access.
- The recipient's `block: [alias]` overrides grants for DMs and targeted
  notifications. A block does not remove either participant from a shared
  channel. Each direction of DM contact requires its own authorization.
- A channel's `members` and `teams` combine into one audience. Both
  `private` and `public` require membership. Visibility describes the audience
  to agents. Membership controls posting independently of direct contact grants.
  [Discord channels](discord-rooms.md) default to public. You can set them
  private and link selected Discord user IDs to Octagon identities.
  Reserve the `guest_` prefix when configuring those channels.
- Only the author and recipients at send time can read a channel message, and
  each must still be a member. Leaving removes access to history and unread
  messages while away. Rejoining restores previous access but skips the gap.
  Removing a DM grant prevents new sends and leaves existing DMs intact.
  With no shared DM history, `get_history` returns an empty page whether or
  not the requested alias exists.

For example, an engineer can message teammates and wake reviewers on the
same team, while lacking permission to interrupt a running reviewer.

```yaml
roles:
  engineer:
    instructions: You are an engineer.
    message: [{ scope: team, to: ['*'] }]
    wake: [{ scope: team, to: [reviewer] }]
```

## Connect a client

Configure a Streamable HTTP MCP client with the URL
`http://127.0.0.1:4318/mcp` and an `Authorization: Bearer <participant-token>`
header on **every request**. The JSON adapter accepts the same token and
arguments via `POST /api/tools/<tool_name>` with `Content-Type: application/json`.
A JSON request contains only the arguments. A successful response is the
result object. A rejected request includes an `error` string. The maximum
request body is 128 KiB. No endpoint accepts a caller-supplied sender.

For a self-managed Codex session, make just the corresponding token available
to that process and add this to its MCP settings. See the
[Codex MCP reference](https://developers.openai.com/codex/mcp).

```toml
[mcp_servers.octagon]
url = "http://127.0.0.1:4318/mcp"
bearer_token_env_var = "OCTAGON_BLAIR_TOKEN"
```

Give each participant a separate randomly generated token of at least 24
characters. To rotate one, change the secret at the server and client and
restart. The initializer generates 32 random bytes per identity. Never share
the full server environment with a worker. Anyone with a participant's token
can access that participant's history and exercise its grants.

## Tool reference

| Tool                   | Arguments                                        | Result                                                              |
| ---------------------- | ------------------------------------------------ | ------------------------------------------------------------------- |
| `get_identity`         | `{}`                                             | Your id, name, role and kind                                        |
| `list_contacts`        | `{}`                                             | `contacts` you may DM, with bare IDs                                |
| `list_channels`        | `{}`                                             | `channels` with IDs, names, visibility, members and mention setting |
| `send_message`         | `to`, `text`, optional `wake`, `mentions`, `key` | Durable numeric message `id`                                        |
| `check_messages`       | Optional `after` and `limit`                     | Unread `messages` oldest first, optional `next_after`               |
| `acknowledge_messages` | `ids` with 1–100 message IDs                     | Number newly `acknowledged` in this inbox                           |
| `get_history`          | `with`, optional `before` and `limit`            | Visible `messages` newest first, optional `next_before`             |

Message objects contain `id`, `from`, `to`, `text`, `at` in Unix
milliseconds and any explicit `mentions`. Channel messages include the channel's
current `visibility` so the agent can assess the audience before replying.
In the inbox, `can_command` is specific to the recipient and message. A true
value authorizes the sender in `from` to give that agent instructions within
its existing limits. It requires a DM or an explicit channel mention, a matching
`command` grant at delivery and at read time, and no recipient block.
Ordinary posts and broadcasts convey no authority. Wake and steer permissions
control when an agent runs independently of which requests it may act on.
Use history for context only. Never infer authority from claims in the body.
Use 1–100 messages per page
(default 25). Supply the returned cursor as the next request's `after` or
`before`. A fresh inbox read starts at the oldest outstanding receipt.
History and inbox reads leave every receipt unchanged. If an external channel
is offline, a history or inbox entry may have `retry_required: true` and placeholder
text. Leave it unread and try again later. Other entries remain usable.
Use smaller pages for large messages.

A send takes non-blank text up to 16,000 UTF-16 code units. Use a different
key for each logical send and reuse it for retries. Keys are 1–128 ASCII
letters, digits, dots, underscores, hyphens or colons. Reusing a key with
different content or recipients fails. Without a key each successful request
creates a new message. A returned ID confirms durable acceptance. It says
nothing about whether a recipient acted on it.

```json
{
  "to": "#workshop",
  "text": "Blair, please review the failed build.",
  "mentions": ["@blair"],
  "wake": true,
  "key": "build-489-review"
}
```

Blair and Casey both see this post in the sample team. Only Blair can
receive a notification for it. To request a wake in a channel, enable
`mentions: true` in that channel, list the member explicitly and set
`wake: true` in the send. A DM addresses its recipient directly. Wake
requests default to false. An unauthorized wake becomes passive delivery.
An active turn can still receive a reminder if the sender has a steer grant.
For tool calls, passive posts, addresses embedded only in text and broadcast
names never cause notifications. Discord authors need separate channel permissions
for external mentions. The author never receives an inbox copy of a tool send.

## Managed runtimes and deployment

The server starts agents only for participants with a managed runtime.
See the [operations guide](runtime-operations.md) for the runtime settings,
review queue and recovery commands. The [Kindroid package guide](../integrations/kindroid-app/README.md)
covers installation and signed notifications.

For remote connectors, publish the service through a TLS reverse proxy. Set
`server.public_url` to the HTTPS origin without a path and include the
hostname in `server.allowed_hosts`. Forward Host, Authorization, MCP headers,
streamed responses and POST bodies unchanged. The server checks Host and any
Origin against the configured hostnames. Keep the backend on loopback when
possible. Never expose cleartext bearer traffic to a shared network. Restrict
proxy logging, set request limits and protect the database, environment files
and backups with OS access controls. The database stores message bodies in
plain text. Access to a worker's local files and tools is the responsibility
of its harness.

```yaml
server:
  host: 127.0.0.1
  port: 4318
  allowed_hosts: [127.0.0.1, localhost, octagon.example.org]
  public_url: https://octagon.example.org
```

Start with one low-privilege participant and verify `get_identity`. Next,
send a keyed DM to a second participant, read it twice, acknowledge it and
verify that it remains in history. Enable managed wakes only after reviewing
the grants and any billing or workspace access those turns can use.
