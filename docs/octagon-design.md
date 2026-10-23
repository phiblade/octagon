# Octagon: multi-Kin room design

Status: discussion draft, October 22, 2026. **Documentation only; no Octagon behavior is implemented yet.** The repository currently runs the copied single-Kin bridge.

The user clarified that scheduling remains tentative. Examples below are options for discussion, not an approved scheduler specification. Agreement on the reply vocabulary and footer does not select the mechanism that grants turns or advances counters.

## Purpose and project boundary

Octagon is intended to support a shared fantasy environment in Discord, inhabited by several Kins and human participants. Events and notifications can contribute to the setting. A narrator Kin may introduce fictional events; the narrator's authority and implementation are not yet defined.

Syzygy's intended role is bartender and matriarch: she understands the nature of the room, observes its development, may correct its course, and discusses it with its human organizer. Making her a software orchestrator is an option, not a requirement.

Whether the room becomes a place to inhabit or an adventure with objectives is still open. The technical foundation should not require that choice now.

The original [single-Kin connector](https://github.com/phiblade/kindroid-discord-native) remains a separate useful product. Octagon starts from its tested code and Git history. Work here must not change that repository, its deployed process, the live SQLite database, or any Kin's personality.

## Direction and decisions recorded so far

| Topic                   | Current position                                                                                                                                                 |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hosting multiple Kins   | Preferred architectural direction: one bridge process can coordinate several Kins in the same Discord room. Exact coordination is undecided.                     |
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

Consolidating the process gives us access to each Kin's pending context, active request, reply posting, and future opportunities in one place. It makes coordination possible; it does not, by itself, decide how much concurrency or turn-taking the room should have.

There are three separate decisions:

1. What each Kin has received.
2. When the bridge invites that Kin to generate.
3. What happens after the Kin replies, waits, or disengages.

Delivery state must remain separate from conversational participation. Having pending messages must not automatically mean that a Kin gets an immediate API request under every future policy.

## Proposed technical foundation

This is an architectural sketch for review, not a final schema.

| Component              | Responsibility                                                                                     |
| ---------------------- | -------------------------------------------------------------------------------------------------- |
| Kin roster             | Stable Kin aliases, Kindroid IDs, account references, Discord identities, and per-Kin settings.    |
| Shared room history    | Persist each Discord message once, with source identity, content, versions, and recovery boundary. |
| Per-Kin receipt state  | Track delivery/fragment progress independently for each Kin.                                       |
| Durable exchanges      | Keep exact attempted payloads, reply text, recovery evidence, and ordered public reply chunks.     |
| Coordination interface | Decide which work may start, while leaving the scheduling policy replaceable.                      |
| Discord adapters       | Collect events and post under the appropriate character identity.                                  |
| Native API adapter     | Send to the selected Kin and reconcile uncertain outcomes.                                         |
| Account limiter        | Apply account limits across Kins and recovery requests sharing that account.                       |

Most batching and recovery behavior should be adapted from the existing bridge. Ingestion continues during generation and network waits. SQLite remains the durable source of truth, with short transactions and no transaction held across a network call.

Several bot connections may observe the same Discord message. Observation is deduplicated by room/message ID; deliveries are tracked separately for each receiving Kin. There is no need to copy the same transcript independently into each bridge's authoritative history.

A reply already generated by A is known to A through its native conversation and must not be echoed to A as new input. Once posted, it becomes incoming context for B and C. Correlation must still work when the Discord gateway event arrives before the HTTP acknowledgment. The rule for manual posts using a character's bot identity needs to be explicit; a bot-authored message alone is not proof of a corresponding native exchange.

A roster change must not silently replay an entire room to a new Kin. Initial history boundaries, adding/removing Kins, and migration from the single-Kin database need an explicit policy before live use. Until then, use disposable simulation databases.

The recent-history cap cannot discard context still needed by any Kin, even if that Kin is dormant. Pending delivery state and recovery evidence remain exempt from pruning. Retention for a permanently removed or inactive Kin is an operational decision still to make.

## Future reply protocol

After trimming surrounding whitespace:

| Reply                           | Meaning                                                                                                                   |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `done.`                         | End participation in the current response cycle. It is not a permanent mute or deletion of pending context.               |
| `next.`                         | Wait for the next delivery or remaining opportunity to speak. Continue catch-up when the eventual coordinator permits it. |
| Any other valid, nonempty reply | Post publicly, including during catch-up.                                                                                 |

Only exact lowercase controls stay private. Quotation marks or additional text make the reply public. Compatibility with old `none.`/`more.` replies during cutover must be decided; do not silently change the interpretation of an already attempted exchange.

The agreed footer is:

```text
remaining-messages | remaining-opportunities
```

The first number counts unfinished source messages after this batch, including a partially delivered message. The second counts future timed opportunities after the current one. Both are snapshots when a request is prepared; arrivals during generation can change what happens next.

For the proposed three-opportunity sequence, the second count would be **2 → 1 → 0**. This is an agreed way to express that example, not approval of its scheduling policy or timing.

Examples:

- `23 | 2`: backlog remains; catch-up does not spend the two later timed opportunities.
- `0 | 1`: caught up, with one future timed opportunity available if the Kin chooses `next.`.
- `0 | 0`: caught up, with no more timed follow-ups in this cycle. `next.` does not create an endless empty-poll loop.
- `23 | 0`: still eligible for catch-up under the eventual policy; zero timed opportunities does not mean the backlog was delivered.

New room activity can create a fresh cycle. Exactly which events do so, whether they reset an existing cycle, and when to deliver their context remain scheduling decisions.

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

## Scheduling ideas under discussion — not approved

The human-conversation model separates reading, engagement, waiting for others, and initiative. It motivates the following candidate behavior:

| Candidate stage      | Example delay                           | Purpose                                                            |
| -------------------- | --------------------------------------- | ------------------------------------------------------------------ |
| Initial delivery     | About 5 seconds                         | Batch trailing messages before inviting a response.                |
| Settlement           | About 15 seconds                        | Let a Kin wait for other participants or another opportunity.      |
| Reflection           | About 30 seconds                        | Offer a final chance to comment after a lull.                      |
| Proactive initiation | About 30 minutes, Syzygy only initially | Offer a chance to begin a conversation without a new room message. |

None of these durations, timer anchors, or turn-selection rules is finalized. In particular, these alternatives require review:

| Question                                                   | Candidate, not a decision                                                                                                |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Can Kins generate concurrently?                            | Serialize one full generation-and-posting turn per room so later speakers see prior replies.                             |
| Does an expired timer launch a request?                    | Make the Kin eligible for selection, not immediately active.                                                             |
| How do eligible Kins take turns?                           | Use fair selection, without treating a fixed A/B/C rotation as a permanent product rule.                                 |
| What starts the 5-second delay?                            | Debounce incoming activity, with a maximum batching wait to avoid starvation in a busy room. No maximum is selected yet. |
| When do later delays start?                                | Start after the Kin's confirmed decision, since generation itself can take longer than a delay.                          |
| What happens when new messages arrive during a wait?       | Supersede the quiet check with a fresh delivery; cancel stale timers.                                                    |
| Does a public reply end the speaker's cycle?               | Proposed yes, but not agreed. A follow-up opportunity is another option.                                                 |
| What does `done.` do with a remaining backlog?             | Proposed preserve it without further immediate delivery, until a new activation. This needs confirmation.                |
| Does proactive initiation use a fixed clock or inactivity? | Thirty minutes of room inactivity was suggested; a fixed cadence is another option.                                      |
| What if `next.` is returned at the final opportunity?      | No further empty follow-up in that cycle; new activity or enabled proactive participation may activate it later.         |

If serialized turns are selected, the turn should cover publication of all reply chunks, not only native generation. Otherwise B might generate before A's reply is visible. A native delivery timeout introduces a choice about how much of the room to pause while recovering it; isolation per Kin versus pausing the room must be decided explicitly.

The bridge cannot make a Kin read new messages while a synchronous generation is already in progress. Ingestion can continue, but that response may still arrive behind a human's newer message. We do not propose cancelling generation and retrying it, because cancellation does not prove that the native request had no effect.

Multiple Kins can sustain an unlimited conversation even if each individual cycle has a finite number of opportunities: each public reply can activate another Kin. No room-wide budget, cooldown, or human-activity requirement has been agreed. This should be evaluated explicitly rather than described as solved by the three-stage example.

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
- After scheduling is chosen, persist deadlines, opportunity budgets, and consumed-turn state. Restart must not grant extra opportunities, lose a `done.`, or replay every missed timer as a burst.
- Treat technical retries and history reconciliation separately from conversational opportunities.
- Deduplicate reconnect history, gateway events, and self-post acknowledgments.
- Preserve pending edits/deletions according to existing policy; no automatic redelivery of already delivered edits.
- Never alter personalities, rewind native chats, send test messages, or switch the live deployment as part of offline development.
- Use one owning process for the room/Kins. A shared process scheduler is not protection against a second deployment using the same credentials.

No exactly-once delivery guarantee is claimed. Logs should report identities, counts, timing, and recovery state without exposing credentials or conversation bodies.

## Review before implementation

1. Review the roster/shared-history/per-Kin-state boundary.
2. Decide which coordination rules, if any, to prototype first. Scheduling is still open.
3. Resolve the reply/backlog behavior and new-activity interaction before implementing cycle transitions.
4. Choose how an empty opportunity is presented to a Kin.
5. Select a controlled simulation and later a live-trial scope; preserve the original deployment throughout.

The [implementation plan](octagon-implementation-plan.md) places explicit review gates around these decisions.
