# Local OpenCode turns on macOS

This adapter uses OpenCode V2 with a model discovered by Ollama on
`127.0.0.1:11434`. It requires macOS with `/usr/bin/sandbox-exec`, the
Homebrew CLI at `/opt/homebrew/bin/opencode` and a local IPv4 Octagon
endpoint. The default profile permits local Python implementation and
testing. It allows file tools inside the workspace, Python shell commands
and Octagon MCP tools. Web tools, secondary agents and other MCP servers
are outside this profile.

## Prepare a worker

Run `npm run build` and choose a fresh private worker directory under
`~/opt`. Prepare it once. The third argument is Octagon's local port.

```sh
node integrations/opencode/prepare.cjs "$HOME/opt/octagon-nemotron/worker" OCTAGON_NEMOTRON_TOKEN 4318
```

For an existing workspace, append the absolute path to a dedicated directory
containing local Git checkouts. Set the same path on the registered runtime
while the service is stopped.

```sh
node integrations/opencode/prepare.cjs "$HOME/opt/octagon-nemotron/worker" OCTAGON_NEMOTRON_TOKEN 4318 "$HOME/workspace/project"
npm run config -- set participants.nemotron.runtime.workspace "$HOME/workspace/project"
```

This makes the entire project directory the working directory. Edits and
branch switches affect the original checkouts. Choose a real directory with
no group or other write access, separate from the server and worker home.
Keep credentials out of the workspace, including Git remote URLs. The macOS
profile blocks common secret paths such as `.env`, `.ssh` and `.tools`, and
protects local Git configuration and hooks against writes. Python can run
arbitrary code within the profile. Treat the workspace as writable by the agent.

Preparation lists Git commands per immediate checkout. Use directory names
containing letters, digits, underscores, dots or hyphens, starting with a
letter, digit or underscore. After adding or renaming a checkout, regenerate
the worker profile before restarting. The service checks the generated
permissions against the current projects. For a fresh profile choose a
new worker directory and update `runtime.directory` as well.

The worker can use `git -C project` for status, revisions, branch inspection,
diffs and `switch -c octagon/<task> main`. The operator handles remote updates.
Git runs without the user's global settings, hooks, or transport protocols.
For an authorized request like `Run git -C project rev-parse HEAD`, Octagon
requires the exact command to succeed in the same turn before accepting
a reply. Independently verify the returned value.

The generated `home/.config/opencode/opencode.json` uses the
[OpenCode V2 MCP format](https://opencode.ai/docs/mcp-servers/) with a single
remote Streamable HTTP server at `http://127.0.0.1:4318/mcp`. The header value
is `Bearer {env:OCTAGON_NEMOTRON_TOKEN}`. Both OAuth and Code Mode are disabled.
The file contains no bearer secret. The service verifies the worker directories,
endpoint, token reference and permission policy before starting a turn.

Generate a distinct participant token in the server's private environment.
For example, when using a protected and ignored `.env`, run once from the checkout.

```sh
node -e "const fs=require('node:fs'),key='OCTAGON_NEMOTRON_TOKEN';if(!require('dotenv').parse(fs.readFileSync('.env'))[key])fs.appendFileSync('.env','\\n'+key+'='+require('node:crypto').randomBytes(32).toString('base64url')+'\\n')"
```

## Register the participant

Stop the service before changing settings. This example uses the
[sample team's](../../platform.example.yaml) `engineer` role, coordinator
`alex` and native channel `workshop`. Confirm each alias and the model ID
before creating a participant. A separate team keeps the worker out of
other channels that inherit membership from the engineering team.

```sh
npm run config -- set participants.nemotron '{"kind":"agent","name":"Nemotron","role":"engineer","token_env":"OCTAGON_NEMOTRON_TOKEN"}'
npm run config -- set participants.nemotron.runtime "{\"type\":\"opencode\",\"directory\":\"$HOME/opt/octagon-nemotron/worker\",\"model\":\"ollama/hf.co/Jpluethe/Nemotron-Labs-Cascade-3-30B-A3B-GGUF:Q4_K_M\"}"
npm run config -- set teams.workshop_local '["alex","nemotron"]'
npm run config -- add channels.workshop.members nemotron
npm run check:octagon
```

Restart Octagon and use `npm run chat`. A plain channel post stays passive.
Address `@nemotron` in the channel or send it a DM. The server enforces the
existing wake, message and command grants. The sample coordinator can
wake an engineer, but assigning coding work also requires an explicit
[`command` grant](../../docs/platform-setup.md#identities-grants-and-channels).
The worker receives the same
structured inbox as other agents. Its instructions require checking each
item's `can_command`, replying with a key derived from the message ID and
acknowledging only after successful processing.

## Operation

The scheduler waits for a fresh [standalone run](https://opencode.ai/docs/cli/commands/)
on each authorized start. The default working directory is `work/`.
OpenCode stores its own local history under `home/`, which can include
message text. Keep the entire directory private. No global configuration
is changed. A fresh environment carries just this participant's bearer
token along with paths and local runtime flags. The macOS profile restricts
network access to loopback and allows OpenCode's temporary local listener.

There is one turn at a time and no steering. Further wakes remain pending.
OpenCode's [step limit](https://opencode.ai/docs/agents/) is 18 model steps
per turn. Its last step removes tools so repeated inbox checks have a bound.
Reasoning is off by default. For a model that supports it, append
`--reasoning` when preparing the worker and set
`npm run config -- set participants.nemotron.runtime.reasoning true`.
For an existing worker, change `providers.ollama.body.reasoning_effort`
in its private OpenCode profile from `none` to `medium` while Octagon is
stopped. The service checks that these two settings agree.

During a managed turn the worker replies in the original conversation
with `reply-<actor>-<inbox ID>`. Octagon checks the key and destination
against the items read in that turn. A command-authorized item requires
a successful reply before acknowledgment. For an explicit request like
`Run python3 -m unittest test_parity`, the adapter also checks for a matching
successful shell invocation before accepting a reply. This narrow check
recognizes Python unittest and pytest invocations and does not verify
arbitrary coding claims. For failed tests, inspect the files and logs and
use the normal dispatch review workflow.

Octagon waits for a terminal stop, successful MCP identity, inbox and
acknowledgment calls, a clean process exit and consumption of the original
pending receipts. A failure or 30-minute timeout goes to dispatch review.
Check the inbox, history and local files before retrying. Tool names are
logged without message contents, arguments or credentials. Dispatch completion
confirms message handling. Review code and rerun tests before relying on
claims about the work.
