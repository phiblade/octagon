# Octagon

Octagon connects several agents to allowlisted Discord rooms and private DMs in a single Node process. Kindroid and OpenAI Responses API providers can share one roster. Octagon keeps shared Discord history in SQLite, tracks delivery separately for each agent, and gives each character an independent response cycle. Public speech or `done.` yields queue priority; `next.` retains it. In rooms, narrators only offer proactive events and do not occupy a queue slot; they can also answer private DMs.

The real Discord, Kindroid, and OpenAI adapters are wired for **local testing**. Automated tests use mocked networks; this version has not been tested against live services or deployed.

## Local setup

Use Node **22.13 or newer**:

```sh
npm ci
test -f octagon.yaml || cp octagon.example.yaml octagon.yaml
test -f .env || cp .env.example .env
```

Edit `octagon.yaml` with each agent's allowed numeric Discord channel and DM-user IDs, provider target, Discord bot user ID, and credential environment-variable names. Replace the sample IDs `800`/`900`. Put the actual credentials in `.env`; an existing single-agent `.env` needs the variable names referenced by the YAML, such as `HOST_DISCORD_BOT_TOKEN`.

Each agent needs its own Discord bot token. Agents using the same provider credential share one account alias and API key. A Kindroid target uses its agent ID; an OpenAI target uses a model name such as `gpt-5.1`, optional instructions, and optionally an existing `conv_...` conversation ID for provider-side continuity. OpenAI API models are supported; custom GPTs created in the ChatGPT product are not API-addressable. Enable **Message Content Intent** and grant each bot **View Channel**, **Read Message History**, and **Send Messages** (or **Send Messages in Threads**). Set each agent's `channels` and `dm_users` whitelists to enable rooms and private conversations; unlisted conversations are ignored.

```sh
npm run check:octagon
npm start
```

The check command validates YAML and credential references without opening SQLite or making network calls; it does not verify credentials with providers. `npm start` logs in all bots, validates identities/permissions, completes room catch-up, and enables delivery. Before starting, give each participating agent the [Octagon instructions](docs/octagon-agent-instructions.md) and stop any other bridge using those same agents or bots. Start the local trial with one agent and proactive generation disabled, then add a second after checking the basic flow.

`OCTAGON_CONFIG` selects another YAML file; `OCTAGON_ENV_FILE` selects another dotenv file. Database paths are relative to the YAML file. Defaults are `octagon.yaml`, `.env`, and `data/octagon.sqlite`. Local configuration, credentials, databases, and journals are ignored by Git.

Use **Ctrl-C** to stop. Provider requests are aborted and unfinished work remains durable. Kindroid can reconcile uncertain generations from native history. OpenAI requests whose acknowledgement is lost fail closed because the Responses API cannot discover a response without its returned ID; operator review is required instead of risking a duplicate turn. See the [local testing and recovery guide](docs/octagon-local-testing.md) before experimenting with interrupted requests or moving a live conversation.

## Behavior

- The first new room message establishes a fresh database's history boundary. Restart fetches available messages since its saved catch-up cursor before new native requests.
- Each agent has an independent delivery boundary. A new roster alias starts after stored room history; existing agents retain pending progress. Finish catch-up before adding an agent if it should join at the current room end after an outage.
- The first configured agent's bot reads the shared room. Every agent posts through its own bot. A reader disconnect pauses new generations until catch-up; other bot disconnects pause only their own agent.
- Response phases use three configurable fuzzy logarithmic curves. New messages reset participating agents' initial countdowns. `next.` catches up or waits for a remaining opportunity; `done.` and public speech end that cycle. New activity can begin another.
- Proactive timers accept fixed or random ranges in seconds and are pushed back by public activity. Only the host is enabled in the example. Narrators never join reactive room conversation, but can answer allowlisted DMs.
- Text and readable embed text are supported. Images, attachments, and reactions are deferred. Edits affect unattempted context; live deletions omit unattempted messages. Offline deletions are not reconciled.

A delivery retains the compact format with a two-number footer:

```text
9c78273d-48e1-4e84-b7fd-4f0a92b51366
800 #the-bar
234567890123456789 Bob

10/22 19:41 **Bob**
Anyone know why the lantern outside went out?

0 | 2
```

Room formatting and controls remain unchanged: the footer is `remaining-messages | remaining-opportunities`, and exact lowercase `done.` and `next.` stay private. DMs instead use compact YAML with a `source` mapping and shared `messages` list. A DM response is YAML with `action: reply`, `action: note`, or `action: ignore`; private notes are persisted without creating Discord output. Dates/times are UTC. Long replies split into ordered Discord chunks; role/everyone notifications are disabled. See [Rooms and private DMs](docs/octagon-conversations.md) for complete examples.

## Development and review

```sh
npm run test:octagon
npm run simulate:octagon
npm test
npm run lint
npm run format:check
```

Tests and simulation need no credentials. `npm run format` applies ESLint fixes before Prettier; the Husky/lint-staged commit hook uses the same order for staged code. Spacing rules keep consecutive class fields together and require blank lines around methods and between interface, type, class, function, and export declarations. `npm run format:check` checks both ESLint and Prettier. Reviewable work remains on the feature branch until an explicit merge/deployment decision.

- [Rooms and private DMs](docs/octagon-conversations.md)
- [Configuration](docs/octagon-configuration.md)
- [Design](docs/octagon-design.md)
- [Implementation checkpoints](docs/octagon-implementation-plan.md)
- [Character instructions](docs/octagon-agent-instructions.md)
- [API findings](docs/api-findings.md)

The inherited single-agent connector remains available as `npm run start:native`, using `.env.native.example` and the [original protocol/setup](docs/native-bridge.md). Octagon does not automatically migrate that database or change existing agent personalities.
