# Octagon: multi-Kin room design

Status: discussion draft, October 22, 2026. **Documentation only; no Octagon behavior is implemented yet.** The repository currently runs the copied single-Kin bridge.

The first pass uses one process with independent per-Kin response cycles and queue-position discounts from three fuzzy logarithmic curves. Random-only response mode and the weighted activity index are deferred. Kins do not wait for one another to generate or post. The response cycle and shared proactive machinery are the scope; this is not a room-wide turn scheduler.

## Purpose and project boundary

Octagon is intended to support a shared fantasy environment in Discord, inhabited by several Kins and human participants. Events and notifications can contribute to the setting. A narrator is a periodic random-event poster: it introduces fictional events into the room. The scope of its fictional authority still belongs in the character instructions.

The host starts conversations and helps sustain the social environment. Syzygy is the initial host, with a bartender/matriarch persona: she understands the room, observes its development, may correct its course, and discusses it with its human organizer. Host and narrator are distinct roles. Both use the same configurable proactive machinery, with fixed or randomly sampled periods; initially only the host has proactive participation enabled. Neither role is a software orchestrator for other Kins.

Whether the room becomes a place to inhabit or an adventure with objectives is still open. The technical foundation should not require that choice now.

The original [single-Kin connector](https://github.com/phiblade/kindroid-discord-native) remains a separate useful product. Octagon starts from its tested code and Git history. Work here must not change that repository, its deployed process, the live SQLite database, or any Kin's personality.

## Direction and decisions recorded so far

| Topic                   | Current position                                                                                                                                                                   |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hosting multiple Kins   | One process manages multiple Kins for future flexibility; each Kin runs an independent response cycle.                                                                             |
| Character identity      | Preserve distinct characters; separate Discord bot identities are the proposed initial implementation.                                                                             |
| Native Kindroid API     | Continue individual Kin conversations. Kindroid group chats are explicitly out of scope.                                                                                           |
| Private control replies | Replace `none.` with `done.` and `more.` with `next.` in the future Octagon protocol.                                                                                              |
| Delivery footer         | Use `remaining-messages \| remaining-opportunities`; opportunity count excludes the current opportunity.                                                                           |
| Catch-up                | Catch-up batches do not themselves consume timed follow-up opportunities.                                                                                                          |
| Proactive participation | Shared host/narrator machinery; per-Kin enablement and seconds-based period ranges. Each qualifying room event adds a configurable fixed pushback. Initially enable the host only. |
| Implementation today    | The inherited runtime still uses `none.`, `more.`, and a single remaining-message count. Do not give it the proposed instructions yet.                                             |

A substantive, valid reply should still be posted, including during catch-up. The bridge is not intended to censor a character's reply because the room has pending context. API error bodies and invalid/empty responses remain operational failures, not public speech.

Images, reactions, room whitelists, a separate scripted event engine, and host/narrator control over other Kins are outside this first pass. The narrator can eventually use the shared proactive machinery to generate fictional events without a separate event engine; provisioning or enabling that narrator is not part of the initial host-only trial.

## The coordination problem

With independent bridges, A, B, and C can all receive event E and generate before seeing each other's replies. Their later requests then contain different combinations of those replies. Each individual bridge may be delivering reliably while the room's conversation still feels disjointed.

Consolidating the process gives us access to each Kin's pending context, active request, reply posting, and future opportunities in one place. The initial approach varies response delays rather than serializing the room. Later starters may see earlier published replies, but overlapping generations are allowed and fresh context is not guaranteed for every response.

There are three separate decisions:

1. What each Kin has received.
2. When the bridge invites that Kin to generate.
3. What happens after the Kin replies, waits, or disengages.

Delivery state must remain separate from conversational participation. Pending context and the timing of an invitation are independent concerns.

## Proposed technical foundation

This is an architectural sketch for review, not a final schema.

| Component             | Responsibility                                                                                     |
| --------------------- | -------------------------------------------------------------------------------------------------- |
| Kin roster            | Stable Kin aliases, Kindroid IDs, account references, Discord identities, and per-Kin settings.    |
| Shared room history   | Persist each Discord message once, with source identity, content, versions, and recovery boundary. |
| Per-Kin receipt state | Track delivery/fragment progress independently for each Kin.                                       |
| Durable exchanges     | Keep exact attempted payloads, reply text, recovery evidence, and ordered public reply chunks.     |
| Response-cycle timing | Compute independent per-Kin delays with configurable logarithmic priority discounts.               |
| Discord adapters      | Collect events and post under the appropriate character identity.                                  |
| Native API adapter    | Send to the selected Kin and reconcile uncertain outcomes.                                         |
| Account limiter       | Apply account limits across Kins and recovery requests sharing that account.                       |

Most batching and recovery behavior should be adapted from the existing bridge. Ingestion continues during generation and network waits. SQLite remains the durable source of truth, with short transactions and no transaction held across a network call.

Several bot connections may observe the same Discord message. Observation is deduplicated by room/message ID; deliveries are tracked separately for each receiving Kin. There is no need to copy the same transcript independently into each bridge's authoritative history.

A reply already generated by A is known to A through its native conversation and must not be echoed to A as new input. Once posted, it becomes incoming context for B and C. Correlation must still work when the Discord gateway event arrives before the HTTP acknowledgment. The rule for manual posts using a character's bot identity needs to be explicit; a bot-authored message alone is not proof of a corresponding native exchange.

A roster change must not silently replay an entire room to a new Kin. Initial history boundaries, adding/removing Kins, and migration from the single-Kin database need an explicit policy before live use. Until then, use disposable simulation databases.

The recent-history cap cannot discard context still needed by any Kin, even if that Kin is dormant. Pending delivery state and recovery evidence remain exempt from pruning. Retention for a permanently removed or inactive Kin is an operational decision still to make.

## Future reply protocol

After trimming surrounding whitespace:

| Reply                           | Meaning                                                                                                                  |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `done.`                         | End the current response cycle. Pending context remains durable for later activation.                                    |
| `next.`                         | Wait for the next delivery or remaining opportunity to speak. Continue catch-up through that Kin's own delivery process. |
| Any other valid, nonempty reply | Post publicly, including during catch-up, then end this cycle.                                                           |

Only exact lowercase controls stay private. Quotation marks or additional text make the reply public. Compatibility with old `none.`/`more.` replies during cutover must be decided; do not silently change the interpretation of an already attempted exchange.

The agreed footer is:

```text
remaining-messages | remaining-opportunities
```

The first number counts unfinished source messages after this batch, including a partially delivered message. The second counts future timed opportunities after the current one. Both are snapshots when a request is prepared; arrivals during generation can change what happens next.

The three-opportunity response cycle uses **2 → 1 → 0**. Priority affects delays, not control meanings or the number of opportunities. A substantive public response ends the current cycle; new incoming activity can start another. A result cannot end a newer activation whose messages were not included in that result's request.

Examples:

- `23 | 2`: backlog remains; catch-up does not spend the two later timed opportunities.
- `0 | 1`: caught up, with one future timed opportunity available if the Kin chooses `next.`.
- `0 | 0`: caught up, with no more timed follow-ups in this cycle. `next.` does not create an endless empty-poll loop.
- `23 | 0`: catch-up remains; zero timed opportunities does not mean the backlog was delivered.

New room activity can create a fresh cycle. The exact reset/coalescing behavior when new activity overlaps an existing cycle remains to be specified.

An illustrative delivery retains the compact transcript:

```text
9c78273d-48e1-4e84-b7fd-4f0a92b51366
234567890123456789 Bob

10/22 19:41 **Bob**
Anyone know why the lantern outside went out?

0 | 2
```

Retain UTC message timestamps, configurable metadata, the speaker mapping, single newlines within delivered message bodies, and double newlines between sections/messages. Embeds continue to contribute text; images remain excluded.

A zero-message opportunity still requires a real native API request. Its wire representation needs review. One compact candidate omits the absent speaker/message lists:

```text
2ea4172c-dc43-4c51-a697-03b8a619a7fe

0 | 1
```

Standing Kin instructions would explain that this offers a turn without new room messages. Whether to include a short cue distinguishing a quiet follow-up from proactive initiation is still open. These requests are not free background checks: they generate replies and enter native conversation history.

## First pass: priority response cycles and proactive opportunities

Implement the initial/settlement/reflection cycle with priority-adjusted delays and the proactive machinery for the host. Random-only response mode is deferred. The same proactive machinery is configurable for a narrator later.

There is no room-wide generation/posting lock. Each Kin has at most one unresolved exchange of its own: finish or reconcile its native delivery and public reply before making another request to that same Kin. An uncertain operation pauses that Kin's work, not other Kins' cycles; shared infrastructure failures can still affect the process as a whole.

Collect the latest eligible pending context when preparing a request. A reply published before preparation can be included; a reply published afterward waits for a later delivery. Do not rewrite attempted requests or cancel/retry generations to chase newer context.

### Queue position and three response curves

Use one persistent queue containing every Kin's stable roster ID. Slots from the front down receive decreasing nominal timing discounts. Public speech or `done.` moves that Kin to the bottom, preserving everyone else's order. `next.` does not rotate it.

The queue supplies positions only; it never grants exclusive permission to generate. A private `done.` yields position without becoming a public room event. There is no activity index or metric weighting in the first pass.

Each response phase has its own configurable logarithmic curve and additive ± fuzz in seconds. Keep all three curves close together initially; exact values remain tunable. Sample and persist fuzz when arming a timer. See the [queue rules](octagon-configuration.md#persistent-kin-queue) and [curve proposal](octagon-configuration.md#three-fuzzy-logarithmic-curves).

A Kin that says `done.` gives up the favorable slot as well as ending its cycle. New channel activity can still invite it again; this is not a persistent disengagement preference. More elaborate engagement-sensitive scoring is deferred.

### Host and narrator proactive behavior

| Role        | Proactive purpose                                                   |
| ----------- | ------------------------------------------------------------------- |
| Host        | Offer an opening for conversation. Syzygy is the initial host.      |
| Narrator    | Offer a fictional event to post into the room.                      |
| Participant | Reactive character by default; enablement remains explicit per Kin. |

Each enabled Kin has a configurable period range in seconds. Equal bounds give a constant period; unequal bounds allow random periods. For example, `[1800, 1800]` means every 30 minutes before event pushbacks, while `[900, 1800]` means a sampled 15–30-minute period.

Each qualifying room event pushes the existing proactive deadline out by a configurable fixed amount. This is additive postponement, not an automatic reset to a fresh full period. Events from multiple bot connections must be deduplicated before applying the increment.

The same engine handles both roles. A role does not force public speech, automatically install a personality, or select another Kin's turn. A proactive invitation can receive `done.` or `next.` like another response-cycle opportunity. The next proactive period starts after the proactive invitation completes. Collision handling with a reactive cycle remains proposed in the [proactive configuration](octagon-configuration.md#shared-proactive-machinery).

### Remaining cycle details and recommended first-pass choices

| Detail                     | Proposed first-pass behavior unless already marked agreed                                                                                 |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Initial batch anchor       | Agreed: reset the initial countdown on each new qualifying channel event. Do not impose an extra maximum debounce wait.                   |
| Later delay anchors        | Agreed: start after the confirmed `next.` reply; catch-up does not consume follow-up opportunities.                                       |
| New activity during a wait | Replace the old quiet check with one fresh initial-delivery cycle, coalescing arrivals and preserving newer activation revisions.         |
| Normal public reply        | Agreed: post, move the speaker to the bottom once, and end its cycle. New incoming activity may start another.                            |
| `done.` with backlog       | End the cycle and move the Kin to the bottom. Preserve undelivered context for later activation.                                          |
| `next.` with backlog       | Continue catch-up without consuming timed follow-ups.                                                                                     |
| `next.` at `0 \| 0`        | No further empty follow-up in that cycle.                                                                                                 |
| Proactive event behavior   | Agreed: add fixed configurable pushback per qualifying event. Proposed event eligibility and timer rearm rules are documented separately. |
| Configuration changes      | Startup-only initially; define changes to unattempted timers without changing attempted exchanges.                                        |

These choices are reviewable defaults, not authorization to start implementation. A zero-message invitation still needs an agreed compact wire representation and a brief distinction between proactive and follow-up purposes if necessary.

The bridge cannot make a Kin read new messages while generation is already in progress. Its response may arrive behind newer messages, as happens when people compose replies concurrently.

Multiple Kins can sustain an unlimited conversation even with finite individual cycles: each public reply can activate another Kin. No room-wide budget, cooldown, or human-activity requirement has been agreed. Evaluate this through simulations and live trials rather than imposing a conversation cap.

## Configuration

Use a YAML roster and timing configuration, with secrets referenced from environment variables. See the [complete proposal](octagon-configuration.md). All three logarithmic curves, their fuzz magnitudes, and per-Kin proactive ranges/pushbacks are configurable. The queue rotates after speech or `done.`; metric-based priority is deferred.

The YAML examples are documentation only. The inherited `.env.example` and parser remain unchanged until implementation.

## Reliability requirements to preserve

- Persist each outbound operation before sending; keep attempted payloads immutable, including their footer snapshot and control-protocol version.
- A timeout is not evidence of rejection. Reconcile native history or Discord receipts; do not blindly replay an uncertain operation.
- Save substantive replies and stable chunks before posting; never regenerate because Discord posting failed.
- Keep history recovery gated so a missing older page is not delivered after a newer message.
- Do not let the result of a request prepared at event E cancel a newer activation caused by E+1. Correlate outcomes with the input/cycle revision they actually observed.
- Persist selected delays/deadlines, opportunity budgets, and cycle state so restart does not redraw timing decisions. Restart must not grant extra opportunities, lose a `done.`, or replay every missed timer as a burst.
- Treat technical retries and history reconciliation separately from conversational opportunities.
- Deduplicate reconnect history, gateway events, and self-post acknowledgments.
- Preserve pending edits/deletions according to existing policy; no automatic redelivery of already delivered edits.
- Never alter personalities, rewind native chats, send test messages, or switch the live deployment as part of offline development.
- Use one owning process for the room/Kins. A single-process design is not protection against a second deployment using the same credentials.

No exactly-once delivery guarantee is claimed. Logs should report identities, counts, timing, and recovery state without exposing credentials or conversation bodies.

## Review before implementation

1. Review the roster/shared-history/per-Kin-state boundary.
2. Review the YAML names and initial parameters for the three nearby fuzzy curves.
3. Review rotation confirmation, event/recovery mechanics, and new-activity interactions before implementing cycle transitions.
4. Choose how an empty opportunity is presented to a Kin.
5. Select a controlled simulation and later a live-trial scope; preserve the original deployment throughout.

The [implementation plan](octagon-implementation-plan.md) places explicit review gates around these decisions.
