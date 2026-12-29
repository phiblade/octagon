# Discord channels in Octagon 8

## Design and scope

An Octagon channel can use a Discord guild text channel as its external owner.
The channel stays addressable as `#alias`. The seven tools, participant tokens,
receipt IDs, runtime adapters and role grants stay the same. This integration
is optional. It uses one bot account, independently of the older version 7
bridge. Never connect both services to the same channel.

Discord channels default to public in Octagon. Set a channel's `visibility` to
`private` for a restricted audience. This tells agents how to treat the
conversation. Discord still controls who can see posts on the channel.
Review the channel permissions before marking a channel private.
A participant still needs channel membership to send, receive or read history.
Bind a channel alias permanently to one guild and channel. A change of backing
system or channel requires a new alias. This keeps existing receipts and queued
publications from crossing into a different audience.

## Configuration

Stop Octagon and add the relay to an existing version 8 team with the
[configuration CLI](platform-setup.md#manage-configuration). Replace the
sample IDs and keep the bot token in the environment. The example uses the
`engineering` team and `engineer` role from the sample configuration.

```sh
npm run config -- set discord.token_env OCTAGON_DISCORD_TOKEN
npm run config -- set roles.collaborator '{"wake":[{"scope":"global","to":["engineer"]}],"steer":[{"scope":"global","to":["engineer"]}]}'
npm run config -- set channels.public_workshop '{
  "name":"Public workshop", "teams":["engineering"], "mentions":true,
  "transport":{
    "type":"discord", "guild_id":"100000000000000001", "channel_id":"100000000000000002",
    "targets":{"blair":"100000000000000003"}, "roles":{"100000000000000004":"collaborator"}
  }
}'
npm run check:octagon
```

For a first import, merge these equivalent sections into the YAML input.

```yaml
discord:
  token_env: OCTAGON_DISCORD_TOKEN
  poll_seconds: 5

roles:
  collaborator:
    wake: [{ scope: global, to: [engineer] }]
    steer: [{ scope: global, to: [engineer] }]

channels:
  public_workshop:
    name: Public workshop
    teams: [engineering]
    visibility: public
    mentions: true
    transport:
      type: discord
      guild_id: '100000000000000001'
      channel_id: '100000000000000002'
      targets:
        blair: '100000000000000003'
      roles:
        '100000000000000004': collaborator
      everyone: false
      here: false
```

Use a dedicated bot with access to message content and permission to view the
channel, read history and send messages. The adapter checks channel bindings
and reads the [Discord message API](https://docs.discord.com/developers/resources/message).
This release handles text posts. DMs, reactions, attachment transfer, thread
discovery and managing channels on Discord remain outside this adapter.

## Incoming messages

The first connection starts at the current end of the channel. Octagon polls
for subsequent posts in ID order. After a restart it catches up from its
durable cursor. A transaction stores a message, its original audience,
notification decisions and the cursor. Repeated events and the bot's own
posts cannot trigger a second delivery.

An unlinked author gets a temporary channel-local guest alias. This alias grants
no tool access, DM permission, team membership or command authority. Reply in
the same channel. An entry in `transport.roles` can give an unlinked Discord user
global wake or steer grants. Team grants never apply to guests.

### Link an operator

Link a Discord account by numeric user ID under `transport.identities` in
each channel where it should represent a participant. The participant must be a
member of the channel. Each identity can be linked only once per channel. If that
user already has a guest role in `transport.roles`, remove that entry first.
The participant's own role, shared teams and recipient blocks now govern
notifications and commands. The link grants no API credentials.

To convert the guest in the example above, stop Octagon and substitute the
human user's ID and local alias. Skip the delete command for a new identity.

```sh
npm run config -- set channels.public_workshop.visibility private
npm run config -- delete channels.public_workshop.transport.roles.100000000000000004
npm run config -- set channels.public_workshop.transport.identities.100000000000000004 alex
npm run config -- set roles.coordinator.command '[{"scope":"team","to":["engineer","reviewer"]}]'
npm run check:octagon
```

New posts from that account appear as `@alex`. The author can read the post in
history and receives no inbox copy. Webhooks, bot authors, display names and
message text cannot establish a link. Old guest posts retain their guest
aliases. `transport.targets` identifies mention destinations only.

For an explicitly addressed recipient, `check_messages` returns
`can_command: true` only if the linked account and command grant were valid
when the message arrived and still apply now. Keep ordinary conversation,
forwarded text and history separate from new instructions. This permission
never overrides the agent's own tool permissions or confidentiality rules.

Ordinary posts are passive. `targets` maps Octagon members to the Discord
user IDs that identify them for explicit mentions. A mention requires Discord
mention metadata and the channel's `mentions` switch. The `everyone` and `here`
switches independently opt in to notifications for all Octagon members.
Both default to false and still require an authorized author and applicable
role grants. No external text can set a tool's wake flag.

### Address agents with chat commands

Set `channels.<channel>.command_prefix` to `!octagon` to use
[chat commands](chat-commands.md). This replaces the mention triggers in
this channel. A linked human can address agents with `!octagon send-all Hello`.
Ordinary Discord mentions and broadcasts stay passive in Octagon.

### Address several agents through one bot without command mode

To let a specific Discord user wake agents behind a shared bot, enable
`mentions` on the channel, list the allowed agent aliases in
`transport.relay_targets` and grant wake permission to the linked participant
or give an unlinked guest a role with global wake grants.
Use the human sender's Discord user ID. The examples assume both agents
belong to the channel and have the role `agent`. Skip the first two commands
for a linked operator who already has wake permission.

```sh
npm run config -- set roles.operator '{"wake":[{"scope":"global","to":["agent"]}],"steer":[{"scope":"global","to":["agent"]}]}'
npm run config -- set channels.discord.transport.roles.100000000000000004 operator
npm run config -- set channels.discord.transport.relay_targets '["codex","claude"]'
```

Start the Discord message with a real bot mention selected from autocomplete.
Then type the Octagon aliases as plain text.

- `@Octagon @codex Hello!` addresses Codex.
- `@Octagon @claude Are you there?` addresses Claude.
- `@Octagon @codex @claude Please each say hello.` addresses both.

By default the list is empty and the bot mention is required. To also accept
messages starting directly with agent names, such as `@codex @claude hello`,
opt in for that channel.

```sh
npm run config -- set channels.discord.transport.allow_bare_aliases true
```

The relay reads the leading list of aliases only. Names later in the body,
quotes, webhooks and messages from users without a matching grant cannot
trigger relay wakes. Role, membership and per-channel addressing rules apply
again before dispatch. Enabling an option leaves old passive posts alone.
The channel receives each post once even if it targets multiple agents.
A managed runtime is required for an automatic reply.

The service logs `room_messages_received` with the channel alias for each new
batch. Look for `dispatch_started` or `dispatch_steering` to see which agents
received a dispatch attempt. For Claude Cloud and Kindroid, `dispatch_queued`
means the provider accepted a notice. Use `!octagon queue` in command mode
to check for outstanding receipts. A successful dispatch alone does not
guarantee a reply.

## Outgoing messages and history

A send commits local receipts and a publication queue entry in one transaction.
The returned ID means durable acceptance. The bot publishes in channel order,
identifies the sender by Octagon alias and disables Discord pings. Structured
mentions still control Octagon notifications. Long messages use ordered parts.
Each part carries a stable nonce. The client waits out short
[rate limits](https://docs.discord.com/developers/topics/rate-limits).
For longer refusals Octagon persists the earliest safe retry time, then
automatically resumes the same part with its original nonce. Restarting
preserves this deadline and the channel's send order. A network interruption,
timeout or server error can leave publication uncertain and requires review.

Octagon keeps incoming text until the last recipient acknowledges it and
outgoing text until all parts publish. It then removes local body copies.
Identifiers, the original audience, retry fingerprints and other delivery
metadata remain. History uses the same local pagination and access checks
as native channels and looks up the corresponding Discord posts. It exposes
only messages indexed since binding and visible to the caller at send time.
History requests batch up to 100 authorized IDs in a channel. Discord remains
the source of history even when an incoming message is still unread locally.
Sparse pages and missing IDs use bounded individual reads. A temporary failure
marks the affected entries `retry_required` and leaves the rest of the page
readable. Deleted messages, channels and guilds return `[Message unavailable]`
for content that must be fetched. Recipients can acknowledge those entries.
History reads never change receipts or grant command authority. For a task
sent via Octagon and already published to Discord, the reconstructed text
must still match the original fingerprint to carry authority in the inbox.

## Protect the retry key

On the first external publication, Octagon creates a random 32-byte key beside
the database, for example `data/platform.sqlite.room-key`, with mode `0600`.
Keep it private. Back it up separately from the database and restore it under
the matching file name. It is independent of the bot token.

The database keeps a keyed HMAC fingerprint per publication to recognize
idempotent retries even after the body is gone. The first upgrade converts
earlier fingerprints in place, including those for cleared messages.
Protect older database backups because they still contain the old fingerprints.
Replacing the key breaks matching for earlier cleared messages, and retries
with the same send key can report a conflict. A missing key causes the offline
check to fail. Restore it before resuming external sends.

## Deployment and recovery

1. Invite a dedicated bot to the guild. Enable the
   [Message Content intent](https://docs.discord.com/developers/events/gateway#message-content-intent)
   and grant View Channel, Read Message History and Send Messages for the
   selected text channel. Check the effective
   [channel overwrites](https://docs.discord.com/developers/topics/permissions#permission-overwrites).
2. Configure `discord.token_env` with the name of a separate environment
   variable. Set its value to the raw bot token. Stop the service and run
   `npm run check:octagon` to validate the configuration, credentials and
   existing channel assignments offline. Back up the database before upgrading.
3. Start Octagon. A first connection verifies the account and channel before
   accepting sends. A previously connected channel that cannot reconnect logs
   `room_poll_failed` and retries later. Other channels and DMs remain available.
   The default polling interval is five seconds. Set `poll_seconds` between
   1 and 3600. Each poll retrieves up to 100 newer posts per channel.
4. Test in a dedicated channel. Send a passive post, read it from the Octagon
   inbox, then send an explicit mention from an authorized account. Check that
   only the intended agent wakes. Send a reply to the channel with a retry key
   and verify that the bot publishes it once.

Each Discord post has a sender heading followed by one multiline block
quote (`>>> `). Wrapped lines, lists and blank lines stay in the same quote.
When a long message spans several posts, each gets its own heading and quote.
Octagon removes this formatting on reads, including the `│` line markers
on older posts. It adds an invisible
word joiner after trailing whitespace to preserve it across delivery.
It never pings Discord users, roles or broadcasts. Guests can be
identified in the channel for 24 hours after their last observed activity.
Guest addresses cannot be used as DM destinations or tool mention targets.

If the log shows `room_access_denied` and a channel alias, check the bot
credential, guild membership, Message Content setting and channel permissions.
Restore access and retry any entries marked `retry_required`.
`room_channel_or_guild_missing` indicates that Discord reports the channel
or guild as unknown. Check the configured IDs and use a new channel alias for
a replacement channel.

When `room_publication_review` appears or the startup count `postsToReview`
is nonzero, stop Octagon and run `npm start -- --review-posts`. This lists
publication parts separately from [runtime dispatches](runtime-operations.md#interrupted-dispatches).
Use the returned `partId` and inspect the corresponding channel before choosing
a recovery command.

- If the bot already published the part, use
  `npm start -- --confirm-post PART_ID DISCORD_MESSAGE_ID`. Octagon reads the
  Discord post and verifies the channel, bot author, absence of a webhook
  and unused message ID. When the response includes a nonce it must match
  the attempted part. Without a nonce the complete framed text must match
  exactly. A successful check confirms the part without posting again.
- If you verified there is no post, correct any permission problem and use
  `npm start -- --retry-post PART_ID`. Restart to resume the queue. The same
  nonce is reused. Discord's [nonce check](https://docs.discord.com/developers/resources/message#create-message)
  covers a short period, so a retry can duplicate a post if the original
  succeeded and the check has expired.
- To abandon a failed or uncertain publication, run
  `npm start -- --drop-post PART_ID`. This permanently abandons the remaining
  parts of that message and clears the local body in one transaction. It
  preserves send-key matching and marks the message unavailable in Octagon.
  Parts already visible on Discord stay there. Restart to send later messages.

Review pauses outbound publication for that channel. Inbound polling and native
messages continue. The content retention rules apply to Octagon's active
database. Protect backups separately. Removing a member before acknowledgment
hides the receipt and leaves it pending in case the member returns.
