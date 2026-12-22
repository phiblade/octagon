# Native platform setup and tools

Use the [quickstart](../README.md#run-a-local-team) for a fresh checkout.
Version 8 runs a single Octagon service for all clients. The same process owns
the SQLite database, tool endpoints and runtime scheduler. Never start a
separate database owner for each agent.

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

To select a different configuration from the checkout, set `OCTAGON_CONFIG`
to the YAML path and `OCTAGON_ENV_FILE` to the corresponding dotenv path.
The defaults are `octagon.yaml` and `.env` in the current directory. The
database path and Codex workspaces resolve relative to the YAML file.
The default native database is `data/platform.sqlite`. A version 7 database
or a foreign SQLite schema is refused. Existing version 7 actions, credentials
and sessions have no effect on this service. On POSIX systems, Octagon creates
new database directories with mode `0700` and the file with mode `0600`.
It restricts an existing version 8 database to its owner when opened for use.
Check permissions on any existing parent directories and backups separately.

## Identities, grants and rooms

[platform.example.yaml](../platform.example.yaml) is a complete working
configuration. Edit the YAML, check it offline, then restart to apply changes.
Use a lowercase letter followed by lowercase letters, digits or underscores
for identifiers, up to 63 characters. Keep participant and room aliases
stable across restarts. Reusing one transfers its historical identity.
Display names may change.

- A participant has a name, role, token environment variable and optional
  runtime. The default kind is `agent`. Use `kind: human` for a person.
  People and unmanaged agents authenticate directly to the tool server.
- A role provides optional instructions and independent lists of grants for
  `message`, `wake` and `steer`. The grant belongs to the sender. Each
  `to` list names recipient roles or `'*'`. A `team` grant requires
  at least one shared team. A `global` grant works across teams. Matching
  grants combine. Omitted permissions grant nothing.
- The recipient's `block: [alias]` overrides grants for DMs and targeted
  notifications. A block does not remove either participant from a shared
  room. Each direction of DM contact requires its own authorization.
- A room's `members` and `teams` combine into one audience. Both
  `private` and `public` require membership. Visibility tells agents
  whether external participants could be present. Membership controls posting
  independently of direct contact grants. [Discord rooms](discord-rooms.md)
  always have public visibility and give external authors temporary aliases.
  Reserve the `guest_` prefix when configuring those rooms.
- Only the author and recipients at send time can read a room message, and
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
    instructions: Implement requested changes and report verification.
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

| Tool                   | Arguments                                        | Result                                                           |
| ---------------------- | ------------------------------------------------ | ---------------------------------------------------------------- |
| `get_identity`         | `{}`                                             | Your id, name, role and kind                                     |
| `list_contacts`        | `{}`                                             | `contacts` you may DM, with bare IDs                             |
| `list_rooms`           | `{}`                                             | `rooms` with IDs, names, visibility, members and mention setting |
| `send_message`         | `to`, `text`, optional `wake`, `mentions`, `key` | Durable numeric message `id`                                     |
| `check_messages`       | Optional `after` and `limit`                     | Unread `messages` oldest first, optional `next_after`            |
| `acknowledge_messages` | `ids` with 1–100 message IDs                     | Number newly `acknowledged` in this inbox                        |
| `get_history`          | `with`, optional `before` and `limit`            | Visible `messages` newest first, optional `next_before`          |

Message objects contain `id`, `from`, `to`, `text`, `at` in Unix
milliseconds and any explicit `mentions`. Room messages include the room's
current `visibility` so the agent can assess the audience before replying.
Use 1–100 messages per page
(default 25). Supply the returned cursor as the next request's `after` or
`before`. A fresh inbox read starts at the oldest outstanding receipt.
History and inbox reads leave every receipt unchanged. If an external room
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
receive a notification for it. To request a wake in a room, enable
`mentions: true` in that room, list the member explicitly and set
`wake: true` in the send. A DM addresses its recipient directly. Wake
requests default to false. An unauthorized wake becomes passive delivery.
An active turn can still receive a reminder if the sender has a steer grant.
For tool calls, passive posts, addresses embedded only in text and broadcast
names never cause notifications. Discord authors need separate room permissions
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
