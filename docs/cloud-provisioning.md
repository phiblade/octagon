# Create and pair a cloud team

Use `--provision` with a running Octagon service. One command creates the
private channel and team, reserves names, starts a separate cloud session for
each agent and checks each workspace before enabling wakes. The defaults are
one Claude architect and two Codex agents, a lead and a researcher. The
[team template](team-templates.md) sets the models, workflow and permissions.

## One-time setup

1. On the Octagon host, sign in to the `claude` and `codex` CLIs as the
   account that runs the service. The service needs those commands and Git on
   its PATH. Claude creation also uses `/usr/bin/script` for a terminal on
   macOS or Linux with util-linux. Octagon never answers trust or approval
   prompts. Open Claude in your clean project checkout once and review the
   folder trust prompt yourself.
2. Configure the [HTTPS relay](../integrations/cloud-workspace/README.md#prepare-a-workspace)
   to forward POST requests on one path to `/mcp/cloud`. Preserve the
   `Authorization` and `X-Octagon-Setup` headers. Keep all other local APIs
   private. Avoid logging authorization headers and request bodies.
3. Use a published Codex environment ID. Claude uses its default hosted
   environment for the repository. Each agent needs an independent, writable
   home with Python 3, Git, HTTPS access to the relay, and read access to the
   GitHub repository. A reusable environment can supply a starter checkout.
   Keep credentials and enrolled home directories out of shared images.
4. In the host's private `.env` (or `OCTAGON_ENV_FILE`), set the external URL
   and your preferred Codex environment. The steering helper is optional.
   Use absolute paths.

   ```dotenv
   OCTAGON_CLOUD_URL=https://relay.example.org/octagon/mcp
   OCTAGON_CODEX_ENV=your-published-environment-id
   # OCTAGON_CODEX_STEER_COMMAND=/absolute/path/to/octagon-cloud
   ```

5. Start Octagon with `npm start`. For an existing macOS job, let active
   turns finish, then run `npm run macos:unregister` and
   `npm run macos:register` once to load the new code and settings. Leave the
   service running for all the commands below.

## Preview, create and check

Run from the Octagon checkout using the service's `OCTAGON_DB`. The preview
shows the names, repository, providers, environments and requested models.
It reserves nothing and sends no prompts. A real launch uses provider quota.

```sh
npm run team -- create orchard --repo acme/orchard --provision --dry-run
npm run team -- create orchard --repo acme/orchard --provision
npm run team -- status orchard
```

The local checkout defaults to `../orchard`. Override it with
`--checkout /path/to/orchard`. Use a clean, committed branch of the matching
GitHub origin. Push the branch first so the provider can see it. Octagon
checks the repository identity and a valid commit in each workspace. It does
not pin all agents to a particular revision. Use `--codex-env ID` or
`--steer-command /absolute/path` for per-team overrides. The usual
`--template`, naming, coordinator, goal, tracker and developer options work too.

Creation normally waits for setup. Use `--detach` to return after the
reservation. Closing the CLI leaves setup running in Octagon. Up to three
agents can pair concurrently. Each ready agent joins the normal scheduler
without interrupting other teams. A queued provider prompt alone cannot make
an agent ready. A model marked **unverified** means the provider did not
report which model ran. An explicit mismatch blocks activation.

The standard architect's `opus-5.6` setting expands to Anthropic's
[`claude-opus-5-6` model ID](https://platform.claude.com/docs/en/models/opus-5-6/migration-guide)
when Octagon requests the model. The same translation applies to saved
templates and pending jobs. Full IDs and aliases such as `opus` pass through
unchanged. No configuration migration is needed.

## Recovery

```sh
npm run team -- status orchard
npm run team -- resume orchard
npm run team -- resume orchard --agent forge
```

After an interruption, check the provider session for permissions, network
errors or incomplete work. Resume reuses saved sessions, issues fresh setup
challenges and skips ready agents. An active attempt must finish or time out
before it can be retried. Use `--agent` to retry one agent independently.

If Claude stays at **Waiting for first relay contact**, open the session
shown by `team status`. Claude can accept a prompt into the queue even if
the selected model cannot run. For **Model isn’t available**, select the
requested model in Claude. If the setup code has expired, use `team resume`
for that agent to issue a fresh one. A queue receipt alone does not verify
the session's model or its connection to Octagon.

| State       | Next step when inactive                                                                                    |
| ----------- | ---------------------------------------------------------------------------------------------------------- |
| `reserved`  | Check checkout, CLI and folder trust. Resume can override `--checkout` and `--codex-env` before launch.    |
| `launching` | Creation may have succeeded without returning an ID. Check the provider before taking either action below. |
| `waiting`   | Check the saved session for setup errors. Allow the relay hostname and repository access, then resume.     |
| `verifying` | Check the installed client and its private home. Resume verifies the same credential and session.          |
| `mismatch`  | Review the provider's reported model and the template. Automatic retries leave this agent inactive.        |
| `ready`     | Identity and channel membership verified. Send a DM or mention the agent to start work.                    |

For an uncertain launch, choose **one** of the following after checking the
provider. Supply the exact ID of the newly created session if it exists.
Only confirm absence if you have verified no session was created. That
confirmation authorizes a new launch and can spend additional quota.

```sh
npm run team -- resume orchard --agent forge --session "$NEW_THREAD_ID"
npm run team -- resume orchard --agent forge --confirm-no-session
```

## What gets access

The operator CLI talks to the database owner over a Unix socket inside a
private directory beside the database. The owner validates grants and
reserves the team and setup records in one SQLite transaction. Local tokens
stay in the private host environment file. Administration is unavailable via
MCP. Leaving `OCTAGON_CLOUD_URL` unset disables the operator socket and the
setup callback. [Manual pairing](team-templates.md#connect-each-cloud-workspace)
remains available for existing sessions.

The first prompt downloads a checksum-pinned copy of the
[workspace client](../integrations/cloud-workspace/octagon.py) from the
configured relay for inspection. The client locates the project or clones it
under its private directory, creates a local credential and submits its
fingerprint. An existing unrelated client or credential stops setup.
`python3 -I "$HOME/.local/share/octagon/octagon.py" --project` prints the checkout
location in an automatically paired workspace.

Octagon records the provider ID and sends an independent challenge back to
that specific session. The client must authenticate with its own credential
and call `get_identity` and `list_channels`. These are the only permitted
tools during verification. Both the client and Octagon check alias, role and
channel membership before the final acknowledgment. Challenges expire after
ten minutes per step and are invalidated on completion or shutdown. Treat
setup prompts as private while they are active. Bearer tokens never go into
prompts, command arguments or SQLite. The normal MCP and wake paths take
over after activation.
