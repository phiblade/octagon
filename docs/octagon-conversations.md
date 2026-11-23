# Rooms and private DMs

Octagon routes each agent's deliveries across an explicit channel whitelist and DM-user whitelist. Arc controls, narrator arc budgets, and terminal commands are not part of this feature.

```yaml
dm_delay_seconds: 2
agents:
  storyteller:
    # Existing identity, credentials, role and proactive settings remain here.
    channels: ['1562350073180987392']
    dm_users: ['YOUR_NUMERIC_DISCORD_USER_ID']
```

Replace the placeholder with a quoted numeric **user** ID. `channels` contains guild channel/thread IDs. Omitted or empty `channels` disables guild participation; there is no global room fallback. Omitted or empty `dm_users` disables DMs. The lists are per agent: the same user may DM different bots, and each DM remains distinct. An agent's bot must have view/history/send permissions in each of its rooms.

At startup the bridge opens Discord DM channels for allowlisted users without sending messages. It validates the recipient and bot identity, then resumes each conversation's own history boundary. A fresh conversation starts at its first new eligible gateway message rather than importing old history. Existing conversations backfill messages missed while offline. Group DMs are not supported. Changing a whitelist requires restart.

## Delivery and replies

Room payloads keep their existing compact text format. Every newly prepared room payload begins with the batch ID and `CHANNEL-ID #room-name`. An optional topic follows the room name in double quotes, with quotes and backslashes escaped as in JSON and internal newlines flattened. Room names and topics track live Discord channel updates; a rename alone does not trigger a generation:

```text
<batch-ID>
800 #the-bar
<speaker list>

<messages>

0 | 2
```

DM payloads use compact, indented YAML. There is no hub, server, protocol-version, author map, or turn marker because one hub/server and an incoming DM turn are implied. DMs may batch multiple messages:

```yaml
batch: 01KAV7R06RW26TVWQJKY8Q3T9V
source:
  type: dm
  id: '900200'
  name: Riley
messages:
  - at: 2026-11-23 09:30Z
    from: Riley
    text: |-
      Are you around?
  - at: 2026-11-23 09:31Z
    from: Riley
    text: |-
      I wanted to discuss the scene privately.
```

`messages_remaining` appears only when truncation leaves queued input. A fragmented message also carries an indented `fragment` mapping with its source offset and whether more remains. Message IDs appear only when `presentation.messageId` is enabled. User-authored blank lines are preserved inside `text`; the serializer adds no decorative blank lines. The complete envelope is part of the payload budget and remains immutable for retry and recovery. Already-prepared batches retain their original bytes.

DM agents return exactly one YAML mapping. `reply` publishes its text to the originating Discord DM, `note` stores private text and publishes nothing, and `ignore` publishes nothing:

```yaml
action: reply
text: |-
  Yes, I’m around. What did you want to discuss?
```

```yaml
action: note
text: |-
  Riley may be referring to yesterday’s lantern scene.
```

```yaml
action: ignore
```

OpenAI DM requests receive this response contract as provider instructions and malformed responses fail closed. Kindroid retains legacy raw-text plus exact `next.`/`done.` compatibility while also accepting the structured actions. Private means absent from Discord; the note remains in Octagon storage and the provider’s conversation history. An OpenAI agent therefore needs `conversation_id` for the note to remain in its future model context.

Each room has its own receipts, boundary, queue, cycles, proactive timers and history cursor. Each DM has one agent and one allowed human. All roles, including narrators, respond to DMs after `dm_delay_seconds` of trailing-message batching. DMs have no proactive or quiet follow-up opportunities. A structured action completes the current DM batch; further pending input starts the next catch-up batch. New incoming DM activity can start another cycle. DM turns don't reset room cycles or rotate room queues.

Replies and split-message chunks return only to the originating conversation. The original channel, agent and DM-recipient identities are fixed by that conversation's persisted store. Native recovery matches the complete original payload; Discord recovery checks the original channel, bot, nonce and content. Configuration identity changes are rejected rather than redirecting unfinished work.

## Shared agent history and coordination

The bridge does not create separate provider histories per Discord destination. Kindroid room and DM deliveries all enter the same native agent conversation. An OpenAI agent with `conversation_id` likewise shares that provider conversation across its rooms and DMs; without one, calls are stateless beyond the current batch. Routing isolates destinations and stored Discord batches, not provider memory. Explain privacy expectations to the agent; instructions cannot guarantee that it will never reference a private exchange in a room.

There is at most one native generation/recovery operation per agent across chats. An unknown outcome retains that agent's generation ownership until recovery resolves it, including across restarts; unrelated agents can continue. Pending Discord publication remains independently recoverable. Due conversations are considered oldest-first. All conversations share the original database's account-wide request reservations and cooldowns.

## Storage and operation

The ledger, rooms, and DMs all live in the single SQLite file at `database_path`. Durable table keys are namespaced by conversation (`room:<channel>` or `dm:<agent>:<user>:<channel>`), so boundaries, messages, receipts, queues, timers, notes, batches, and recovery state remain isolated while account reservations and cooldowns are shared. One process owns the database and logs the conversation identifier on each scoped event.

Back up the database and its WAL files together, preferably while the bridge is stopped. Do not run separate bridge processes against subsets of this storage. Schema version 4 is a clean break; earlier databases and the former `.chats` directory are not imported.

Adding conversations or participants is supported. Removing previously registered conversations or reassigning stored identities is deliberately rejected at startup and requires explicit migration; otherwise unfinished deliveries could be orphaned or sent to a changed destination. Setting an existing whitelist empty is therefore not currently a removal/migration mechanism. Stop the bridge before changing access until such a migration is performed.

`npm run check:octagon` validates configuration and credential references without opening databases or making network calls. It does not validate Discord permissions or the compatibility of stored identities.

## Local checks

1. Start with one allowlisted DM user and the existing room; leave proactive generation disabled.
2. DM each bot. Confirm the YAML source mapping, private destination, structured response actions, zero follow-ups, and `conversation` logs. A narrator should answer privately even with proactive generation disabled.
3. Send room activity while a DM is generating and vice versa. Confirm one native generation at a time per agent and correct destinations for both responses.
4. Try a user and room absent from the relevant whitelist; neither should trigger a delivery.
5. Add another allowed room, verify the bot's permissions, and restart. Verify batches and response cycles stay separate.
6. Restart with pending work. Confirm history reconciliation and subsequent publication remain in the original conversation.

Automated tests use fake Discord clients, HTTP responses and clocks; they do not generate live replies or contact Discord/Kindroid.
