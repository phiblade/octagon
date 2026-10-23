# Octagon implementation and review plan

Status: documentation draft, October 22, 2026. Only this documentation phase is authorized now. **The two response-cycle modes are agreed: randomized delays and priority-based delay discounts, with no waiting between Kins.** Exact timing parameters, the activity index, and cycle edge cases still need review.

The [design discussion](octagon-design.md) records the intended setting, agreed protocol changes, architectural direction, and unresolved choices.

## Repository and review workflow

- Work only in Octagon on `codex/multi-kin-foundation`.
- Keep `main` at the copied baseline until the user approves a merge.
- Preserve the original single-Kin repository and running cloud bridge.
- Use small commits, with implementation tests in the same commit as the behavior they verify.
- Run Prettier before every commit, plus build/lint and relevant tests for code changes.
- Push reviewable checkpoints to the feature branch. A pushed commit is not approval to deploy it.
- No real Discord/Kindroid requests, personality changes, or database cutover during the offline phases.

The following phases describe possible later work. The exact commit boundaries can change when the design is approved.

## Phase 1 — Documentation for review (this change)

Record:

- Fantasy-room purpose and Syzygy's intended role.
- Shared room history with per-Kin delivery tracking.
- Future `done.` / `next.` controls and two-number footer.
- Independent response cycles and both timing modes, with undecided parameters marked explicitly.
- Open questions, migration constraints, and verification goals.

Keep inherited runtime documentation accessible and clearly labeled. Do not change source code, tests, dependencies, executable environment settings, or live behavior.

Review result: approve or revise the design before starting implementation.

## Phase 2 — Roster and configuration

After design approval, introduce a validated roster with stable aliases, individual Kindroid/Discord identities, account references, and per-Kin proactive enablement. Defaults should not unexpectedly initiate conversations.

Reject duplicate identities or incomplete credentials. Keep secrets out of durable scheduling state and logs. Preserve a clear single-Kin configuration path or document an explicit transition; do not silently reinterpret a deployed `.env`.

Tests should cover invalid/duplicate entries, account sharing, and per-Kin enablement. Mode configuration must distinguish selected parameters from the documentation's illustrative ranges.

Review result: the roster is understandable and can represent the intended initial characters.

## Phase 3 — Shared durable history and independent deliveries

Separate room messages from each Kin's delivery progress. Adapt immutable batch snapshots, fragment tracking, nonce receipts, and persistent replies without weakening recovery.

Use disposable database fixtures and fake transports. Verify:

- Multiple observations create one shared message and independent receipt progress.
- A's own native reply is known to A and pending for B/C once publicly posted.
- A slow, dormant, or failed Kin does not lose needed history through pruning.
- Attempted payloads remain immutable across edits, restarts, and format changes.
- Uncertain sends and public chunks retain their existing conservative recovery behavior.
- New arrivals during an in-flight request are not accidentally marked delivered or dismissed by its result.

Plan migration against a backup copy of a quiescent baseline database. Preserve IDs, boundaries, fragment offsets, completed work, and unresolved operations. Old attempted exchanges must retain old protocol semantics; a migration must not reinterpret a pending `none.` as new public speech. The active server database is never an implicit migration target.

Review result: durable multi-Kin state works independently of response-cycle timing.

## Phase 4 — Response cycles and timing modes

Before implementing this phase, finalize:

- Base delays/ranges, random sampling, and the initial mode.
- Activity-index formula, priority updates/ties, and whether rank changes alter pending timers.
- Initial batching behavior, timer anchors, and new-activity reset/coalescing.
- Effect of substantive speech and `done.` with backlog.
- Quiet/proactive payload format and proactive clock semantics.

Implement one per-Kin cycle with selectable randomized and coordinated timing modes. Coordinated mode discounts rank 1 by 10 seconds and rank 2 by 5 seconds, clamping at zero; other ranks use the base delay. The queue computes ranks only. Neither mode waits for another Kin's response or public posting.

Retain serialization within each Kin's own exchange/recovery path and shared account rate limits. Use an injected clock, deterministic random source, and fake APIs; no real waiting or paid generations in tests.

Candidate scenario coverage, once applicable:

| Scenario                            | What the simulation should reveal                                                                   |
| ----------------------------------- | --------------------------------------------------------------------------------------------------- |
| E arrives for A/B/C                 | Independent deadlines, overlapping requests, and exactly what context each receives.                |
| Randomized mode                     | Reproducible samples stay inside each configured range; response latency does not block other Kins. |
| Coordinated mode                    | Ranks 1/2/3 receive 10/5/0-second discounts, clamp correctly, and never serialize the room.         |
| Rank or mode changes                | Pending timers follow the chosen update policy; no duplicate or silently lost opportunity.          |
| One Kin's request/post is uncertain | That Kin reconciles its own work while other Kins continue.                                         |
| Messages arrive during a generation | Whether the next turn sees them and no activation is lost.                                          |
| Kin replies `next.` with backlog    | Catch-up progress without spending timed follow-ups.                                                |
| Kin replies `next.` when caught up  | The approved transition and footer opportunity count.                                               |
| Kin replies `done.`                 | No stale follow-up, while pending input is preserved under the selected policy.                     |
| Kin posts substantive speech        | Publication and other Kins' activation follow the selected rules.                                   |
| Quiet opportunity has no messages   | The request is well formed and recoverable despite zero message members.                            |
| Event and timer coincide            | No duplicate invitation or stale timer callback.                                                    |
| Restarts around every transition    | Deadlines/budgets survive without extra turns or lost replies.                                      |
| Proactive enablement only on Syzygy | Disabled Kins never initiate solely from a proactive timer.                                         |
| All Kins keep talking               | The simulation exposes sustained automated conversation; it does not assume finite cycles solve it. |
| Shared account throttles            | Technical delays do not spend conversational opportunities; priority cannot bypass account limits.  |

Include a readable trace showing event time, Kin, delivered message IDs, footer counts, reply/control, and resulting state. Fake content is fine in these review artifacts; production logs remain content-free by default.

Review result: evaluate conversational behavior and reliability before live adapter work.

## Phase 5 — Real adapters and controlled trial

Adapt runtime wiring for the approved multi-Kin architecture. Start with one Kin, then a second in a controlled trial. Enable proactive behavior only after the reactive flow is reviewed.

Before a cutover:

- Decide history boundaries for the existing and new Kins.
- Stop the prior owner and take a consistent SQLite backup.
- Verify migration on a copy and agree on rollback implications; restoring old state after new remote exchanges is not automatically safe.
- Install the approved protocol instructions manually.
- Verify each character's Discord identity and permissions.
- Test restart and interrupted delivery behavior under an explicit live-test plan.

The original single-Kin service remains separate. This phase requires explicit authorization to use live credentials and move the conversation.

## Expected review package

Each implementation checkpoint should explain what changed, which tests ran, what remains undecided, and what has not been exercised live. The documentation checkpoint needs formatting/link checks only; it does not warrant new runtime tests.

This documentation records the response-cycle direction; it does not authorize implementation, a multi-Kin launch, a narrator controller, or a hosting change.
