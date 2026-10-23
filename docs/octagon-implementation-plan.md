# Octagon implementation and review guide

Status: first offline implementation complete, October 22, 2026. Work is on `codex/multi-kin-foundation`; `main` remains the copied baseline. The original repository, deployed bridge, live database, and Kin personalities have not been changed.

## Review in commit order

1. **Validated roster and curves** — `6c28a0a`: YAML parser, secret references, duplicate identity/unknown-key validation, three independently configurable logarithmic curves, deterministic fuzz and proactive range sampling.
2. **Shared SQLite foundation** — `6b96899`: one room history, per-Kin receipt progress, durable queue/cycle revisions, immutable exchanges, fragments, Discord chunk receipts, recovery gates, account reservations, and direct state-machine tests.
3. **Independent delivery loops** — `662321f`: concurrent per-Kin fake-ready workers, exact `done.`/`next.` semantics, proactive/reactive coalescing, native/Discord reconciliation, account cooldowns, own-reply correlation, and fault tests. This checkpoint also refines store behavior discovered during integration.
4. **Offline simulation and review docs** — this checkpoint: a readable three-Kin trace, npm scripts, configuration reference, character instructions, and explicit next-phase boundaries.

The follow-up narrator-role commit makes narrators proactive-only, excludes them from the priority queue, and adds tests for queued context, zero extra turns, and safe role changes on restart.

The per-Kin boundary follow-up adds the `kins` table and additive roster changes. New aliases start after stored room history; existing aliases retain their delivery state. Version-1 Octagon databases upgrade atomically to version 2. Tests cover sparse receipts, pruned history, restart, upgrade rollback, and fake API delivery for a newly joined Kin.

The previous documentation commits record the design discussion. Review the implementation commits individually, or compare the feature branch to `main`. Prettier runs before each commit through both an explicit format pass and the installed hook.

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

The simulation uses a disposable temporary SQLite database, fake APIs, an accelerated clock, deterministic randomness, and scripted fictional replies. It prints time, Kin, delivered message IDs, footer, reply, publication, queue changes, and final pending/cycle state. Its shortened timing values are printed explicitly; they are not production settings.

`npm start` still starts the inherited single-Kin bridge. There is deliberately no live Octagon entrypoint in this first pass.

## What the tests establish

- Shared message deduplication and independently frozen versions/fragment offsets.
- Durable per-Kin starting boundaries, newcomer backlog exclusion, and transactional version-1 upgrades without resetting existing progress.
- Overlapping generations across Kins with one unresolved exchange per Kin.
- New events reset debounce; duplicates/edits do not; old outcomes cannot dismiss new activity.
- Three finite timed opportunities; catch-up does not consume them; `next.` at zero stays dormant.
- Exactly-once queue rotation after `done.` or first confirmed public chunk.
- Public replies enter peers' history; nonce-first, HTTP-first, and nonce-less echoes do not create self-dialogue.
- Host-only proactive enablement in the sample, narrator-only proactive invitations with no reactive turns or queue slot, fixed/random range sampling, additive event pushback, restart persistence, and collision coalescing.
- Immutable retry payloads, lost native/Discord acknowledgements, split-post recovery, and conservative blocking for unknown outcomes.
- Local transaction faults before/after commit, ownership guards, and rejection of inherited databases.
- Persisted account quotas/cooldowns, private logs, safe mention allowlists, and source retention for lagging Kins.

All API tests use fakes or mocks. Existing single-Kin tests still run as regressions; no paid generations or real Discord posts were used.

## Review limits and next phase

The first pass is an offline core. Its narrow adapter interfaces consume normalized messages and return native replies or Discord receipts. The inherited real adapters are not yet multi-Kin adapters and must not be connected unchanged: their account limiter is coupled to the old store, and history pagination needs per-request accounting in the new one.

Next work, after reviewing the simulation:

1. Add real Discord identity validation, shared room ingestion/backfill, and per-character posting. Exercise disconnects while catch-up is running.
2. Adapt native transport/history pagination to the shared account limiter and confirm real error/reconciliation behavior with explicit live-test authorization.
3. Implement cutover from the inherited single-Kin database against a backup copy, and define removal/reassignment of existing aliases. New aliases already join after stored history; current-room onboarding after an outage should complete backfill before registering them.
4. Provide blocked-exchange inspection/recovery tooling, database maintenance/backup guidance, and shutdown/network timeout handling for the live runner.
5. Run a one-Kin trial, then a second Kin, before enabling the host's proactive timer.

Prepared snapshots remain immutable. Pending messages can exceed the recent-history cap, and completed exchange evidence/tombstones currently accumulate. JSON records inside SQLite make this first pass straightforward to inspect; large-room performance and long-term retention have not been benchmarked.

There is no live deployment or merge as part of this checkpoint. A later cutover must stop the old owner, take a consistent backup, install the new protocol instructions, and explicitly address rollback after remote conversations have advanced.
