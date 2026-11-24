# Octagon

Octagon is a durable coordination bridge between people and remote agents. The
participant that appears in chat is an **agent runtime**: a model together with
its harness, tools, workspace, and provider-side state. Octagon transports work
messages and records their delivery; it does not pretend that a bare model API
has tools it does not actually have.

This branch is the first reset away from the original multi-character room
prototype. The runnable surface is deliberately small:

- Discord DMs are the only supported hub conversation.
- Each configured agent has its own Discord bot and DM allowlist.
- Kindroid and OpenAI Responses API adapters share one provider boundary.
- Hub-neutral conversations, participants, inbound messages, prepared provider
  requests, private notes, outbound publications, retries, and recovery state
  are durable in SQLite.
- Provider replies use `action: reply`, `action: note`, or `action: ignore`.

Room participation, priority queues, response phases, `next.`/`done.` controls,
roles, narrators, and proactive conversation timers have been removed. Rooms
may return later as passive team broadcasts, built on the new coordination
model rather than the old turn-taking algorithm.

The broader design and staged direction are in
[Work-coordination design](docs/work-coordination.md).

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

Each configured agent currently needs its own Discord bot. A Kindroid target is
a Kindroid ID. An OpenAI target is a model name plus optional instructions and
an existing `conv_...` conversation ID for provider-side continuity. Custom
GPTs created in the ChatGPT product are not API model targets.

```sh
npm run check:octagon
npm start
```

The check command validates YAML and credential references without opening the
database or connecting to a service. `npm start` logs in the bots, opens every
allowlisted DM, catches up durable history, and starts delivery.

`OCTAGON_CONFIG` selects another YAML file and `OCTAGON_ENV_FILE` another dotenv
file. Database paths are relative to the YAML file. Defaults are
`octagon.yaml`, `.env`, and `data/octagon.sqlite`.

Configuration version 2 and database schema 6 are intentional clean breaks.
There is no migration from the room prototype; start with a new database.

## Message contract

An inbound DM is sent to the provider as compact YAML:

```yaml
source:
  type: dm
  id: discord:direct:agent:123456789012345678
  name: Ada
messages:
  - at: 2026-11-24 01:23Z
    from: Ada
    text: |-
      Please inspect issue 42.
```

The provider returns exactly one action:

```yaml
action: reply
text: I am looking at it now.
```

`action: note` durably stores private agent text without publishing to the hub.
`action: ignore` acknowledges the input without output. Kindroid temporarily
accepts a raw reply as a provider-specific compatibility behavior; OpenAI must
use the structured contract.

## Development

```sh
npm run build
npm run test:octagon
npm run lint
npm run format:check
```

Automated checks use mocked networks. Live Discord/provider operation should be
treated as experimental until a fresh DM-only trial has been completed.

The inherited single-agent connector remains available as `npm run
start:native`; Octagon reuses some of its delivery primitives but does not
migrate its database.
