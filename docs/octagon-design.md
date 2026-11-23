# Octagon: multi-Kin room design

Status: real-adapter wiring ready for local testing, November 23, 2026. The core, SQLite state, response cycles, per-agent boundaries, Discord hub, Kindroid and OpenAI provider adapters, and local runner are implemented under `src/octagon/`. `npm start` runs Octagon; the inherited connector remains `npm run start:native`. Automated checks use mocked networks. Live verification, deployment, and migration from the inherited single-Kin database remain pending.

## Purpose

Octagon supports a shared fantasy environment inhabited by several Kins and humans. Syzygy is the initial host: a bartender/matriarch who starts conversations and observes the room's development. A narrator has a separate purpose: periodically offering fictional events. Narrators are proactive-only: they do not join reactive conversation or receive settlement/reflection turns. Both roles use the same proactive mechanism; only the host is enabled in the sample configuration. Neither role coordinates other Kins in software or automatically changes a personality.

The original [single-Kin connector](https://github.com/phiblade/kindroid-discord-native) remains a separate product. Its deployment, database, and character instructions are outside this implementation.

## Agent-provider boundary

The scheduler depends on `AgentTransport`, not on Kindroid HTTP. Provider-typed account configuration and `createAgentBinding` select the concrete adapter for each roster alias. Kindroid remains the compatibility default and retains history-based recovery and its persisted account reservation policy. OpenAI uses the Responses API with a model target, optional instructions, and an optional existing conversation ID. A mixed roster can run both providers behind the same Discord ingestion and publication path.

The provider boundary deliberately includes `send` and `reconcile`. An adapter must not resend merely because it cannot find evidence of success. Kindroid can positively correlate the immutable payload with native history. OpenAI cannot discover a response when the POST acknowledgement is lost before a response ID arrives, so that exchange eventually blocks for operator review. This preserves Octagon's at-most-once safety property.

OpenAI calls without `agent.conversation_id` are stateless between provider calls; the current Octagon batch is still complete and source-labelled, but earlier delivered batches are not replayed. Supplying an existing OpenAI conversation ID lets the provider retain continuity. Custom GPTs created in ChatGPT are outside this adapter because they are not API model targets.

## Independent response cycles

Each Kin has its own async delivery loop within the Node process. Kins may generate simultaneously. A Kin finishes or reconciles its own exchange and Discord publication before starting another. There is no room-wide generation lock.

One persistent ordered list contains host and participant aliases. Narrators are excluded from the list and from rank calculations. Public speech or `done.` moves that Kin to the bottom, preserving everyone else's relative order. `next.` keeps its position. The list changes timing discounts only; a slow or uncertain Kin does not hold up its peers.

Rooms retain the original compact transcript and `next.`/`done.` response controls. DMs use a separate explicit YAML envelope and structured `reply`, `note`, and `ignore` actions. A note is committed in the same durable confirmation transaction as the provider response but creates no Discord publication chunk. OpenAI receives the DM response contract through provider instructions; malformed OpenAI DM output blocks rather than being posted as protocol text. Kindroid accepts the new actions while retaining its legacy raw-response compatibility.

Each phase—initial, settlement, reflection—has its own fuzzy logarithmic delay curve. The three example curves are close together. Queue rank is sampled when arming a timer; private rotations do not change timers already armed. Sampled deadlines survive restart. See the [configuration reference](octagon-configuration.md).

Every newly observed public message resets participating peers' initial countdowns. Narrators still cache it and apply proactive pushback, but it never activates a narrator response, even when it mentions that narrator. Trailing activity therefore batches together, without an extra maximum debounce wait. A Kin's own confirmed native reply does not activate itself. An event received during generation creates a newer activation; the older request's result cannot end that newer cycle.

For hosts and participants, the footer is `remaining-messages | remaining-opportunities`. The latter excludes the current opportunity and follows **2 → 1 → 0**:

- `next.` with pending context continues catch-up without spending a timed opportunity.
- `next.` when caught up arms the next phase, measured from confirmation of that reply.
- `next.` at `0 | 0` leaves the Kin dormant with its queue position retained.
- `done.` ends the current cycle and rotates the queue; undelivered context stays available for later activation.
- Any other valid reply is posted publicly, including during catch-up, and ends that cycle after publication.

Controls are exact lowercase after trimming surrounding whitespace. Quoted controls, additional text, and the old `none.`/`more.` controls are public speech in Octagon. Invalid API replies remain operational failures.

Public rotation happens on the first confirmed Discord chunk, once per native reply. Remaining chunks post in order. Each public chunk is a room event for peers and proactive pushback. The whole exchange remains serialized until all chunks are confirmed.

## Shared history and durable delivery

SQLite stores each source message with versions, per-agent starting boundaries in the legacy-named `kins` table, receipts and fragment offsets, cycle revisions, queue order, exact prepared payloads, provider replies, Discord chunks/nonces, and account reservations. Messages predating an agent's joining boundary have no receipt for that agent. WAL with full synchronization protects committed state; transactions never span network calls. Writes are synchronous and brief, so they do occupy Node's event loop while executing.

Messages are deduplicated before activating cycles or pushing proactive deadlines. Edits update unattempted queued versions independently per Kin, without redelivery to Kins that already received them. Prepared payloads remain immutable. Live deletions omit unattempted queued messages; attempted fragments and prepared exchanges retain their recovery snapshots. Offline deletion reconciliation remains future work.

Only a reply correlated with a saved native exchange is already known to its speaker. Uncorrelated/manual bot posts are ordinary incoming context, including for that bot's Kin. HTTP receipts also repair an earlier nonce-less gateway echo; they remove only that echo's self-activation, preserving later incoming activity.

The recent shared cache has a soft 1,000-message limit. Pending context for any Kin and active exchange sources are exempt, so a dormant or failed Kin can keep it larger. Pruned IDs remain as tombstones to prevent replay. Completed exchange records and tombstones are retained: the limit is not a total database-size cap.

A database has one process owner, enforced through SQLite exclusive locking plus an in-process guard. Short transactions still commit separately. Local durable storage is required; this is not an active/active or network-filesystem deployment scheme.

## Recovery and boundaries

The first accepted room message establishes the shared ingestion boundary. Each Kin also has an inclusive `start_message_id`, fixed with its first eligible receipt. Recovery defers new boundaries until all pages are staged, then finalizes them oldest-first. Adding an alias on restart creates a `kins` record with an exclusive `start_after_message_id` cutoff at the latest stored room ID, including tombstones and the recovery cursor. The new Kin receives only messages beyond that cutoff, while existing Kins keep all pending progress. Until the first eligible message arrives, the cutoff persists across restarts. Excluded old messages do not trigger timers or proactive pushback for the newcomer.

This cutoff uses local history. Backfilled messages newer than it are eligible, even if they occurred while the bridge was offline. Finish catch-up before adding a Kin when its intended joining point is the current room end. A Kin already registered but dormant retains its backlog. Version-1 Octagon databases upgrade atomically to version 2, seeding existing Kins from the original room boundary without resetting delivery state. Alias additions are supported; removal and identity reassignment still require explicit migration.

The core exposes `beginRecovery()`, normal deduplicated ingestion, and `completeRecovery(cursor)`. New native sends remain gated until all pages are staged; the cursor advances only on completion. Establish a fresh boundary oldest-first if explicitly seeding history. An adapter must gate before ingesting reconnect/live traffic and recover any missing older pages before completing.

Already-staged events survive restart. Their activity is applied once after recovery, using original message times. Overdue work coalesces into one current opportunity, not a burst of missed polls. Live events use receipt time for debounce while retaining original timestamps in the transcript.

Send intent is committed before calling either API. Unknown outcomes reconcile against remote history/receipts; absence is never permission to resend. Definitive rejection can retry the same payload. Reconciliation eventually blocks that Kin if evidence remains insufficient. A database-transition failure stops the affected worker and surfaces through `settled()`; the live runner shuts down the process on that fatal event. Raw provider errors are not logged because they may contain private data.

Kindroid limits are shared by account alias: 10 requests per 30 seconds, plus 600 history lookups per 24 hours, following the inherited adapter's policy. OpenAI does not use those Kindroid reservation limits; both providers persist explicit cooldowns by account alias. Waiting for quota does not spend an opportunity or freeze an outdated new batch. The Kindroid HTTP adapter uses the core reservation for its first request and reserves every subsequent history page separately. Per-batch history cursors and matched user-message IDs survive restart. Exhausting the daily history quota delays Kindroid reconciliation without blocking ordinary sends.

## Live connection ownership

The first configured Kin's Discord client reads the shared room once, while each Kin posts through its own bot. All clients pass identity, guild-channel, and permission checks before startup completes. A fresh database begins with its first new eligible gateway message, not the historical room contents. Existing databases recover from their saved cursor before new native requests.

Reader disconnects invalidate any in-progress recovery, gate new native requests, and trigger catch-up when the reader returns. Non-reader disconnects pause only their Kin. A fetch failure leaves the recovery gate closed and retries. Live events overlapping catch-up are deduplicated; the saved cursor advances only when every required history page succeeds. Discord HTTP receipts and gateway nonces share the same durable publication records.

Ctrl-C/SIGTERM abort native HTTP, cancel future timers, destroy clients, drain in-progress operations, and close SQLite. The CLI bounds shutdown with a configurable grace period; an interrupted operation reconciles after restart. Configuration preflight makes no network calls and opens no database. See the [local testing guide](octagon-local-testing.md).

## Proactive opportunities

Enabled host/narrator/participant entries use the same timer. Periods are ranges in seconds; equal endpoints give fixed periods. A new public message, including the Kin's own post, adds the configured pushback once. Edits/deletes do not push it back.

For hosts and participants, a ready proactive invitation can coalesce with an already-due reactive invitation. It cannot bypass an active debounce or overlap that Kin's unresolved exchange. Missed proactive periods never accumulate as multiple pending invitations.

Rearm after that proactive opportunity completes, using a newly sampled period. Fixed event increments received during the opportunity carry into the new deadline; an overdue clock adjustment is not counted again as an increment. Ordinary reactive replies preserve the existing proactive deadline.

Narrator invitations always have zero remaining timed opportunities. During a proactive invitation, `next.` can drain pending context in further batches; once caught up, it creates no quiet follow-up. `done.` or public speech ends the invitation. Room activity during narration stays pending without creating another response cycle. Narrator speech activates the room's participants and applies the usual proactive pushback, but never rotates the priority queue. With proactive participation disabled, a narrator makes no new invitations and its unread context remains durable.

The compact empty invitation is just batch ID, a blank line, and footer. There is no additional role/reason field in the wire format. Character instructions supply the host/narrator purpose.

## Review boundary

The [review guide](octagon-implementation-plan.md) maps the implementation to commits and reproducible offline checks. [Kin instructions](octagon-kin-instructions.md) must be installed for the Octagon local trial; they do not belong on a Kin still served by the inherited connector.

Live provider verification, roster removal/reassignment, inherited-database migration, and cutover/rollback remain separate work. Images, reactions, room whitelists, random-only response mode, weighted activity scoring, and a separate scripted narrator engine remain deferred.

Continuous activity may keep resetting initial timers; multiple Kins may sustain a conversation indefinitely by activating one another. No starvation deadline, global conversation budget, or automatic engagement scoring has been added.
