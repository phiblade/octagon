# Octagon implementation and review guide

Status: offline core and real-adapter wiring complete for local testing, October 22, 2026. Work is on `codex/multi-agent-foundation`; `main` remains the copied baseline. The original repository, deployed bridge, live database, and agent personalities have not been changed.

## Review in commit order

1. **Validated roster and curves** — `6c28a0a`: YAML parser, secret references, duplicate identity/unknown-key validation, three independently configurable logarithmic curves, deterministic fuzz and proactive range sampling.
2. **Shared SQLite foundation** — `6b96899`: one room history, per-agent receipt progress, durable queue/cycle revisions, immutable exchanges, fragments, Discord chunk receipts, recovery gates, account reservations, and direct state-machine tests.
3. **Independent delivery loops** — `662321f`: concurrent per-agent fake-ready workers, exact `done.`/`next.` semantics, proactive/reactive coalescing, native/Discord reconciliation, account cooldowns, own-reply correlation, and fault tests. This checkpoint also refines store behavior discovered during integration.
4. **Offline simulation and review docs** — `875e443`: a readable three-agent trace, npm scripts, configuration reference, character instructions, and explicit next-phase boundaries.

The follow-up narrator-role commit makes narrators proactive-only, excludes them from the priority queue, and adds tests for queued context, zero extra turns, and safe role changes on restart.

The per-agent boundary follow-up (`6c6da2f`) adds the `agents` table and additive roster changes. New aliases start after stored room history; existing aliases retain their delivery state. Version-1 Octagon databases upgrade atomically to version 2. Tests cover sparse receipts, pruned history, restart, upgrade rollback, and fake API delivery for a newly joined agent.

The real-adapter follow-up is split into three reviewable checkpoints:

1. **Discord ingestion and posting** — `a8052c0`: a validated client per agent, one shared room reader, paginated recovery with disconnect gates, oldest-first newcomer boundaries, edit/delete intake, and durable per-bot nonce receipts.
2. **Kindroid delivery and recovery** — `f5a45a4`: per-agent native IDs/credentials, shared account quotas and cooldowns, exactly one reservation for the first HTTP request, separately accounted history pages, and persisted reconciliation cursors.
3. **Local runner and operational docs** — this checkpoint: YAML/dotenv loading, credential preflight, `npm start`, startup deadlines, graceful/forced shutdown, mock end-to-end recovery tests, and the local trial guide.

The previous documentation commits record the design discussion. Review the implementation commits individually, or compare the feature branch to `main`. Formatting applies ESLint spacing fixes before Prettier, both through `npm run format` and the installed commit hook. `npm run format:check` verifies both tools agree.

## Reproduce locally

Use Node 22.13 or newer. No credentials, `.env`, Discord bot, Kindroid account, or server connection is needed:

```sh
npm ci
npm run test:octagon
npm run simulate:octagon
npm test
npm run lint
npm run format:check
```

The simulation uses a disposable temporary SQLite database, fake APIs, an accelerated clock, deterministic randomness, and scripted fictional replies. It prints time, agent, delivered message IDs, footer, reply, publication, queue changes, and final pending/cycle state. Its shortened timing values are printed explicitly; they are not production settings.

`npm start` now starts Octagon and makes real calls using your configuration. `npm run check:octagon` validates configuration/credential references without connecting or opening SQLite. Follow the [local testing guide](octagon-local-testing.md) for the live trial; do not use the old single-agent instructions with Octagon. The inherited runner is now `npm run start:native`.

## What the tests establish

- Shared message deduplication and independently frozen versions/fragment offsets.
- Durable per-agent starting boundaries, newcomer backlog exclusion, and transactional version-1 upgrades without resetting existing progress.
- Overlapping generations across agents with one unresolved exchange per agent.
- New events reset debounce; duplicates/edits do not; old outcomes cannot dismiss new activity.
- Three finite timed opportunities; catch-up does not consume them; `next.` at zero stays dormant.
- Exactly-once queue rotation after `done.` or first confirmed public chunk.
- Public replies enter peers' history; nonce-first, HTTP-first, and nonce-less echoes do not create self-dialogue.
- Host-only proactive enablement in the sample, narrator-only proactive invitations with no reactive turns or queue slot, fixed/random range sampling, additive event pushback, restart persistence, and collision coalescing.
- Immutable retry payloads, lost native/Discord acknowledgements, split-post recovery, and conservative blocking for unknown outcomes.
- Local transaction faults before/after commit, ownership guards, and rejection of inherited databases.
- Persisted account quotas/cooldowns, private logs, safe mention allowlists, and source retention for lagging agents.
- Shared Discord ingestion, permission/identity checks, disconnect/reconnect and failed catch-up gates, partial edits/deletes, and actual posting-adapter nonce recovery against mocks.
- Native account routing, exact first-request accounting, persisted paginated recovery, shared provider cooldowns, and history-quota isolation from normal sends.
- Complete runner recovery across lost native and Discord acknowledgements, startup failure/timeout cleanup, in-flight shutdown, and a network-free CLI preflight.

All API tests use fakes or mocks. Existing single-agent tests still run as regressions; no paid generations or real Discord posts were used.

## Review limits and next phase

The real adapters reuse the inherited HTTP behavior through narrow store interfaces. All new network-boundary and complete-runner tests use mock Discord clients and fetch responses. These establish local state transitions and request shapes; they do not establish live provider behavior.

Next work:

1. Run a one-agent local trial, then a second agent, before enabling the host's proactive timer.
2. Verify live error/reconciliation behavior, interrupted generations, and Discord nonce history using controlled tests.
3. Implement cutover from the inherited single-agent database against a backup copy if required, and define removal/reassignment of existing aliases. New aliases already join after stored history; current-room onboarding after an outage should complete backfill before registering them.
4. Add operator commands for blocked-exchange decisions and test backup restoration. The local guide currently supplies read-only inspection queries and conservative recovery guidance.
5. Decide deployment and rollback only after the local trial. The file lock protects one machine; it cannot prevent another host from operating the same remote agent.

Prepared snapshots remain immutable. Pending messages can exceed the recent-history cap, and completed exchange evidence/tombstones currently accumulate. JSON records inside SQLite make this first pass straightforward to inspect; large-room performance and long-term retention have not been benchmarked.

There is no live deployment or merge as part of this checkpoint. A later cutover must stop the old owner, take a consistent backup, install the new protocol instructions, and explicitly address rollback after remote conversations have advanced.
