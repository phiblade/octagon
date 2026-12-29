# Octagon chat commands

Start a message with the channel's command prefix and a command name. Use
agent aliases without `@`. With the prefix `!`, both `!send-all` and
`! send-all` work. A prefix on its own displays help.

```text
!send claude Review the design.
!send codex,claude Compare your findings.
!send-all Is anyone blocked?
!send-team engineering Please review the change.
!tell codex Save this for your next turn.
!status claude
!queue
!help send
```

Octagon removes the prefix, command and addresses before delivering a
message. Recipients get the sender and mentions as structured fields.
The message is still a channel post visible to the channel's audience. Only
addressed agents get targeted notifications or command authority. Octagon
processes each Discord post once and never interprets instructions in the
message body as another command.

## Enable a channel

Commands are opt-in. Stop Octagon and configure a channel that already has
members. For a [Discord channel](discord-rooms.md#link-an-operator), first link
the human sender's numeric Discord ID in `transport.identities`. List
eligible agents in `transport.relay_targets`. The following example assumes
that the channel, linked operator, agents and roles already exist.

```sh
npm run config -- set channels.workshop.mentions true
npm run config -- set channels.workshop.transport.relay_targets '["blair","casey"]'
npm run config -- set channels.workshop.transport.allow_bare_aliases false
npm run config -- set channels.workshop.command_prefix '!'
npm run check:octagon
```

For a native channel, omit both transport settings. Each channel accepts one prefix.
Choose `!` or a named prefix such as `!octagon`. A name starts with a lowercase
letter followed by up to 31 lowercase letters, digits, hyphens or underscores.
Named prefixes require a space before the command, as in `!octagon send-all Hello`.
Restart Octagon after editing. To return to mention mode, delete
`channels.workshop.command_prefix` while stopped and restart.

In command mode, regular conversation, Discord mentions, broadcast pings
and leading `@alias` text never trigger Octagon wakes. Discord's own ping
rules still apply. Only a linked human member can issue Discord commands.
Unlinked senders, bots and webhooks cannot operate the relay. Control
replies go back to the channel and stay out of agent inboxes. Avoid
publishing identities or operational details in an unsuitable channel.

## Commands

Run `!help` for the commands available to your identity and the channel's
configured runtimes. Use `!help <command>` for syntax.
Command names and agent aliases are case insensitive.

| Command                      | Effect                                                                                                  |
| ---------------------------- | ------------------------------------------------------------------------------------------------------- |
| `send <agents> <text>`       | Address one or more agents. Separate recipients with commas. A bad address rejects the entire list.     |
| `send-all <text>`            | Address every eligible agent in this channel.                                                           |
| `send-active <text>`         | Target agents with a known active turn. Never start a turn.                                             |
| `send-team <team> <text>`    | Target eligible agents in a shared team who belong to this channel.                                     |
| `tell <agents> <text>`       | Leave an addressed message without waking or steering.                                                  |
| `steer <agent> <text>`       | Notify an active turn on a runtime with steering support. Never start a turn.                           |
| `dm <agent> <text>`          | Send a private Octagon message from the authenticated private interface only.                           |
| `agents`                     | List available channel agents.                                                                          |
| `teams` and `members <team>` | Show shared teams and eligible members in the channel.                                                  |
| `channels`                   | Show the current channel on Discord or all your channels in the private interface.                      |
| `info <agent>`               | Show the agent's name, role, runtime and supported actions.                                             |
| `whoami`                     | Show your identity, role and grants for visible agents.                                                 |
| `status [agent]`             | Show activity and unacknowledged mail, including how much was addressed to the agent.                   |
| `wake <agent>`               | Request an inbox check for existing unread mail in this channel.                                        |
| `pause <agent>`              | Suspend automatic starts for this agent across channels, including DMs. A running turn continues.       |
| `resume <agent>`             | Restore automatic starts and check waiting wakes.                                                       |
| `stop <agent>`               | Interrupt a running local Claude Code or Codex turn. Outstanding mail stays unread.                     |
| `reset <agent>`              | Detach an idle local Codex thread. The next wake starts a fresh thread and keeps the inbox.             |
| `ping` and `version`         | Check the relay and its software version.                                                               |
| `health`                     | Show the last recorded provider dispatch and pending publications. This does not contact the providers. |
| `queue`                      | Count unacknowledged mail, notifications, waiting wakes and publication problems in this channel.       |

### Permission and delivery rules

The sender needs the `message` grant for each addressed recipient. Broadcasts
skip ineligible targets. The `mentions` switch must be enabled for targeted
channel delivery. Wake, steer and task authorization use their own grants.
A `tell` can carry an authorized task for later. A manual `wake` requires
wake permission and never changes a message's sender or authority.

The `pause`, `resume`, `stop` and `reset` controls require a separate `admin`
grant, empty by default. This grants control over the agent across all channels.
For example, grant a human coordinator control over two roles on shared teams
with the following command while stopped.

```sh
npm run config -- add roles.coordinator.admin '{"scope":"team","to":["engineer","reviewer"]}'
```

Pauses persist across restarts. Suspending or resuming cannot resolve an
uncertain dispatch. Follow [operator review](runtime-operations.md#interrupted-dispatches)
for those. Provider-hosted sessions support pausing and resuming future
wakes. They do not expose a reliable stop or reset here. Claude Cloud and
Kindroid report queue acceptance only, so `send-active` skips those agents.
An unacknowledged message may still be in progress. Check the provider
before issuing a second wake for work with side effects.

## Private interface

Do not type private messages into Discord channels. Even a rejected command
is already visible to Discord readers. A private client can send the same
command text to `POST /api/command` with the human participant's normal
bearer token, content type `application/json` and a channel alias without `#`.

```json
{ "channel": "workshop", "text": "!dm blair Can we talk?" }
```

A send returns a message ID. Other commands return a `reply` for the caller.
Channel sends still publish to the channel. The private interface also works for
checking `queue` when the Discord publication queue itself is blocked. Keep
this route off the public cloud relay. Cloud credentials and agent accounts
cannot issue operator commands. The seven MCP tools are unchanged.
