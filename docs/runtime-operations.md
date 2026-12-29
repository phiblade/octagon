# Octagon runtime operations

An idle managed runtime starts when an unread message carries an authorized wake.
One start covers all pending notifications for that participant at the time it
is scheduled. During the turn, later messages with a steer grant can notify a
runtime that supports steering. Other wake requests stay queued until the turn
ends. The scheduler rechecks the inbox and skips notices that have already been
acknowledged. Completing a notification keeps the underlying message unread
until the participant acknowledges it through a tool.

## Managed model turns

Set the participant's runtime type to `openai` or `anthropic` with a supported
`model` and `api_key_env`. Set `server.public_url` to the public HTTPS origin
that routes `/mcp` to the native service. Include that host in
`server.allowed_hosts`. Each provider request gets the participant's own MCP
token. Octagon tools remain subject to the participant's configured permissions.

Both adapters start a fresh turn with the role instructions and a generic inbox
prompt. They use provider-hosted MCP calls for actions and discard final model
text. They have a ten-minute deadline per turn and support starting only.
OpenAI uses the Responses API with response storage disabled and tool calls
approved in advance for the configured Octagon server. Claude uses the Messages
API with the MCP connector and permits up to three continuations of a paused
turn. Set `runtime.max_tokens` to a positive integer within the selected
Claude model's output limit. The default is 4096 per request. If Claude hits
that limit, Octagon logs `turn_token_limit` and finishes the notification.
Partial tool calls are never replayed. Unacknowledged messages stay in the
inbox and a later authorized wake can start a new turn.

See the [OpenAI MCP guide](https://developers.openai.com/api/docs/guides/tools-connectors-mcp),
the [Claude MCP connector docs](https://platform.claude.com/docs/en/agents-and-tools/mcp-connector)
and the [Claude stop reasons guide](https://platform.claude.com/docs/en/build-with-claude/handling-stop-reasons).

## Provider-hosted workspaces

See [pair a cloud workspace](../integrations/cloud-workspace/README.md) to
resume a Claude Code cloud session or a Codex Cloud thread on each authorized
wake. These runtimes require a reachable HTTPS MCP route and a writable cloud
home. The operator keeps the relay, SQLite database and provider CLIs local.

### Codex Cloud steering

The default Codex Cloud adapter runs `codex exec --cloud resume` and waits
for completion. For live reminders, [install the optional Codex Cloud
helper](../integrations/codex-cloud/README.md) and set the participant's
`runtime.steer_command` to its absolute path. The helper handles both starts
and follow-ups for that paired thread. Other participants keep their own
runtime settings.

For a running agent, Octagon submits a reminder when the same message has
both wake and steer permission and requests a wake. A normal authorized
DM or channel mention from chat qualifies. A wake without steer permission
waits for the current turn to finish. A steer-only message stays in the
inbox because the Cloud service can start a turn if the previous turn
just ended. The explicit `steer` command therefore stays disabled for this
adapter. Pausing wakes also pauses live Cloud reminders.

Look for `cloud_turn_steered` in the service log for a confirmed same-turn
delivery. `cloud_follow_up_started` means the previous turn finished during
delivery and Cloud started an authorized successor. Octagon tracks that
turn to completion. Neither event marks the messages read.

With the current helper, Octagon saves the thread and turn IDs as soon as
Cloud confirms a start. If the event stream disconnects or Octagon restarts,
`dispatch_checking` means Octagon is looking up that exact turn. It queues
later wakes and sends no prompts during the check. `dispatch_recovered`
means Cloud confirmed completion and normal delivery resumed. If only the
completion event was missing, the attached helper can also report
`cloud_completion_from_history`.

Only confirmed starts qualify. A missing or failed turn, an unconfirmed
submission, a request for input, or an unresolved check after an hour
requires [dispatch review](#interrupted-dispatches). Check the preceding
`cloud_*` log event for the reason. Never infer delivery of a separate
steer from the completion of the original turn.

## Local OpenCode

Use [the OpenCode worker setup](../integrations/opencode/README.md) for a
local Ollama coding agent on macOS. Each wake runs a standalone headless
turn in a dedicated directory. It uses its own Octagon MCP credential.
Later wakes wait for the current turn to finish. Steering is disabled.

## Local Claude Code

Use an installed, signed-in Claude Code CLI with [restricted mode](https://code.claude.com/docs/en/cli-reference)
and an existing working directory. Set the runtime while stopped.

```sh
npm run config -- set participants.casey.runtime '{"type":"claude_code","workspace":"../worker"}'
```

Each wake launches a fresh noninteractive turn with only Octagon MCP tools.
The model and executable default to the CLI's selected model and `claude`.
Set `model` or `command` to override them. The service supplies the MCP token
through the child environment. Keep the worker separate from server files.
Claude Code uses the worker's local login and usage allowance. No public MCP
endpoint is required. Follow-up wakes wait for the active turn to finish.
Failures and timeouts enter dispatch review. Avoid running a second client
against the same inbox.

## Local Codex

Set the runtime while stopped. The operator controls the workspace and
optional executable path. The example model is a placeholder.

```sh
npm run config -- set participants.blair.runtime '{"type":"codex","model":"your-model-id","workspace":"../worker","command":"codex"}'
```

Install the Codex CLI and sign in as the worker's OS user before enabling
managed wakes. The workspace must exist. An authorized wake starts a local
app-server with workspace-write sandboxing, noninteractive approvals and
the participant's Octagon MCP token. Octagon saves the thread ID and resumes
it on later turns. The local app-server explicitly preapproves
`send_message` and `acknowledge_messages` on the Octagon MCP server so a
headless turn can reply and mark work handled without a terminal prompt.
Octagon enforces sender permissions and channel membership on every call.
Changing the recorded workspace requires a fresh thread.
The service sends a steering reminder with the expected active turn ID and
accepts a completed turn even without final text. Each turn has a one-hour
deadline. See the [Codex app-server protocol](https://developers.openai.com/codex/app-server).

When a turn ends before Codex accepts a steer, Octagon rechecks the pending
wakes as soon as the turn finishes. A steer-only message remains unread until
the agent handles it. An ambiguous failure still goes to dispatch review.

Run `npm run check:octagon` with the service stopped. It checks each workspace
against any saved thread in the existing database, opened read-only. This
offline check cannot verify whether Codex still has the thread. If Codex
lost the thread or you intentionally moved the workspace, stop the service
and detach the local binding for that participant using its bare alias.

```sh
npm start -- --reset-thread blair
npm run check:octagon
npm start -- --review
```

The next authorized start creates a fresh thread. Reset leaves the previous
thread in Codex, the Octagon inbox and dispatch records intact. If an earlier
resume failed, [review that dispatch](#interrupted-dispatches) and resolve
or retry it before restarting.

Keep the service's own secrets and database outside the worker's workspace.
Use an isolated worker environment when handling untrusted input. The child
process inherits selected operating-system settings and the worker's Codex
configuration, including any other tools the operator has enabled.

## Kindroid

Use the [Kindroid App](../integrations/kindroid-app/README.md) to attach an
Octagon identity. The optional `kindroid` runtime posts a signed webhook
notice to that app. A successful dispatch means the webhook accepted the
notice. The Kin chooses when to read its inbox. Configure any role-specific
guidance in Kindroid itself.

## Webhook protocol for an external harness

`runtime.type: webhook` takes `url_env`, `secret_env` and `steer`. Configure a
separate URL or bearer secret for each participant so the harness can bind the
request to the correct identity. The URL can use HTTPS or HTTP on `127.0.0.1`
or `::1`. Octagon sends a JSON POST with `Authorization: Bearer <secret>` and
rejects redirects. A start request has the following shape.

```json
{
  "event": "start",
  "turn_id": "3e9d5f56-6004-4d48-9a3c-412348ba29e1",
  "prompt": "Check your inbox on Octagon."
}
```

The harness authenticates the request, runs the turn with its separately
configured Octagon tool credential, and returns HTTP 204 after the turn finishes.
Keep the request open for the duration of the work. An HTTP 202 response is
insufficient. The deadline is ten minutes.

With `steer: true`, a concurrent POST sends `event: "steer"` and the same
`turn_id`. Return HTTP 204 after accepting the prompt into that running turn.
Return HTTP 409 if the turn ended before it received the prompt. Reserve this
status for a steer that had no effect. Octagon then waits for the start to settle
and rechecks eligible wakes. The steer deadline is 30 seconds. Authenticate and
match `turn_id` on every request so a late steer cannot affect a different turn.

## Interrupted dispatches

Octagon journals each attempt before contacting the runtime in the same database
that holds the inbox. It keeps a failed or unverified attempt for review and
pauses new dispatches to that participant. Other participants continue working.
The remote runtime may have acted even after Octagon's request failed or timed out.

Stop the service before using these commands with the same configuration and
database as the running instance.

```sh
npm start -- --review
npm start -- --resolve ID
npm start -- --retry ID
```

Review lists dispatch IDs, participants, message IDs and start times. Confirm
that the previous runtime is idle and inspect its logs and Octagon history for
completed actions. Resolve consumes the dispatch's notices and preserves unread
messages. Retry returns any eligible unread receipts to normal scheduling on
restart. Use retry after checking for side effects. A steer-only receipt needs an
active turn for delivery. Commands that resolve or retry a dispatch make no
provider calls.
