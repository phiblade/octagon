# Octagon local testing and recovery

Status: real adapters are wired and exercised with mocked Discord/HTTP responses. No live Octagon calls or deployment have been performed as part of this implementation.

## Prepare a local trial

1. Copy `octagon.example.yaml` to the ignored `octagon.yaml`. Replace the sample channel/bot IDs and agent target. Use one agent initially and set its `proactive.enabled` to `false` for the first conversational test. For OpenAI use an API model ID, not a ChatGPT custom GPT name; add an existing `conv_...` ID when provider-side continuity is required.
2. Add the referenced provider API key and bot token to `.env`, following `.env.example`. Do not overwrite an existing credential file. Agents sharing a provider credential must share an account alias; a duplicate key under different aliases is rejected to protect account-wide policy.
3. Enable Message Content Intent in the Discord Developer Portal. Each bot needs access to the configured guild channel/thread, history access, and permission to post. The first alias in YAML is the shared gateway/history reader. There is no automatic reader failover.
4. Give the agent the [Octagon instructions](octagon-agent-instructions.md). The previous `none.`/`more.` controls are public text in Octagon. Stop any other connector using this agent/bot before starting the trial.
5. Run `npm run check:octagon`. This checks YAML and credential references only; it does not create the database or contact providers. Then run `npm start` when ready to make real calls and posts.

The YAML is loaded once at startup. Set `OCTAGON_CONFIG=/path/to/room.yaml` or `OCTAGON_ENV_FILE=/path/to/credentials.env` in the shell to select different files. Database paths resolve relative to the YAML, so launching from another working directory does not silently create a second database. Shell environment values take precedence over dotenv values.

Use a new Octagon database for the trial. The inherited single-agent database is rejected; no migration or automatic chat reset is performed. A fresh database waits for the first new eligible gateway message rather than delivering the whole historical channel. Existing Octagon databases resume their pending work.

## Check the behavior

- Send one ordinary message in the room, without mentioning the bot. Confirm the initial delay, one provider delivery, and the response/control outcome. Unlisted DMs and rooms should do nothing. For enabled chats, follow the [multi-chat checks](octagon-conversations.md).
- Send several trailing messages. They should restart the initial countdown and arrive together. Verify `next.` with no pending messages produces settlement/reflection opportunities, then stops at zero. `done.` ends the cycle; other valid text posts publicly.
- Stop with Ctrl-C and restart. The first delivery should not repeat; a message sent while the bridge was stopped should arrive through backfill. Completed history may be fetched again but is deduplicated.
- Add a second agent with its own bot token/IDs and an entry in `response.queue.initial_order`. New aliases append to the saved queue and start after locally stored history. Finish catch-up with the existing roster before adding one if the bridge has been offline for a long time. Confirm each agent speaks through the correct bot and sees the other's public replies once.
- Enable the host's proactive timer after reviewing the first interactions. Restore the intended period range and response curves; the offline simulation's short timings are separate from the sample YAML.

In rooms, narrators are proactive-only, even when mentioned; allowlisted DMs are conversational. A disabled narrator accumulates context without making requests; enabling it later retains that backlog.

## Logs

Logs identify the roster alias, provider, and operation without printing credentials or conversation text. Key events include `discord_ready`, `backfill`, `ingested`, `edited`, `deleted`, `agent_send`, `agent_reconcile`, `agent_confirmed`, and `discord_confirmed`.

Ingestion reports shared `cached` messages and summed `pending_deliveries` across agents. A send reports the agent's `pending` count, message fragments in that batch, payload characters, and remaining timed opportunities. During catch-up, a new agent's boundary/receipts are finalized oldest-first at completion, so pending counts can increase when the recovery gate opens.

`prepared` after a rejection means the exact payload will retry. `uncertain` means the remote outcome is unknown and must be reconciled. `blocked` means automatic recovery has stopped for that exchange. `fatal` or `discord_fatal` stops the runner after a local state or required Discord configuration failure. Transient connection/history errors retry with content-free diagnostics. A reader disconnect gates new native work; a disconnected non-reader pauses only its own agent.

## Shutdown and uncertain outcomes

Ctrl-C/SIGTERM abort native HTTP requests, cancel future response/proactive timers, destroy Discord clients, wait for current handlers, and close SQLite. The default shutdown grace period is 30 seconds. Forced termination can leave an operation marked in flight; restart converts it to uncertain and reconciles it. Native request and Discord readiness timeouts are configurable under `runtime`.

Kindroid reconciliation matches the exact saved batch payload and its immediately following reply from the expected agent. Scan cursors persist per batch; every history page consumes the shared account quota. The daily history allowance does not block ordinary sends. OpenAI cannot recover a response whose POST acknowledgement was lost before its response ID arrived; Octagon never resends that uncertain turn automatically. Discord recovery requires a saved receipt or an exact nonce/author/content match; it never resends because a history search found nothing. Discord's nonce enforcement is time-limited, so a missing receipt can require operator review.

For a blocked exchange, stop the bridge and preserve the database before making decisions. A read-only inspection of the current JSON-backed schema can list unfinished operations without displaying their contents:

```sql
SELECT id,
       json_extract(data, '$.bridge_id') AS agent,
       json_extract(data, '$.state') AS state,
       json_extract(data, '$.error') AS error
FROM batches WHERE json_extract(data, '$.complete') = 0;

SELECT id,
       json_extract(data, '$.batch_id') AS batch_id,
       json_extract(data, '$.position') AS position,
       json_extract(data, '$.state') AS state
FROM chunks WHERE json_extract(data, '$.state') != 'confirmed';
```

There is no automatic "assume failed and resend" or manual-resolution command in this pass. Compare the remote Kindroid/Discord conversation with the saved operation before deciding how to repair it. Do not delete a blocked batch or change it to prepared merely to resume traffic: the remote service may already have accepted it.

## Deployment boundary

Keep one process per SQLite file and one owner of each agent's native conversation. The local file lock cannot stop another machine from operating the same agent. Use a persistent local disk and SQLite-aware backups or a coordinated snapshot; copying only the main database file while WAL writes are active is insufficient.

Live interrupted-generation recovery, real nonce-history behavior, provider error details, and operational backup restoration still need local verification. Migration from the inherited database, deployment changes, and removal/reassignment of existing roster identities remain separate work.
