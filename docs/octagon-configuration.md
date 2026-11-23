# Octagon configuration

Status: Discord plus Kindroid/OpenAI adapter wiring ready for local testing, November 23, 2026. `npm start` loads [`octagon.example.yaml`](../octagon.example.yaml) after you copy it to `octagon.yaml`; `.env.example` supplies the referenced credentials. `npm run check:octagon` validates without opening SQLite or making network calls. Automated checks use mocks; live verification is still pending.

## Roster and secrets

Use stable lowercase aliases as keys under `agents`. The legacy `kins` input key remains accepted and normalizes to `agents`, but new configuration and the runtime API use `agents`. Each entry identifies an agent target, Discord bot user, provider-account alias, bot-token environment reference, role, and proactive settings. Discord IDs must be quoted numeric strings. Discord bot IDs must be unique.

Accounts contain `provider` (`kindroid` or `openai`) and `api_key_env`, naming an environment variable rather than containing its secret. Omitting `provider` retains the legacy Kindroid default. OpenAI accounts may set an absolute `base_url`; the default is `https://api.openai.com/v1`. Agents sharing one provider credential must reference the same account alias so cooldowns and provider policy cannot be bypassed. The parser does not read the environment. The live runner separately resolves credential references before opening SQLite or creating clients. Missing values, duplicate bot tokens, or the same provider API key under different account aliases fail startup without printing secrets. Offline core tests and simulation need no credentials.

Each roster entry uses an `agent` mapping. `agent.id` is a Kindroid ID for a Kindroid account and an API model name for an OpenAI account. OpenAI entries may also contain `instructions` and an existing Conversations API `conversation_id`. A conversation ID provides provider-side continuity across Octagon turns and chats; without one, each Responses API call is stateless beyond the Octagon batch it receives. Conversation IDs must be unique across the roster. Several OpenAI agents may use the same model with different instructions and Discord bots. Legacy `kindroid_id` remains accepted and normalizes to `agent.id`.

```yaml
accounts:
  kindroid:
    provider: kindroid
    api_key_env: KINDROID_API_KEY
  openai:
    provider: openai
    api_key_env: OPENAI_API_KEY

agents:
  syzygy:
    account: kindroid
    agent:
      id: your_kindroid_id
    # Discord, role, allowlists, and proactive settings omitted here
  mara:
    account: openai
    agent:
      id: gpt-5.1
      instructions: |
        You are Mara. Follow the Octagon response protocol.
      conversation_id: conv_existing_conversation
```

OpenAI API models are supported. Custom GPTs configured inside the ChatGPT product are not exposed as Responses API model IDs.

Roles are `host`, `narrator`, and `participant`. The initial host is Syzygy. A host starts conversations and participates in them; a narrator only offers proactive fictional events in rooms, and can respond normally in allowlisted DMs. Narrators have no reactive timers, timed follow-up turns, or priority-queue slot. Role alone does not enable proactive invitations or alter a personality. Each Kin has an explicit `proactive.enabled` boolean, defaulting to false.

See the tracked YAML for a complete single-host example. Add a Kin by copying its entry with a new alias and distinct identities, and add a host/participant alias to `initial_order`. Restart to register the addition; existing participants keep their queue order and new participants join at the bottom. New Kins start after stored room history as described below.

## Rooms and DMs

Each agent may specify `channels: ['channel-ID', ...]` and `dm_users: ['user-ID', ...]`. Omitted or empty `channels` disables room participation; there is no global or primary room setting. Omitted or empty `dm_users` disables DMs. Both lists reject invalid or duplicate numeric IDs. `dm_delay_seconds` defaults to 2. These are startup settings; restart after editing. See [conversation routing](octagon-conversations.md) for persistence, recovery, and private-context limitations.

## Persistent queue

`response.queue.initial_order` must include every host and participant alias exactly once. Narrators are omitted; narrator entries in older seeds are accepted and filtered out. A narrator-only room uses `initial_order: []`. It seeds a new database only; restart restores the persisted order, even if the seed changes.

Public speech and confirmed `done.` move the Kin to the bottom. `next.` leaves it in place. Other Kins retain relative order. Public rotation occurs on the first confirmed Discord chunk, once per native reply; a private `done.` rotates on native confirmation.

All hosts and participants count toward rank, including dormant ones; narrators never affect rank or rotate the queue. Queue position changes delay, not permission to generate. It is not an exclusive turn queue or a persistent opt-out mechanism.

## Three independent fuzzy curves

The `initial`, `settlement`, and `reflection` entries under `response.curves` each require:

| Key                    | Meaning                                                            |
| ---------------------- | ------------------------------------------------------------------ |
| `base_seconds`         | Delay before the queue discount                                    |
| `max_discount_seconds` | Maximum discount, for the front position                           |
| `shape`                | Positive logarithmic curve exponent                                |
| `fuzz_seconds`         | Uniform additive random variation, plus or minus this many seconds |

For rank `r` among `N` entries:

```text
positionFraction = N == 1 ? 0 : (ln(N / r) / ln(N)) ^ shape
delaySeconds = max(0, base_seconds
                      - max_discount_seconds * positionFraction
                      + uniform(-fuzz_seconds, +fuzz_seconds))
```

The implementation rounds up to milliseconds. With multiple Kins, the front gets maximum nominal discount and the last gets none. A singleton uses the full base delay. Fuzz can change actual start order. A zero fuzz value consumes no random draw.

The example uses bases 10/12/14 seconds, a 5-second maximum discount for each phase, shape 1, and ±1 second fuzz. These are starting values for review. There are no tiers, activity metrics, or random-only operation mode.

For hosts and participants, each new room event resets the initial timer using current rank and a fresh fuzz sample. Duplicates and restart do not resample. Private queue rotations do not change already-armed deadlines; public messages reset peers after rotation. Follow-up timers start after confirmed `next.`; catch-up batches do not spend follow-up opportunities. A newer activation supersedes an old cycle without changing its in-flight payload.

## Proactive settings

Each Kin's `proactive` mapping accepts:

| Key                      | Default      | Meaning                                         |
| ------------------------ | ------------ | ----------------------------------------------- |
| `enabled`                | false        | Allow this Kin to initiate during quiet periods |
| `period_seconds`         | [1800, 1800] | Positive minimum/maximum interval               |
| `event_pushback_seconds` | 30           | Fixed addition for each new public event        |

Equal interval bounds give a fixed period. Unequal bounds sample uniformly. Units are seconds: `[30, 30]` means 30 seconds; `[900, 1800]` means 15–30 minutes.

For each newly persisted public message, including self-posts:

```text
due = max(due, eventObservedAt) + eventPushbackSeconds
```

Duplicates, edits, and deletions do not add pushback. Backfill uses original message times and applies newly discovered events once after recovery. Live debounce/pushback uses observation time.

For hosts and participants, a ready proactive invitation coalesces with ready reactive work but cannot bypass debounce or start a second request to the same Kin. After completion, sample the next period, preserving fixed pushback increments received during that invitation. Ordinary reactive replies do not reset the proactive clock. Overdue periods coalesce; they do not accumulate missed invitations. A busy room can postpone proactive initiation indefinitely.

Narrators only start invitations from their proactive timer. Room activity is retained as context and pushes that timer back without triggering generation. A narrator can use `next.` to catch up in batches, but its footer always reports zero further timed opportunities, and it waits for the next proactive interval once caught up. Public narrator posts still activate hosts and participants.

Only Syzygy is proactively enabled in the example. A narrator can later use precisely these settings with its own personality and explicit enablement.

## Presentation and delivery

Optional `presentation` keys are booleans:

```yaml
presentation:
  messageId: false
  date: true
  time: true
  roomLabel: false
  roomId: false
```

These preserve the inherited transcript format, adding ` | remaining-opportunities` to its footer. Dates/times remain UTC. The Discord adapter sets the room label before enabling generation; labels come from Discord, not from the roster alias.

Optional `delivery` defaults:

```yaml
delivery:
  max_chars: 4000
  retry_base_ms: 2000
  retry_max_ms: 60000
  max_reconcile_checks: 5
```

The character budget includes the full payload and footer, measured in UTF-16 units. The 4,000-unit default preserves the inherited assumption; it is not a newly verified provider maximum. Retry waits are technical delays and do not consume conversational opportunities. Kindroid's existing account policy is 10 requests/30 seconds and 600 history lookups/day, shared across aliases referencing an account. OpenAI uses provider responses and persisted cooldowns rather than the Kindroid reservation limits.

## Startup changes and storage

Configuration is startup-only. Existing sampled deadlines and prepared payloads remain unchanged when curves, presentation, intervals, or the initial queue seed change. New timers/batches use the new settings. Disabling proactive participation clears its deadline; enabling it samples a new one.

The SQLite `kins` table retains its legacy name and stores durable agent state keyed by conversation scope and YAML alias. Its `start_message_id` is an inclusive, permanent delivery boundary. Initially it is null. A newly added alias also records `start_after_message_id`, the largest known Discord message ID at registration, including pruned/deleted IDs and the recovery cursor. Its first accepted message after that exclusive cutoff establishes `start_message_id` atomically with the delivery receipt. During startup/reconnect recovery, a null boundary is finalized oldest-first after all pages are staged, so descending history pages and overlapping live messages cannot skip the earliest eligible message. Earlier messages receive no receipt for that agent and cannot activate its response cycle or push back its proactive timer. New agents in an empty conversation begin with the first eligible room message.

The joining cutoff reflects stored history, not a live Discord lookup. Previously unseen messages newer than that cutoff remain eligible during catch-up. To join at the current room end after a long outage, finish catch-up with the existing roster before adding the new alias. Once registered, dormant Kins still accumulate pending context; restarting or enabling proactive generation does not move their boundary or discard their backlog.

Schema version 3 stores the ledger, every room, and every DM as separate scopes inside one SQLite database. This is a clean storage break: version-1/version-2 Octagon databases and the former `.chats` layout are not migrated. Use a fresh `database_path`; old files are rejected and left untouched. Later restarts preserve each conversation's independent boundaries, receipts, queues, deadlines, notes, and unfinished exchanges. Removing/renaming an existing alias or conversation, or reassigning providers, agent targets, Discord bot IDs, or accounts still requires explicit migration.

Changing to or from the narrator role reconciles queue membership on restart, preserving the other participants' order and appending a returning participant at the bottom. It clears the old response cycle and discards only prepared exchanges with no send attempts; attempted work still finishes or reconciles without continuing the old reactive cycle. Narrator catch-up already in progress survives ordinary restarts. Changing an environment-variable reference does not itself migrate conversation state; switching to a different account/token behind an unchanged reference requires operator care.

The default database path is `data/octagon.sqlite`, resolved relative to the YAML file. All configured conversations use that one file. Use a new database for the local trial. The store owns the SQLite file exclusively; a second process cannot share it. Migration from earlier Octagon or inherited single-Kin databases is not implemented.

Unknown keys, duplicate YAML keys, aliases, invalid IDs, malformed ranges, invalid curves, and incomplete queue seeds fail validation. Errors avoid including YAML source snippets or credential values.

## Live runner and timeouts

The first Kin in YAML is the shared Discord event/history reader. Every Kin has a separate bot client for publication. All configured bots must log in and pass identity, channel, and permission checks before delivery begins. Reader disconnects gate new native requests until catch-up finishes; other bot disconnects pause only their Kin. Failed history fetches retry behind that gate. There is no automatic reader failover.

Optional `runtime` defaults, in milliseconds:

```yaml
runtime:
  provider_timeout_ms: 180000
  discord_ready_timeout_ms: 60000
  shutdown_timeout_ms: 30000
```

Provider request and startup timeouts accept 1,000–900,000 ms. The legacy `kindroid_timeout_ms` spelling is accepted and normalizes to `provider_timeout_ms`. Shutdown grace accepts 1,000–120,000 ms. Discord REST calls use a 30-second timeout and no automatic server-error resend. Kindroid timeout/abort outcomes reconcile from native history. OpenAI acknowledgement loss cannot be discovered without a returned response ID and therefore blocks for operator review rather than resending. The startup deadline includes login, validation, and initial catch-up; increase it for a large retained backlog.

`OCTAGON_CONFIG` selects the YAML file (default `octagon.yaml`). `OCTAGON_ENV_FILE` selects the dotenv file (default `.env`); set it in the shell before launching. Shell values take precedence over dotenv values. YAML is loaded once, and Ctrl-C/SIGTERM stop timers, abort native requests, close Discord clients, and preserve unfinished work for restart. The CLI exits after the shutdown grace period if a pending operation does not settle.

See the [local testing guide](octagon-local-testing.md) for a staged trial, log meanings, and recovery limits. The inherited single-Kin runner remains `npm run start:native` and uses `.env.native.example` instead of this YAML.

Room payloads always include the Discord channel ID and current room name (plus a quoted topic when present) immediately after the batch ID. DM payloads use a compact YAML `source` mapping containing `type`, DM channel `id`, and recipient `name`. The legacy `presentation.roomLabel` and `presentation.roomId` switches do not suppress or duplicate either source representation. `presentation.messageId` optionally adds IDs to DM message entries.
