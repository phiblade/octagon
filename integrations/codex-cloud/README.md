# Codex Cloud steering and account inventory

The optional steering helper keeps a connection to the paired Codex Cloud thread
while Octagon is running a turn. It uses the same signed-in Cloud client
as interactive Codex. Build it locally on the Octagon host. The agent
workspace and the [existing MCP pairing](../cloud-workspace/README.md)
stay unchanged.

## Installation

Tested on Apple silicon with Git, curl, shasum, Python 3.12+, the macOS
command line tools and Rust 1.100.1. Allow several GB of temporary disk
space for the Codex dependencies. The script checks out a pinned Codex
release, verifies its prebuilt V8 components and installs `octagon-cloud`
and `octagon-audit` in `~/opt/octagon-codex-cloud` by default.
The system Codex CLI stays in place.

```sh
integrations/codex-cloud/build.sh
```

## Audit Codex Cloud

Run these commands from the Octagon checkout with the Codex CLI signed in.
The audit works independently of the Octagon service, database and agent
tokens. It never resumes a thread or sends a prompt. For a custom install,
set `OCTAGON_CODEX_AUDIT_COMMAND` to the full path of `octagon-audit`.

```sh
npm run agents
npm run agents -- --active
npm run agents -- --all
npm run --silent agents -- --all --json
```

The inventory covers Codex Cloud threads visible to the current CLI account,
including ordinary conversations and CLI-created sessions omitted by the
[interactive discovery filter](https://github.com/openai/codex/blob/def35dcf1e9d26e96d542cbe87d9db15d088cb6b/codex-rs/tui/src/app_server_session/thread_list.rs#L6-L12).
Local sessions, other accounts and other providers are outside its scope.
The default view hides idle archived threads. `--active` hides all idle
threads. `--all` includes the entire archive. All views include archived
activity and uncertain states. Counts cover the full inventory.

`running` requires a matching in-progress turn. `approval` and `input`
indicate a wait. `unconfirmed` means Cloud reported activity but the latest
turn could not be verified. Idle age uses the thread's last update, which
can include metadata changes. The JSON report includes full IDs and Unix
timestamps in seconds. Treat the report as private since it includes titles.

Allowance is the percentage remaining for each account window. Thread
credits are lifetime estimates when available. A missing estimate appears
as `—` or JSON `null`. Running time alone cannot establish chargeable usage.

## Enable steering

Once the agents are idle, stop Octagon. For each paired `codex_cloud`
participant that needs steering, replace `blair` with that agent's alias.

```sh
npm run config -- set participants.blair.runtime.steer_command "$HOME/opt/octagon-codex-cloud/octagon-cloud"
npm run check:octagon
npm start
```

To revert, stop the service when idle, run
`npm run config -- delete participants.blair.runtime.steer_command` and
restart. With the setting absent, the ordinary `runtime.command` handles
wakes. If the configured helper fails, Octagon does not launch a second
client to replay the request.

## Delivery and recovery

The helper sends the generic inbox prompt and role instructions. The
worker reads message content through its existing authenticated Octagon
tools. The helper emits only delivery events and identifiers. It does not
export credentials, chat transcripts or tool output to the service.

Codex CLI [0.179.0](https://github.com/openai/codex/tree/def35dcf1e9d26e96d542cbe87d9db15d088cb6b/codex-rs)
provides [start-or-steer delivery](https://github.com/openai/codex/blob/def35dcf1e9d26e96d542cbe87d9db15d088cb6b/codex-rs/app-server-client/src/cloud.rs#L694-L704).
It can start a new turn if the active one just finished. Octagon requires
both permissions on a single wake-enabled message, checks the current
turn before submitting, and matches the returned turn ID. A DM with
`wake: false` cannot start an idle worker. Use a dedicated thread for each
participant and avoid starting concurrent turns in another client.

The service logs [the delivery outcome](../../docs/runtime-operations.md#codex-cloud-steering).
If the turn ended before submission, any eligible unread wake is still
pending. If Cloud accepted a successor during the race, the helper verifies
the original turn completed and follows the new turn.

Rebuild older helpers to enable recovery for future turns. The helper
advertises `canCheck` when it confirms a start. While attached, it checks
turn history every 90 seconds in case a completion event was missed.
After a disconnect or service restart, Octagon invokes the helper with
`--status` and passes only the recorded thread and turn IDs on stdin.
This mode reads the eight most recent turn headers without resuming a
thread or submitting a message. Only a completed turn with both matching
IDs releases the original dispatch. Octagon checks a running turn every
15 seconds and backs off on connection failures, for up to an hour.

An unconfirmed start or steer, mismatched identity, missing turn, failed
turn or expired check goes to [dispatch review](../../docs/runtime-operations.md#interrupted-dispatches).
Check the cloud history and inbox before deciding whether to retry.

The helper depends on the pinned Rust client's API. Before upgrading,
test in a separate cloud thread with a harmless task. Send a unique code
word during the task and verify that the original turn received both
inputs, returned the code word and completed without a second turn.
