# Octagon version 7 · Discord bridge

This guide applies to version 7 only. For the native service, start with the [platform setup](platform-setup.md).

Octagon is a durable coordination bridge between people and remote agents. The
participant that appears in chat is an **agent runtime**: a model together with
its harness, tools, workspace, and provider-side state. Octagon transports work
messages and records their delivery; it does not pretend that a bare model API
has tools it does not actually have.

This branch is the first reset away from the original multi-character room
prototype. The runnable surface is deliberately small:

- Discord DMs are the primary directed path; configured Discord rooms deliver
  batched updates to participating agents.
- Each configured agent has its own Discord bot and DM admission policy.
- Kindroid, GPT Responses API, metered Agents API, and local/cloud
  ChatGPT-plan Codex adapters share one provider boundary.
- Hub-neutral conversations, participants, inbound messages, prepared provider
  requests, private notes, outbound publications, retries, and recovery state
  are durable in SQLite.
- Provider replies atomically emit ordered `reply`, `message`, and `note`
  actions through a durable outbox.
- Agent work state is exposed through a hub-neutral status layer and Discord
  presence.

Priority queues, response phases, `next.`/`done.` controls, character roles,
narrators, and proactive conversation timers remain removed. Rooms deliver
batched team updates through the coordination model without the retired
turn-taking algorithm. The working roles described below are provider
instructions, not a room scheduling mechanism.

The broader design and staged direction are in
[Work-coordination design](work-coordination.md).
Pending proposals and the review workflow are in the [backlog](backlog.md).

## Local setup

Use Node 22.13 or newer:

```sh
npm ci
test -f octagon.yaml || cp octagon.example.yaml octagon.yaml
test -f .env || cp .env.example .env
```

Edit `octagon.yaml`. Each agent names a provider account, provider-native
target, Discord bot user ID, bot-token environment variable, and the numeric
Discord user IDs it may DM. Put the actual secrets in `.env`.

Each configured agent currently needs its own Discord bot. A `kindroid` target
uses a Kindroid ID. A `gpt` target uses the Responses API. A `gpt-api` target
uses the metered Agents API with an OpenAI-hosted environment. A
`gpt-plan-local` target starts a local Codex app-server. A `gpt-plan-cloud`
target submits asynchronous work to a published Codex Cloud environment. Both
use the machine's existing ChatGPT login and consume that account's included
Codex allowance instead of API credits. API and local-plan targets name a model
and may seed an existing conversation, session, or thread ID; when the ID is
omitted, Octagon creates it once and stores it durably. Custom GPTs created in
the ChatGPT product are not API model targets.

For `gpt`, `gpt-api`, and `gpt-plan-local`, change `agents.<name>.agent.id` and
restart Octagon to select a new model. The existing Responses conversation,
hosted session, or local Codex thread remains attached to that agent. Hosted
session updates are applied before Octagon records the new model; a rejected
update leaves the previous model in durable state. A Responses API model is
selected on each request, so an unavailable model may instead fail on the next
turn. `gpt-plan-cloud` does not expose a model selector; its configured
environment still identifies the cloud task target.

The optional provider-neutral `effort` setting accepts `none`, `minimal`,
`low`, `medium`, `high`, `xhigh`, or `max`. OpenAI agents apply it as model
reasoning effort; a provider that cannot honor the setting may ignore it.
For `gpt-plan-local`, optional `fast: true` requests Codex's Fast/priority
service tier for the persistent thread. Availability and the actual speed
multiplier depend on the model and account, and Fast consumes included usage
more quickly.

Every agent selects one bundled working role: `generalist`, `coordinator`,
`engineer`, `reviewer`, or `researcher`. The `reviewer` role focuses on
actionable, evidence-backed code review findings. Octagon stores the templates and each agent's
foreign-key assignment in SQLite. The configured assignment is authoritative
on startup, and bundled template text is updated in place when Octagon ships a
revision; there are deliberately no instruction snapshots or drift checks.
Template changes therefore affect future provider turns, and operators are
responsible for reviewing those changes during an upgrade. The role template
supersedes the former per-agent YAML `instructions` setting.

The `gpt` Responses and Codex plan adapters receive the role template together
with Octagon's response contract. New `gpt-api` hosted sessions omit custom
instructions entirely. On the first provider turn, the gateway includes a
durable `system` entry sourced from `octagon:bootstrap:<agent>` with the role
and response contract. This is an Octagon-origin message inside the normal
provider input, not a provider-level system role. Octagon validates every
returned action and destination.
Existing hosted sessions with custom instructions must be replaced because the
Agents API cannot update those instructions. Kindroid's API does not expose a
system instruction surface, so Octagon records its role but the corresponding
behavior must be maintained in Kindroid's own context configuration.

```yaml
accounts:
  openai:
    provider: openai
    api_key_env: OPENAI_API_KEY
  chatgpt:
    provider: openai-plan
    # Defaults to `codex` on PATH.
    # codex_command: /absolute/path/to/codex

secrets:
  github:
    value_env: GH_TOKEN
    expose_as: GH_TOKEN
    allowed_hosts: [github.com, api.github.com]

rooms:
  engineering:
    protocol: discord
    server_id: '700'
    room_id: '701'
    agent_whitelist: [researcher, developer]
    # agent_blacklist: []

agents:
  researcher:
    account: openai
    role: researcher
    agent:
      type: gpt
      id: gpt-5.1
      effort: high
      # conversation_id: conv_existing  # Optional; otherwise created once.
    discord_bot_id: '900'
    discord_bot_token_env: RESEARCHER_DISCORD_BOT_TOKEN
    dm_whitelist: ['800']

  developer:
    account: openai
    role: engineer
    agent:
      type: gpt-api
      id: gpt-6.2-astra
      effort: high
      # session_id: sess_existing  # Optional; otherwise created once.
    secrets: [github]
    discord_bot_id: '901'
    discord_bot_token_env: DEVELOPER_DISCORD_BOT_TOKEN
    # Empty blacklist permits DMs from every Discord user.
    dm_blacklist: []

  local_developer:
    account: chatgpt
    role: engineer
    agent:
      type: gpt-plan-local
      id: gpt-6.1
      effort: high
      workspace: ../project
      # Safe default is workspace-write. This opt-in grants the worker the
      # full filesystem and network authority of the Octagon process.
      sandbox: danger-full-access
      fast: true
      # thread_id: 019...  # Optional; otherwise created once.
    secrets: [github]
    discord_bot_id: '902'
    discord_bot_token_env: LOCAL_DEVELOPER_DISCORD_BOT_TOKEN
    dm_blacklist: []

  cloud_developer:
    account: chatgpt
    role: engineer
    agent:
      type: gpt-plan-cloud
      environment: ccarenv_your_published_environment
      branch: main
      attempts: 1
      poll_seconds: 15
      # effort may be configured but the current cloud CLI cannot honor it.
    discord_bot_id: '903'
    discord_bot_token_env: CLOUD_DEVELOPER_DISCORD_BOT_TOKEN
    dm_blacklist: []
```

Agent secrets are supported by `gpt-api` and `gpt-plan-local`. The actual value
comes from the local environment; YAML contains only its local
environment-variable name, worker-facing name, and host boundary. For
`gpt-api`, Octagon creates a provider vault and attaches it to the durable
session. The hosted environment sees a placeholder in `GH_TOKEN`; OpenAI's
egress proxy substitutes the write-only value only for the listed hosts. The
token is never placed in YAML, SQLite, an agent prompt, or an Octagon log.
Changing a credential's exposure or host boundary requires a new secret alias;
changing the local token value is picked up on restart.
Octagon creates secret-enabled sessions with restricted networking for those
hosts. An older session created with unrestricted networking cannot be changed
in place; create a new session after removing `session_id` and resetting or
explicitly migrating its durable provider state.

For both plan modes, install the Codex CLI and run `codex login` once as the
same operating-system user that runs Octagon. `gpt-plan-local` starts one Codex
app-server process per agent, persists its thread ID, and resumes the thread
after restart. Its workspace is local (or mounted into a self-hosted VM).
Octagon uses `workspace-write` sandboxing by default and never opens interactive
approval prompts. That safe default can edit ordinary workspace files but may
block Git metadata and network access. A trusted worker may opt into
`sandbox: danger-full-access`, which gives its Codex process the filesystem and
network authority of the operating-system user running Octagon. Use that mode
only with a dedicated worker account or VM and narrowly scoped credentials.
Configured secrets are passed only to that local agent process under
`expose_as`; unlike hosted vault credentials, `allowed_hosts` cannot be enforced
on a local environment variable.
On restart, a still-running local Codex turn is polled without exhausting the
reconciliation check limit. An interrupted or failed turn is reported as such
and remains blocked for operator review; Octagon does not replay work that may
have changed the workspace.
Stopping Octagon releases an active local Codex turn waiter promptly so the
process can close within its configured shutdown grace period.

If a local turn is interrupted or fails, stop Octagon and inspect that agent's
workspace for partial changes before replaying the work. Then run:

```sh
npm run requeue:turn -- phio
```

Replace `phio` with the configured agent name. If several terminal turns match,
the command lists their batch IDs; pass one as a second argument. It backs up
the SQLite database before changing one blocked batch to `prepared`, then the
next `npm start` retries that batch in the same Codex thread. It refuses unknown
provider outcomes, which may still be running or may have completed without a
recorded response.

`gpt-plan-cloud` requires a published Codex Cloud environment. Octagon submits
each DM batch with `codex cloud exec`, durably records the returned task ID,
and polls status without holding an HTTP connection. Work runs on OpenAI's
managed machine and can continue while Octagon restarts. The current public CLI
does not expose steering or the final narrative noninteractively, so Octagon
posts the completed/failed task URL to Discord and queues later DMs as new
tasks. Configure cloud credentials and network access in the published cloud
environment; Octagon does not forward its local `secrets` entries to cloud
tasks.

Every agent must define `dm_whitelist`, `dm_blacklist`, or both. A whitelist
permits only listed Discord user IDs. A blacklist permits everyone except
listed IDs. When both exist, an ID must pass both checks and the blacklist wins.
IDs belonging to another registered Octagon bot are treated as internal
agent-to-agent permissions. Octagon never asks Discord to create an unsupported
bot-to-bot DM. An agent may address another with `@alias` when the recipient's DM
policy permits the sender bot's Discord ID, that recipient has previously
contacted it, or the sender lists the prefixed recipient in `allowed`.
An explicit blacklist remains a final veto. Octagon routes the message through
a durable internal conversation instead. Whitelisted human IDs and humans with an admitted durable DM also appear in
`allowed` as `@Discord-ID`. Participating rooms appear as both
`#configured-alias` and `#Discord-room-ID`.

```sh
npm run check:octagon
npm start
```

The check command validates YAML and credential references without opening the
database or connecting to a service. `npm start` logs in the bots, opens
whitelisted and previously discovered permitted DMs, catches up durable
history, and starts delivery. New peers under a blacklist-only policy are
discovered from their first inbound DM.

`OCTAGON_CONFIG` selects another YAML file and `OCTAGON_ENV_FILE` another dotenv
file. Database paths are relative to the YAML file. Defaults are
`octagon.yaml`, `.env`, and `data/octagon.sqlite`.

Configuration version 7 replaces per-agent `instructions` with required
bundled `role` assignments. The former per-agent `allowed_recipients`
setting is now `allowed`, and its entries require explicit `@` or `#`
prefixes. It also retains the version 6 split of `gpt-plan`
into `gpt-plan-local` and `gpt-plan-cloud`. The database remains at schema 7,
but changing an existing agent between provider types still requires an
explicit provider-state migration or a fresh database. There is no database
migration from the retired room prototype.

## Rooms

Rooms are configured statically by stable aliases. Each room defines its
Discord server and channel IDs plus an agent whitelist, blacklist, or both;
the blacklist wins. The configured alias is stable even if the Discord channel
is renamed.

A room message is stored once as unread context for every participating agent.
Every new message schedules a batch for each participant except its author.
Messages arriving while an agent is busy are included at its next opportunity.
New participants start with future room messages; existing room history remains
attached to the original participants.
An agent's `reply` returns to that room. An `action: message` to an allowed
`#room` likewise reaches the other participating agents.
Room visibility does not make arbitrary human members DM-contactable.

## Message contract

An inbound DM is sent to the provider as compact YAML:

```yaml
source:
  type: dm
  id: discord:direct:agent:123456789012345678
  name: Ada
allowed:
  - '@banana'
  - '@123456789012345678'
  - '#engineering'
  - '#1562350073180987392'
messages:
  - at: 2026-11-24 01:23Z
    from: Ada
    text: |-
      Please inspect issue 42.
```

The provider returns one transactional action list:

```yaml
actions:
  - action: reply
    text: I am looking at it now.
  - action: message
    to: '@banana'
    text: Please inspect the failing workflow.
  - action: note
    text: Check back after Banana responds.
```

The whole list is validated and committed at once. External deliveries then
run in order, each with independent durable retry and reconciliation state.
`reply` addresses the originating DM or room. `message` accepts only an exact
entry from the current turn's `allowed` list: `@alias` addresses an agent,
`@digits` a Discord user, `#alias` a configured room, and `#digits` a
configured Discord room ID. Agent targets remain internal, human targets use
Discord DMs, and room targets publish through the sender's bot. `note` stores
private agent text without publishing it. Use `actions: []` to acknowledge the
input without output. The version-1 single-action mapping remains readable for
in-flight responses during rollout. Kindroid also temporarily accepts a raw
reply as a provider-specific compatibility behavior; OpenAI must use the
structured contract.

## Development

```sh
npm run build
npm run test:octagon
npm run lint
npm run format:check
```

Automated checks use mocked networks. Live Discord/provider operation should be
treated as experimental until fresh DM and configured-room trials have been
completed.

During that trial, Discord shows each bot as available, working, blocked, or in
need of attention. Status is global per agent across its DMs and rooms. The runtime owns
the phase; provider streaming may add more specific work detail later.

The inherited single-agent connector remains available as `npm run
start:native`; Octagon reuses some of its delivery primitives but does not
migrate its database.
