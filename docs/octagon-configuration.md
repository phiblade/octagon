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
  tiers_seconds:
    initial: [0, 5]
    settlement: [15, 20]
    reflection: [30, 35]
  priority:
    curve:
      type: logarithmic
      shape: 1
    metrics:
      window_seconds: 3600
      weights:
        since_last_public_reply: 1
        recent_public_reply_scarcity: 1
        since_last_opportunity: 1
        recent_opportunity_scarcity: 1
        since_last_priority_advantage: 1
        recent_priority_advantage_scarcity: 1
        pending_direct_mention: 1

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

## Response tiers and logarithmic priority

Proposed interpretation: each response tier defines the fastest and slowest effective delay. Priority maps a Kin into that interval deterministically; this is not the deferred random-only response mode.

For rank `r` among `N` participating Kins, lower bound `L`, upper bound `U`, and configurable positive shape `s`:

```text
priorityFraction = (ln(N / r) / ln(N)) ^ s
discountSeconds = (U - L) * priorityFraction
delaySeconds = U - discountSeconds
```

For `N > 1`, rank 1 receives delay `L`, rank `N` receives delay `U`, and other ranks follow the curve. Equal bounds produce a fixed delay for everyone. With one Kin, use `priorityFraction = 0` and therefore `U`, preserving the earlier no-relative-advantage convention. Clamp floating-point results to `[L, U]`.

At `shape: 1`, this is the normalized logarithmic curve discussed. Increasing shape concentrates discounts near the top; decreasing it spreads more discount to lower ranks. Changing the logarithm's base would not change this normalized ratio, so shape is the useful tuning parameter.

The discount maximum is the tier width `U - L`. This keeps delays inside the configured bounds and avoids unrelated absolute discounts collapsing several leading ranks to zero. This interpretation and the example tier values are proposals for review.

## Activity index

Use a weighted average of normalized conversational metrics, not a single last-spoken or last-prioritized timestamp. Higher scores mean greater priority.

Proposed initial metrics are all reconstructible from durable messages, opportunities, and priority grants:

| Metric                             | Higher priority means                                                                      |
| ---------------------------------- | ------------------------------------------------------------------------------------------ |
| Since last public reply            | Longer since this Kin spoke publicly.                                                      |
| Recent public reply scarcity       | Fewer substantive replies within the configured window.                                    |
| Since last opportunity             | Longer since this Kin received a generation opportunity.                                   |
| Recent opportunity scarcity        | Fewer opportunities within the window, including controls and empty-context opportunities. |
| Since last priority advantage      | Longer since this Kin actually used a discounted opportunity.                              |
| Recent priority advantage scarcity | Less accumulated normalized timing advantage within the window.                            |
| Pending direct mention             | Pending context explicitly mentions this Kin's Discord identity.                           |

Normalize every feature to `0..1`, with higher always meaning greater priority, then compute:

```text
activityPriority = sum(weight * feature) / sum(weight)
```

Proposed normalization: elapsed-time features saturate at the configured window, never-served features start at 1, count/advantage scarcity uses inverse relative counts among the eligible cohort (all equal means equal scores), and a pending direct mention is 0 or 1. Use a stable alias tie-break so restarts are reproducible.

Counts refer to logical opportunities and native replies, not HTTP retries or Discord chunks. Record priority advantage only when an opportunity is actually attempted; a prepared timer cancelled by newer activity must not spend it. Reconciliation must not count the same attempt twice. Use normalized discount fraction rather than raw seconds so long tiers do not dominate the metric.

Do not feed transport retry counts or private credentials into conversational priority. Metric choice, normalization, and initial weights above are implementation proposals; the agreed requirement is a configurable weighted score using the available relevant metrics.

Proposed timing: rank a snapshot of Kins eligible for the same room activation/tier, then persist each assigned rank and delay together. Rank updates affect subsequent opportunities, not already armed timers. This avoids callback order moving the goalposts. Neither ranking nor an API request reserves the room; different Kins may generate concurrently.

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

Proposed lifecycle: sample a period when first enabling a Kin's proactive timer, and sample the next period after a proactive invitation completes. Ordinary reactive replies end their response cycle but do not reset the proactive deadline or erase accumulated pushbacks. If a proactive invitation becomes due while the same Kin is busy, defer/coalesce that invitation rather than issuing a concurrent request or accumulating missed polls. Reconcile an uncertain request before inviting that Kin again. Persist sampled periods, deadlines, and applied event identities so restart does not reroll them. This lifecycle/anchor is a proposal; fixed per-event pushback is agreed.

## Validation and reload

- Require known configuration keys and roles; reject malformed/duplicate roster IDs.
- Quote Discord IDs; do not parse snowflakes as JavaScript numbers.
- Require two finite nonnegative bounds with lower ≤ upper for response tiers; proactive periods must be positive.
- Require a finite positive curve shape, positive metric window, nonnegative weights with positive total weight, and nonnegative event pushback.
- Resolve credential environment references only for enabled/configured accounts and Kins as appropriate; never log their values.
- Apply configuration at startup for the first pass. Define changes to persisted, unattempted timers explicitly; never mutate attempted payloads.
- Preserve shared account limits regardless of priority or role.

The design review still needs to approve the proposed timer anchors, metric details, and tier-bound interpretation before treating this as an executable schema.
