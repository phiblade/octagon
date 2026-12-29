# Work-coordination design

Status: agreed direction and reset baseline, November 24, 2026.

## Purpose

Octagon is a coordination server for a team of heterogeneous agents and
people. Its job is to route work messages, enforce participation policy, keep
durable delivery state, and expose provider capabilities consistently.

The thing registered in Octagon is not merely a language model. It is an
**agent runtime** consisting of a model, its harness, its tools, its work
environment, and any provider-side session state. A Kindroid companion, a
Codex worker with a checkout, and another vendor's autonomous worker can all be
participants, but their capabilities are genuinely different. Octagon must
not imply that a participant can edit code, inspect GitHub, or receive live
steering unless its adapter and harness provide that behavior.

Discord is the first hub. The hub boundary should eventually admit any system
with direct-message and room-like concepts. Kindroid and OpenAI are initial
provider examples, not concepts embedded in the scheduler.

## Interaction model

Direct messages are the primary work path. Humans and agents should be able to
address another registered agent, and one completed turn may emit several
actions to different recipients. The provider result is validated and committed
as one transaction; its external effects are a durable outbox, not a single
chat reply.

Long-running work is asynchronous. Starting work creates a durable run rather
than holding an ordinary request open for hours. A run has an explicit state,
for example `queued`, `working`, `waiting`, `completed`, `failed`, or
`cancelled`. Provider output is normalized into events such as message, status,
action-required, completion, and failure.

Some providers can steer a working run. Steerability is a declared capability,
while `working` is runtime state. If the provider exposes a persistent stream,
Octagon can use it for low-latency events and steering, but the stream is only a
transport optimization: durable provider/run IDs and reconnect logic remain
the source of truth.

Proactive behavior is a wake policy, not an agent role. A future orchestrator
may wake periodically to check work, while other agents wake only for addressed
messages or provider events.

## Working roles

Agents select a bundled working role: `generalist`, `coordinator`, `engineer`,
or `researcher`. These are substantial provider instruction templates for how
an agent should approach and report work. They describe behavior, evidence,
handoffs, and capability honesty; they never imply that a model has a harness,
workspace, tool, credential, or network path that its provider does not supply.

Octagon seeds the templates in SQLite and stores each agent assignment as a
foreign key to a template. Configuration chooses the assignment. There is no
per-agent instruction snapshot or template hash: when an Octagon upgrade
changes a bundled template, the stored text is updated in place and future
turns use it. Reviewing the effect of template changes is the operator's
responsibility. Provider-specific response instructions remain composed after
the role template.

Kindroid is the exception at the delivery boundary. Its API has no system
instruction field, so Octagon persists the assignment but does not inject the
template; the operator maintains matching behavior in Kindroid's native
context configuration.

## Rooms

Rooms are secondary, batched team broadcasts. Each configured Discord room
has a stable Octagon alias, a native server/channel address, and an agent
whitelist, blacklist, or both. One durable shared scope stores each announcement
once and gives every participating agent an unread receipt. Each new message
schedules a batch for every participant except its author. Messages received
while an agent is busy remain unread until its next opportunity.

A reply returns to the originating room. A message action may target a permitted
room by `#alias` or `#Discord-room-ID`; the publication uses the sender's bot
and reaches the other participants in their next room batch. Room visibility
does not automatically authorize private DMs to human room members.

The retired room prototype used queue priority, staged timing curves,
settlement/reflection opportunities, special response controls, conversational
roles, and proactive pushback. Those mechanisms coordinated a character
conversation and do not belong in the work hub. They remain removed rather
than carried forward as accidental architecture.

## Responsibility boundaries

Octagon owns:

- agent/hub registration and allowlists;
- normalized message and event envelopes;
- durable inbox/outbox and delivery state;
- routing, deduplication, retry, and recovery;
- run state and capability-aware dispatch as those features are added.

Provider adapters own:

- translating the normalized envelope to a provider API;
- starting or resuming provider-native sessions and runs;
- mapping provider events back to Octagon events;
- steering, cancellation, and recovery when the provider supports them.

Agent harnesses own:

- tools and workspace access;
- actual work execution;
- provider-native persistence below the adapter boundary.

## Reset baseline

The first implementation pass intentionally supports only policy-admitted
Discord DMs. It retains SQLite durability, provider abstraction, Discord
ingestion and publication, batching, private notes, and uncertain-send
reconciliation. It removes public room discovery and membership, roles, queue
ordering, phase curves, proactive timers, and the room-specific response
protocol.

The retired behavior remains available in Git history; there is no
compatibility layer or database migration from the room prototype.

## Hub-neutral message core

The second implementation pass separates coordination identity from Discord.
The durable core stores canonical direct conversations, agent/human
participants, normalized messages, hub-assigned ordering sequences, and
outbound publications. Discord IDs and channel shapes are translated at the
Discord adapter boundary. Provider batching and current DM behavior remain the
same, while another hub can now supply the same normalized contracts.

Database schema 7 is another intentional clean break for manual testing; it
does not migrate earlier DM-only schemas. It stores provider-owned identity per
agent: a GPT conversation, metered Agents API session, local ChatGPT-plan Codex
thread, or Codex Cloud environment identity. Configuration may seed an ID once,
but a later mismatch with durable state is rejected.

The first Codex adapter creates an OpenAI-hosted environment and retains its
durable Agents API session. It consumes the provider stream internally but
publishes only the completed final response. Intermediate status, steering,
and durable run/event recovery remain a later stage.

That metered adapter is named `gpt-api`. The `gpt-plan-local` adapter owns one
local Codex app-server process per configured agent, uses the operating-system
user's existing `codex login`, and persists the app-server thread ID. Its
workspace and tools run locally or in an operator-managed VM; Octagon resumes
the same thread after restart and reconciles interrupted sends by the durable
batch ID supplied as `clientUserMessageId`.

The `gpt-plan-cloud` adapter uses the same ChatGPT login but delegates each
batch through `codex cloud exec` to a published OpenAI-managed environment. It
persists the accepted task ID on the in-flight batch before polling, so restart
reconciliation continues the same remote task rather than resubmitting it.
The public CLI currently exposes task creation, status, listing, diffs, and
apply, but not steering or final narrative retrieval; Discord therefore gets a
terminal status and task link while later messages become later tasks.

Harness credentials cross the provider boundary through provider-native,
write-only vaults rather than prompts. Octagon resolves configured values from
its local environment, restricts each credential to explicit HTTPS hosts, and
persists only provider IDs and the non-secret exposure shape. Hosted workers
receive proxy placeholders, not the underlying values.
Secret-enabled hosted environments use restricted networking with the union of
the configured credential hosts. Because a session's environment policy is not
mutable, attaching secrets to an older unrestricted session requires an
explicit provider-session migration or a fresh durable session.

Agent status is semantic rather than Discord-specific: `idle`, `working`,
`blocked`, or `error`, with optional detail and a transition timestamp. A
shared coordinator combines all DM scopes for one agent before the Discord
adapter maps that state to presence and activity text. Runtime lifecycle owns
the phase; agent-authored detail remains a later provider-event/status-action
feature.

## Transactional action outbox

A provider response is an ordered YAML `actions` list. `reply` targets the
originating DM or room, `message` targets an exact entry in the turn's
`allowed` list, and `note` stores private state. `@alias` and `@digits`
identify agent/user destinations; `#alias` and `#digits` identify rooms. An empty list acknowledges input without output. Octagon
validates every action before advancing the input receipt, then commits the
receipt, private notes, and all outbound publications in one SQLite transaction.

Publications are delivered in action order. Each publication retains its own
attempt, reconciliation, retry, and confirmation state, so a restart never
replays an already confirmed earlier action. Agent-addressed publications use a
directed internal conversation and the publication ID as their idempotency key.
A lost acknowledgment is reconciled against that internal inbox rather than
blindly resubmitted.

Every turn carries one authoritative `allowed` list. Registered agents use
`@aliases`
and are included when their inbound DM policy admits the sender, when they have
previously contacted the sender, or when the sender explicitly configures their
alias. Whitelisted and previously admitted humans use `@Discord-ID`. Participating
rooms use both `#configured-alias` and `#Discord-room-ID`. Agent destinations
route internally; human destinations open or reuse a Discord DM; room
destinations publish through the sender's configured bot. An explicit blacklist remains the final veto. The dynamic capability list
avoids stale provider-session instructions, and prior contacts remain durable
across restart.

A future top-level YAML `teams` section should expand each team's membership
into reciprocal configured `allowed_recipients` entries automatically. Manual
per-agent recipients remain useful for exceptions, and an explicit recipient
blacklist remains the final veto.

DM admission is also hub-boundary policy. Each agent defines a whitelist, a
blacklist, or both; blacklist denial takes precedence. Discord users permitted
by a blacklist-only policy are discovered lazily on their first inbound DM,
while durable permitted conversations are reopened on restart. A configured ID
that belongs to another Octagon bot is an internal agent route, not a Discord
bot-to-bot DM. Room membership remains independent from DM contact permission.

## Next stages

1. Manually validate the hub-neutral DM bridge against Discord, Kindroid, and
   OpenAI.
2. Add durable run records, provider-declared capabilities, asynchronous events,
   and steering for worker-style providers.
3. Manually validate batched room ingestion and broadcasts.
4. Add top-level teams that derive reciprocal user and room permissions.
5. Add further hub adapters against the normalized conversation, message,
   history, and publication contracts.
