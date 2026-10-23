# Octagon implementation and review plan

Status: documentation draft, October 22, 2026. Only this documentation phase is authorized now. **First-pass scope: queue-based response cycles and shared proactive machinery, initially enabled only for the host.** Random-only response mode and metric-based priority are deferred. Kins never wait for another Kin's generation/posting. Review the proposed configuration and remaining lifecycle details before coding.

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

- Fantasy-room purpose and distinct host/narrator roles.
- Shared room history with per-Kin delivery tracking.
- Future `done.` / `next.` controls and two-number footer.
- A persistent all-Kin queue, rotating after public speech or `done.`.
- Three nearby logarithmic response curves with independently configurable parameters and fuzz.
- Shared proactive ranges in seconds and additive per-event pushback.
- YAML configuration with environment references for secrets.
- Open questions, migration constraints, and verification goals.

Keep inherited runtime documentation accessible and clearly labeled. Do not change source code, tests, dependencies, executable environment settings, or live behavior.

Review result: approve or revise the design before starting implementation.

## Phase 2 — Roster and configuration

After design approval, implement the [YAML configuration proposal](octagon-configuration.md): roster aliases, individual Kindroid/Discord identities, account references, host/narrator/participant roles, and per-Kin proactive enablement. Include the initial queue seed, three response curves with base/discount/shape/fuzz settings, proactive period ranges, and event pushbacks. Do not add the deferred metric/weight configuration. Only the host is initially enabled for proactive participation.

Reject duplicate identities or incomplete credentials. Keep secrets out of durable scheduling state and logs. Preserve a clear single-Kin configuration path or document an explicit transition; do not silently reinterpret a deployed `.env`.

Tests should cover invalid/duplicate entries, account sharing, per-Kin enablement, seconds-based ranges, equal-bound fixed periods, negative/reversed proactive bounds, invalid curve parameters or queue IDs, and missing secret references. Preserve the original runtime while the offline implementation is reviewed.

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

## Phase 4 — Priority response cycles and proactive machinery

Before implementing this phase, finalize:

- Initial parameters for the three nearby curves and their fuzz.
- Exactly-once queue rotation on speech or `done.`, and confirmation timing for split/recovered replies.
- Persistence/coalescing for the agreed event-reset initial countdown and post-`next.` follow-up anchors.
- Backlog and new-activity handling after a cycle ends; substantive speech is agreed to end its cycle.
- Quiet/proactive payload format, proactive range sampling/rearm anchors, and event eligibility for additive pushback.

Implement one independent per-Kin cycle using the persistent queue and three configurable fuzzy logarithmic delay curves. Move a Kin to the bottom after public speech or `done.`; `next.` preserves its slot. The queue computes ranks only and never waits for another Kin's generation or posting. Add the shared proactive engine with per-Kin fixed/random period ranges and per-event deadline pushback; enable only the host in the initial sample configuration. Defer random-only response mode.

Retain serialization within each Kin's own exchange/recovery path and shared account rate limits. Use an injected clock, deterministic random source, and fake APIs; no real waiting or paid generations in tests.

Candidate scenario coverage, once applicable:

| Scenario                            | What the simulation should reveal                                                                                                   |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| E arrives for A/B/C                 | Independent deadlines, overlapping requests, and exactly what context each receives.                                                |
| Proactive ranges                    | Equal endpoints give fixed periods; unequal endpoints sample within bounds; restart preserves samples.                              |
| Three fuzzy curves                  | N=1, larger rooms, configurable shapes, ± fuzz, and zero clamping work; restart preserves draws.                                    |
| Queue rotation                      | Speech and `done.` move only that Kin to the bottom; `next.` does not. Duplicates, split posts, and recovery never rotate twice.    |
| One Kin's request/post is uncertain | That Kin reconciles its own work while other Kins continue.                                                                         |
| New channel events                  | Each new event resets initial countdowns; duplicates do not. In-flight results cannot cancel newer activations.                     |
| Kin replies `next.` with backlog    | Catch-up progress without spending timed follow-ups.                                                                                |
| Kin replies `next.` when caught up  | The approved transition and footer opportunity count.                                                                               |
| Kin replies `done.`                 | No stale follow-up, while pending input is preserved under the selected policy.                                                     |
| Kin posts substantive speech        | Publication and other Kins' activation follow the selected rules.                                                                   |
| Quiet opportunity has no messages   | The request is well formed and recoverable despite zero message members.                                                            |
| Event and timer coincide            | No duplicate invitation or stale timer callback.                                                                                    |
| Restarts around every transition    | Deadlines/budgets survive without extra turns or lost replies.                                                                      |
| Host-only proactive trial           | Narrator shares the same configurable mechanism but remains inactive until enabled; other Kins never initiate from disabled timers. |
| Event pushback                      | Distinct eligible events add one increment each; duplicate gateways/recovery do not multiply it.                                    |
| Proactive/reactive collision        | One Kin never makes concurrent requests to itself; missed polls coalesce under the approved lifecycle.                              |
| All Kins keep talking               | The simulation exposes sustained automated conversation; it does not assume finite cycles solve it.                                 |
| Shared account throttles            | Technical delays do not spend conversational opportunities; priority cannot bypass account limits.                                  |

Include a readable trace showing event time, Kin, delivered message IDs, footer counts, reply/control, and resulting state. Fake content is fine in these review artifacts; production logs remain content-free by default.

Review result: evaluate conversational behavior and reliability before live adapter work.

## Phase 5 — Real adapters and controlled trial

Adapt runtime wiring for the approved multi-Kin architecture. Start with one Kin, then a second in a controlled trial. Enable the host's proactive behavior after reviewing the offline cycle simulations. Narrator configuration uses the same machinery but a live narrator is outside the first host-only trial.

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
