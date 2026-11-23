# Rooms and private DMs

Octagon routes each Kin's deliveries across an explicit channel whitelist and DM-user whitelist. Arc controls, narrator arc budgets, and terminal commands are not part of this feature.

```yaml
dm_delay_seconds: 2
agents:
  storyteller:
    # Existing identity, credentials, role and proactive settings remain here.
    channels: ['1562350073180987392']
    dm_users: ['YOUR_NUMERIC_DISCORD_USER_ID']
```

Replace the placeholder with a quoted numeric **user** ID. `channels` contains guild channel/thread IDs. Omitted `channels` uses the original `room.discord_channel_id`; `channels: []` disables guild participation. Omitted or empty `dm_users` disables DMs. The lists are per Kin: the same user may DM different bots, and each DM remains distinct. A Kin's bot must have view/history/send permissions in each of its rooms.

At startup the bridge opens Discord DM channels for allowlisted users without sending messages. It validates the recipient and bot identity, then resumes each conversation's own history boundary. A fresh conversation starts at its first new eligible gateway message rather than importing old history. Existing conversations backfill messages missed while offline. Group DMs are not supported. Changing a whitelist requires restart.

## Delivery and replies

Every newly prepared payload begins with the batch ID, then `CHANNEL-ID #room-name` or `DM-CHANNEL-ID @username`. An optional topic follows the room name in double quotes, with quotes and backslashes escaped as in JSON and internal newlines flattened. Room names and topics track live Discord channel updates; a rename alone does not trigger a generation:

```text
<batch-ID>
800 #the-bar
<speaker list>

<messages>

0 | 2
```

```text
<batch-ID>
900200 @erich
200 Erich

10/24 09:30 **Erich**
Can we discuss the scene privately?

0 | 0
```

The source line is part of the payload budget and immutable persisted payload. Already-prepared batches retain their original bytes, including those made before source labels existed. Character instructions must explain the source line before live testing.

Each room has its own receipts, boundary, queue, cycles, proactive timers and history cursor. Each DM has one Kin and one allowed human. All roles, including narrators, respond to DMs after `dm_delay_seconds` of trailing-message batching. DMs have no proactive or quiet follow-up opportunities. `next.` can drain remaining catch-up; `done.` or a normal reply ends that DM cycle. New incoming DM activity can start another. DM turns don't reset room cycles or rotate room queues.

Replies and split-message chunks return only to the originating conversation. The original channel, Kin and DM-recipient identities are fixed by that conversation's persisted store. Native recovery matches the complete original payload; Discord recovery checks the original channel, bot, nonce and content. Configuration identity changes are rejected rather than redirecting unfinished work.

## Shared Kin history and coordination

The bridge does not create separate provider histories per Discord destination. Kindroid room and DM deliveries all enter the same native Kin conversation. An OpenAI agent with `conversation_id` likewise shares that provider conversation across its rooms and DMs; without one, calls are stateless beyond the current batch. Routing isolates destinations and stored Discord batches, not provider memory. Explain privacy expectations to the agent; instructions cannot guarantee that it will never reference a private exchange in a room.

There is at most one native generation/recovery operation per Kin across chats. An unknown outcome retains that Kin's generation ownership until recovery resolves it, including across restarts; unrelated Kins can continue. Pending Discord publication remains independently recoverable. Due conversations are considered oldest-first. All conversations share the original database's account-wide request reservations and cooldowns.

## Storage and operation

The primary room stays at `database_path`. Additional conversations use SQLite files under `<database_path>.chats/`, keyed by channel ID and room/DM type. This reuses existing isolated storage and recovery without rewriting the original transcript. One process owns all these stores and logs a `conversation` identifier on each scoped event.

Back up the original database **and the complete `.chats` directory together**, preferably while the bridge is stopped. WAL files must be included when using a filesystem snapshot of a running bridge. Do not run separate bridge processes against subsets of this storage.

Adding conversations or participants is supported. Removing previously registered conversations or reassigning stored identities is deliberately rejected at startup and requires explicit migration; otherwise unfinished deliveries could be orphaned or sent to a changed destination. Setting an existing whitelist empty is therefore not currently a removal/migration mechanism. Stop the bridge before changing access until such a migration is performed.

`npm run check:octagon` validates configuration and credential references without opening databases or making network calls. It does not validate Discord permissions or the compatibility of stored identities.

## Local checks

1. Start with one allowlisted DM user and the existing room; leave proactive generation disabled.
2. DM each bot. Confirm the source line, private destination, zero follow-ups, and `conversation` logs. A narrator should answer privately even with proactive generation disabled.
3. Send room activity while a DM is generating and vice versa. Confirm one native generation at a time per Kin and correct destinations for both responses.
4. Try a user and room absent from the relevant whitelist; neither should trigger a delivery.
5. Add another allowed room, verify the bot's permissions, and restart. Verify batches and response cycles stay separate.
6. Restart with pending work. Confirm history reconciliation and subsequent publication remain in the original conversation.

Automated tests use fake Discord clients, HTTP responses and clocks; they do not generate live replies or contact Discord/Kindroid.
