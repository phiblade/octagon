# Octagon: multi-Kin room design

Status: discussion draft, October 22, 2026. **Documentation only; no Octagon behavior is implemented yet.** The repository currently runs the copied single-Kin bridge.

The agreed direction is one process with independent per-Kin response cycles and two switchable timing modes. Kins do not wait for one another to finish generating or posting. Timing ranges, the activity-index formula, and some cycle edge cases remain open; the modes do not introduce a room-wide turn scheduler.

## Purpose and project boundary

Octagon is intended to support a shared fantasy environment in Discord, inhabited by several Kins and human participants. Events and notifications can contribute to the setting. A narrator Kin may introduce fictional events; the narrator's authority and implementation are not yet defined.

Syzygy's intended role is bartender and matriarch: she understands the nature of the room, observes its development, may correct its course, and discusses it with its human organizer. Making her a software orchestrator is an option, not a requirement.

Whether the room becomes a place to inhabit or an adventure with objectives is still open. The technical foundation should not require that choice now.

The original [single-Kin connector](https://github.com/phiblade/kindroid-discord-native) remains a separate useful product. Octagon starts from its tested code and Git history. Work here must not change that repository, its deployed process, the live SQLite database, or any Kin's personality.

## Direction and decisions recorded so far

| Topic                   | Current position                                                                                                                                                 |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hosting multiple Kins   | One process manages multiple Kins for future flexibility; each Kin runs an independent response cycle.                                                           |
| Character identity      | Preserve distinct characters; separate Discord bot identities are the proposed initial implementation.                                                           |
| Native Kindroid API     | Continue individual Kin conversations. Kindroid group chats are explicitly out of scope.                                                                         |
| Private control replies | Replace `none.` with `done.` and `more.` with `next.` in the future Octagon protocol.                                                                            |
| Delivery footer         | Use `remaining-messages \| remaining-opportunities`; opportunity count excludes the current opportunity.                                                         |
| Catch-up                | Catch-up batches do not themselves consume timed follow-up opportunities.                                                                                        |
| Proactive participation | Enable/disable per Kin through environment configuration; initially enable only Syzygy. A 30-minute opportunity was discussed. Clock semantics remain tentative. |
| Implementation today    | The inherited runtime still uses `none.`, `more.`, and a single remaining-message count. Do not give it the proposed instructions yet.                           |

A substantive, valid reply should still be posted, including during catch-up. The bridge is not intended to censor a character's reply because the room has pending context. API error bodies and invalid/empty responses remain operational failures, not public speech.

Images, reactions, room whitelists, scheduled fictional events, and explicit narrator/Syzygy orchestration are not part of this foundation.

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
| Response-cycle timing | Compute independent per-Kin delays using the selected mode.                                        |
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
| `done.`                         | End participation in the current response cycle. It is not a permanent mute or deletion of pending context.              |
| `next.`                         | Wait for the next delivery or remaining opportunity to speak. Continue catch-up through that Kin's own delivery process. |
| Any other valid, nonempty reply | Post publicly, including during catch-up.                                                                                |

Only exact lowercase controls stay private. Quotation marks or additional text make the reply public. Compatibility with old `none.`/`more.` replies during cutover must be decided; do not silently change the interpretation of an already attempted exchange.

The agreed footer is:

```text
remaining-messages | remaining-opportunities
```

The first number counts unfinished source messages after this batch, including a partially delivered message. The second counts future timed opportunities after the current one. Both are snapshots when a request is prepared; arrivals during generation can change what happens next.

The three-opportunity response cycle uses **2 → 1 → 0** in both timing modes. The mode changes delays, not the control vocabulary or the number of opportunities.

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

## Independent response cycles and switchable modes

Each Kin follows the same response cycle: initial delivery, settlement, and reflection. It can speak, return `next.` to wait for the next delivery/opportunity, or return `done.` to disengage. The selected operation mode determines delays within this cycle.

There is no room-wide generation/posting lock or requirement to wait for another Kin. Each Kin still has at most one unresolved exchange of its own: finish or reconcile its native delivery and public reply before making another request to that same Kin. An uncertain operation pauses that Kin's work, not other Kins' cycles; shared infrastructure failures can still affect the process as a whole.

Collect the latest eligible pending context when preparing a request. A reply published by another Kin before preparation can be included; a reply published afterward waits for a later delivery. Do not rewrite attempted requests or cancel/retry generations to chase newer context.

### Mode 1: randomized delays

Each Kin independently draws a delay for each stage from configurable ranges. Example ranges, **not selected defaults**:

| Stage            | Example delay range |
| ---------------- | ------------------- |
| Initial delivery | 0–5 seconds         |
| Settlement       | 15–20 seconds       |
| Reflection       | 30–35 seconds       |

A Kin can begin when its own delay expires, subject to its own unresolved work and account/API limits. Other Kins may already be generating or posting. Randomization encourages different starting times without promising a response order.

### Mode 2: coordinated delay discounts

Maintain a priority queue ordered by a computed activity index. Kins that have not recently been prioritized should rise toward the top. This queue supplies ranks for delay discounts; it does not grant exclusive permission to generate.

The corrected discount order is:

| Priority rank | Discount on response-cycle delays |
| ------------- | --------------------------------- |
| 1             | 10 seconds                        |
| 2             | 5 seconds                         |
| 3 and beyond  | No discount                       |

```text
effective delay = max(0, base delay - priority discount)
```

For an illustrative 20-second base delay, ranks 1, 2, and 3 wait 10, 15, and 20 seconds. Each starts independently even if another response is still in progress.

The base-delay values and whether coordinated mode uses fixed bases or randomized bases remain open. With a base below 5 seconds, both leading ranks can clamp to zero and start together; this is consistent with the no-wait model, not a promise of strict ordering.

The activity-index formula is not yet chosen. Specify what counts as receiving priority, when ranks are recomputed, how ties are broken, and whether changed ranks affect already armed timers before implementing this mode. Public message count and priority history are distinct signals; do not silently substitute one for the other.

Neither mode changes opportunity counts, `done.`/`next.` meanings, or delivery recovery. Priority discounts apply to the response cycle; the separate proactive interval is not implicitly shortened.

### Remaining cycle details

| Question                                                   | Current position                                                                                                 |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| What anchors the initial delay?                            | First message versus trailing-message debounce, and a maximum batching wait if debouncing, still need a choice.  |
| When do later delays start?                                | Starting after the Kin's confirmed decision was suggested; the anchor needs confirmation.                        |
| What happens when new messages arrive during a wait?       | Fresh delivery should be possible; precise timer replacement/reset semantics remain to be specified.             |
| Does a public reply end the speaker's cycle?               | Proposed yes, but not agreed. A follow-up opportunity is another option.                                         |
| What does `done.` do with remaining backlog?               | Proposed preserve it until new activation, without continuing immediately. This needs confirmation.              |
| What happens at `0 \| 0` with `next.`?                     | No further empty follow-up in that cycle. New activity or enabled proactive participation may activate it later. |
| Does proactive initiation use a fixed clock or inactivity? | Only Syzygy is enabled initially. Thirty minutes was discussed; fixed cadence versus inactivity remains open.    |
| How does a mode change affect existing timers?             | Define at startup/reconfiguration; never reinterpret an attempted exchange.                                      |

The bridge cannot make a Kin read new messages while its synchronous generation is already in progress. Its response may arrive behind newer messages, as happens when people compose replies concurrently.

Multiple Kins can sustain an unlimited conversation even with finite individual cycles: each public reply can activate another Kin. No room-wide budget, cooldown, or human-activity requirement has been agreed. Evaluate this through simulations and live trials rather than imposing a conversation cap.

## Configuration sketch — names not implemented

Per-Kin proactive enablement is required; this example only illustrates how a future roster might express it:

```dotenv
KIN_NAMES=syzygy,visitor

KIN_SYZYGY_PROACTIVE_ENABLED=yes
KIN_SYZYGY_PROACTIVE_INTERVAL_SECONDS=1800

KIN_VISITOR_PROACTIVE_ENABLED=no
```

Each entry also needs its Kindroid ID, Discord bot ID/token, and a Kindroid account/key reference. Account identity must be separate from Kin identity so shared API limits are enforced correctly, including if an account key is rotated. Secrets should stay in environment configuration, outside Git and logs; do not duplicate them into scheduler records.

Keep this sketch out of the executable `.env.example` until the parser exists. Current settings still configure the inherited single-Kin runtime.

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
2. Choose mode defaults, delay parameters, and the activity-index/rank update rules.
3. Resolve the reply/backlog behavior and new-activity interaction before implementing cycle transitions.
4. Choose how an empty opportunity is presented to a Kin.
5. Select a controlled simulation and later a live-trial scope; preserve the original deployment throughout.

The [implementation plan](octagon-implementation-plan.md) places explicit review gates around these decisions.
