# Octagon configuration proposal

Status: documentation only, October 22, 2026. These settings are not read by the current code. The inherited `.env.example` still describes the single-Kin baseline.

Use YAML for the roster, roles, and timing parameters, with credentials referenced by environment-variable name. This avoids a growing collection of indexed environment variables while keeping secrets outside tracked files. Proposed entry point: `OCTAGON_CONFIG=octagon.yaml`. Runtime implementation and a YAML dependency belong to a later commit.

## Example

All timing ranges are **seconds**. The numbers below are proposed starting values, not approved production defaults.

```yaml
version: 1

room:
  discord_channel_id: '123456789012345678'

database_path: data/octagon.sqlite

accounts:
  primary:
    api_key_env: KINDROID_API_KEY

response:
  queue:
    initial_order: [syzygy]
  curves:
    initial:
      base_seconds: 10
      max_discount_seconds: 5
      shape: 1
      fuzz_seconds: 1
    settlement:
      base_seconds: 12
      max_discount_seconds: 5
      shape: 1
      fuzz_seconds: 1
    reflection:
      base_seconds: 14
      max_discount_seconds: 5
      shape: 1
      fuzz_seconds: 1

kins:
  syzygy:
    role: host
    kindroid_id: your_syzygy_kin_id
    account: primary
    discord_bot_id: '234567890123456789'
    discord_bot_token_env: SYZYGY_DISCORD_BOT_TOKEN
    proactive:
      enabled: true
      period_seconds: [1800, 1800]
      event_pushback_seconds: 30
```

Only the host is enabled for proactive participation in the initial configuration. The name `syzygy` is a stable roster alias, not a special case in code.

A future narrator entry uses the same proactive settings, for example:

```yaml
role: narrator
proactive:
  enabled: true
  period_seconds: [900, 1800]
  event_pushback_seconds: 30
```

That is an illustrative fragment, not an instruction to provision or enable another Kin during the host-only trial. A normal character uses `role: participant` and `proactive.enabled: false`. Host and narrator are roles, not automatic enablement flags.

## Persistent Kin queue

Keep one ordered list of stable roster IDs, such as `[host, visitor_a, visitor_b]`. These are configuration keys mapped to native Kin IDs and Discord bot IDs, not display names. The queue contains all configured Kins, including those currently dormant; it ranks delay discounts and never blocks concurrent generation.

The rotation rule is:

- On a substantive public reply, move its Kin to the bottom.
- On a confirmed `done.` control reply, move its Kin to the bottom.
- On `next.`, leave its position unchanged.
- A timeout, retry, or API error does not rotate the queue.

For example, `[A, B, C]` becomes `[B, C, A]` after A speaks or says `done.`. Relative order among all other Kins is preserved. Moving an already-last Kin to the bottom changes nothing.

Persist queue order and the rotation receipt atomically so restart cannot undo or repeat the move. A long reply split across several Discord messages rotates once per native reply, not once per chunk. Proposed speech confirmation point: the first confirmed public chunk, since that is when the Kin first speaks. Recovered acknowledgments must recognize the same logical rotation. For `done.`, rotate when the native exchange is confirmed.

`initial_order` seeds a new database only and must list each roster ID exactly once. Restart restores the durable order, not the YAML seed. Roster additions/removals need explicit reconciliation; do not reset everyone else's queue position as a side effect.

A confirmed `done.` ends the current response cycle as well as yielding queue position. New room activity can later activate the Kin again. Queue position changes timing, not whether that new invitation exists; this is not a persistent opt-out or a promise that a quiet Kin is never prompted again.

The weighted activity-index proposal is deferred. Do not implement metric collection, normalization, weights, direct-mention scoring, or automatic priority decay for this first pass.

## Three fuzzy logarithmic curves

There are three independently configured curves: initial delivery, settlement, and reflection. They use the same queue position but can have different parameters. The previous tier-bound scheme is removed; there are no separate lower/upper response-delay ranges.

For queue position `r` among all `N` roster entries, curve shape `s`, base delay `B`, maximum discount `D`, and fuzz magnitude `F`:

```text
positionFraction = (ln(N / r) / ln(N)) ^ s
discountSeconds = D * positionFraction
delaySeconds = max(0, B - discountSeconds + uniform(-F, +F))
```

For `N > 1`, the first position gets maximum nominal discount and the last gets none. With one Kin, use `positionFraction = 0`, preserving the no-relative-advantage convention. Shape must be positive. Increasing it concentrates discounts nearer the front; decreasing it spreads discounts farther down the queue.

Fuzz is additive in seconds, sampled once when arming an opportunity. Persist the sample and deadline. A duplicate event or restart must not redraw; a genuine new event that resets the initial countdown creates a new timer/sample. Fuzz may change the actual start order, which is intentional. There is no wait for another Kin to finish.

Start with the three curves close together. The YAML uses example bases of 10/12/14 seconds, identical 5-second maximum discounts, shape 1, and ±1 second fuzz. These are reviewable starting values, not finalized timings. Both curve parameters and fuzz are configurable separately per phase.

Proposed queue-update handling: use the queue order at timer creation. Rotation affects newly created/reset timers, not timers already armed solely because a different Kin returned a private control. A public reply is itself new channel activity and therefore resets initial timers using the updated queue. This prevents one Kin's private `done.` from continually shifting an already running countdown.

## Response timer anchors

A new qualifying channel event resets the initial-delivery countdown; trailing messages are batched until that countdown expires. Other Kins' public replies are channel activity too. A Kin's own native reply is already known to it and does not create a new self-response cycle.

If new activity arrives during an existing quiet wait, replace/coalesce that wait with the new initial-delivery cycle. If it arrives during generation, save it and track a newer activation; the older result must not cancel that newer work. Maintain at most one unresolved exchange per Kin.

Later response delays start after the confirmed `next.` reply, with catch-up deliveries not spending timed follow-up opportunities. A normal public reply or `done.` ends that cycle; `next.` continues to the next delivery or remaining opportunity. Once public activity stops, outstanding cycles finish through speech, `done.`, or exhausted opportunities, unless separately enabled proactive activity restarts conversation.

There is no maximum debounce wait in the agreed first pass: continuous public activity can keep resetting an initial countdown. Do not add a starvation cap or a room-wide conversation limit without a later decision.

## Shared proactive machinery

Both host and narrator use the same durable timer mechanism. The role determines the purpose of the opportunity:

- Host: offer a conversation opening.
- Narrator: offer a fictional event to post into the room.
- Participant: normally reactive; proactive enablement remains an explicit per-Kin setting.

The Kin still decides whether to post. Roles do not rewrite personalities or grant authority over another Kin's response cycle. A narrator does not require a separate event engine for the first pass.

Equal range bounds select a fixed period. Unequal bounds select a random period within the range. For example, `[1800, 1800]` is 30 minutes, `[900, 1800]` is 15–30 minutes, and `[1200, 2400]` is 20–40 minutes. `[30, 30]` means 30 seconds.

The agreed new-activity behavior is to **push the existing proactive deadline out by a fixed amount per event**, not resample or restart a whole period. Proposed arithmetic:

```text
proactiveDueAt = max(proactiveDueAt, eventObservedAt) + eventPushbackSeconds
```

For a future deadline, ten qualifying events add ten increments. An overdue deadline first moves to the event's observed time, so the increment still creates a delay. A busy room can defer initiation indefinitely; no maximum deferral has been requested.

Proposed qualifying event: each newly persisted public message in the configured room, including human, Kin, and other-bot messages, text/embed notifications, and future narrator posts. This includes the host's own public replies. Deduplicate first, so receiving the same event on several bot connections or as an HTTP posting receipt does not multiply pushback. Edits/deletions do not generate proactive pushback in the proposed first pass.

On recovery, never add pushback repeatedly for messages already observed. Define historical recovery handling explicitly in the implementation: the proposal is to apply each newly discovered message once using its original timestamp, then coalesce overdue initiation into at most one opportunity after recovery. No burst of missed proactive polls.

Sample a period when first enabling a Kin's proactive timer, and sample the next period after a proactive invitation completes, as agreed. Ordinary reactive replies end their response cycle but do not reset the proactive deadline or erase accumulated pushbacks. If a proactive invitation becomes due while the same Kin is busy, defer/coalesce that invitation rather than issuing a concurrent request or accumulating missed polls. Reconcile an uncertain request before inviting that Kin again. Persist sampled periods, deadlines, and applied event identities so restart does not reroll them. The rearm anchor and fixed per-event pushback are agreed; detailed event eligibility, overdue arithmetic, and coalescing behavior above remain implementation proposals.

## Validation and reload

- Require known configuration keys and roles; reject malformed/duplicate roster IDs.
- Quote Discord IDs; do not parse snowflakes as JavaScript numbers.
- Require two finite positive proactive period bounds with lower ≤ upper.
- Require finite nonnegative curve bases, maximum discounts, fuzz, and event pushback; each curve shape must be positive.
- Require the initial queue seed to contain every roster ID exactly once.
- Resolve credential environment references only for enabled/configured accounts and Kins as appropriate; never log their values.
- Apply configuration at startup for the first pass. Define changes to persisted, unattempted timers explicitly; never mutate attempted payloads.
- Preserve shared account limits regardless of priority or role.

The main queue and response rules are agreed. The YAML names, example numerical values, rotation confirmation point, and fine-grained event/recovery mechanics are proposals for implementation review. This document does not itself implement the schema.
