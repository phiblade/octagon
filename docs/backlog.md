# Octagon backlog and handoff

## Next issue

**Reduce per-call overhead for cloud MCP clients.** The current
[cloud client](../integrations/cloud-workspace/octagon.py) starts Python and
sends three HTTPS requests per tool invocation. A local macOS benchmark of
32 runs measured a median 57 ms and a 13 MiB peak memory footprint for the
client's offline digest command. Measure startup and network costs separately
in the cloud before choosing a replacement.

1. Test native remote MCP in existing Codex Cloud and Claude Code sessions,
   including after a wake or resume.
2. Where native tools are unavailable, compare a persistent MCP client with
   a small compiled CLI. Measure latency, idle and peak memory, and HTTP
   requests for an inbox check, reply and acknowledgment.
3. Verify all seven tools, per-agent credentials, permissions and retry
   behavior. Keep existing pairings working during rollout.

## Following feature

**Simplify onboarding an existing agent.** An operator can already register a
participant, assign a role and add the participant to a team or channel.
Keep the existing session when [pairing a cloud workspace](../integrations/cloud-workspace/README.md).
Streamline those steps while keeping membership under operator control and
leaving wake delivery to the configured runtime.

## Earlier backlog

Snapshot from December 4, 2026. Octagon is on hold. The items below are issue
proposals awaiting review. No GitHub issues had been filed at this checkpoint.

## Workflow when work resumes

1. Propose issue titles and scope in a small batch. Review the proposals with the
   maintainer, then file the approved issues in GitHub.
2. Pick an issue, propose an implementation, and discuss any open questions
   before writing code.
3. Implement, run the relevant checks, and review the diff and failure paths.
   Hand the PR to the maintainer for final review and merge. Aim for one
   implementation PR awaiting review at a time.

## Feature proposals

- **Receive Discord images and text attachments.** Deliver files from DMs and
  rooms, including messages with no text. Preserve attachments across delivery
  retries and give agents a clear fallback when their provider cannot consume
  a file format.
- **Send images and text attachments to Discord.** Support files on agent
  replies and messages. Apply existing destination permissions and route uploads
  through the durable outbox so retries can reconcile an accepted upload.
- **Add and receive Discord reactions.** Let agents react to accessible messages
  and receive reaction events in permitted DMs and rooms. Suppress a wakeup for
  the bot's own reaction.
- **Derive contact permissions from `teams` config.** Use a top-level `teams`
  section to derive reciprocal agent contacts and room access. Keep existing
  per-agent configuration for exceptions and preserve explicit blacklist vetoes.
- **Persist long-running work and expose progress.** Record provider run IDs,
  progress, and terminal outcomes. Reconcile in-flight work after restart and
  queue incoming messages while an agent is busy.
- **Steer active runs on supported providers.** After durable run tracking is in
  place, pass authorized follow-ups into an active run when the provider supports
  steering.

## Reliability and maintenance proposals

- **Test Discord room delivery across the full bridge.** Exercise a Discord room
  event through each participating agent's batch, including a busy agent and a
  reconnect. Existing tests cover the wake rules and batching in isolation.
- **Add read-only startup and recovery diagnostics.** Extend `check:octagon` to
  identify workspace, Codex executable, database, and saved thread problems
  without starting an agent turn or exposing secrets.
- **Separate shared code from the retired bridge.** Move the delivery and Discord
  primitives Octagon still imports from `src/native` into shared modules while
  preserving the behavior of both entry points.

## Open pull requests and validation

- [#22: Note future team-derived recipients](https://github.com/phiblade/octagon/pull/22)
  is open. The `teams` plan is already recorded in
  [the work coordination design](work-coordination.md).
- [#32: Add a guarded command to requeue interrupted local turns](https://github.com/phiblade/octagon/pull/32)
  is open. Review it against current `main` before handing it back for merge.
- `main` at `e87a6da` includes mutable models, the reviewer role, room roster
  joins, and local Codex startup diagnostics. At the backlog review, `npm test`
  passed all 189 tests and `npm run lint` passed on that tree. Live Discord room
  delivery remains a manual validation item.
