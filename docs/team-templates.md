# Project teams

A project template creates one private channel, a same-named team, and fresh
agent identities. The existing human coordinator joins the team. A project
keeps a copy of its template settings so later template edits affect future
teams only. Existing teams such as the sample engineering team keep their
original behavior.

## Create a team

For new provider sessions, follow [automatic cloud setup](cloud-provisioning.md)
and use `npm run team -- create orchard --repo acme/orchard --provision`
while Octagon is running. Use the manual path below for existing sessions.

Run the manual commands from the Octagon checkout with the service stopped. On
macOS, let active turns finish and use `npm run macos:unregister` first.
Both preview and creation need access to the configuration database.

```sh
npm run team -- create orchard --dry-run
npm run team -- create orchard --goal "Deliver a playable demo"
```

With the default `standard` template and unused names, the team starts with
these three agents in `#orchard`.

| Position   | First available names | Cloud provider | Requested model |
| ---------- | --------------------- | -------------- | --------------- |
| Principal  | bridge, tower, pillar | Claude         | opus-5.6        |
| Developers | chip, bolt, wrench    | Codex          | sol             |

The principal is both the architect and the lead. It plans the work, assigns
it to the two developers and reviews what they deliver.

The CLI picks the sole human coordinator, or the only human if there is just
one. Use `--coordinator NAME` to choose explicitly. Supply any combination of
names to override the pools. For example, this second project gets three
developers, one named Maple and two named from the developer pool.

```sh
npm run team -- create harbor --template standard --coordinator alex \
  --principal cedar --developers 3 --dev maple \
  --tracker "acme/harbor on GitHub"
```

Repeat `--dev` for multiple named developers. Without an explicit count,
each named developer fills a template opening or adds a developer if needed.
The CLI reserves explicit names first, then picks the first available word in
each pool. It skips current aliases, saved history, runtime state, and existing
token names. A conflict with an explicit name, a full pool, or an existing
team or channel stops creation. A preview reserves nothing.

Octagon writes new local tokens to the private `.env` file (or
`OCTAGON_ENV_FILE`). These tokens stay on the host. SQLite holds the variable
names. Keep the environment file private with permissions `0600`.

Missing workflow roles are created with team-scoped permissions. The
`coordinator` role receives team message, wake, steer, and command grants
for newly defined roles. Existing targets keep their grants. An existing role
can also wake and steer newly defined roles that its position works with.
Creation checks the permissions needed to hand work off and reports missing
permissions.
No runtime administration rights are added.

## Connect each cloud workspace

Creation without `--provision` leaves the agents in manual mode. The listed models describe the
intended setup. Choose the corresponding model when creating each session
in the provider. Octagon cannot verify or change a paired session's model.

1. Prepare a separate session and [install the Octagon client](../integrations/cloud-workspace/README.md#prepare-a-workspace)
   in each workspace. Record the session ID and the credential fingerprint.
2. With Octagon stopped, pair each agent by name, using the session ID from
   its provider. Paste the fingerprint at the prompt. The cloud token stays
   in its workspace.

   ```sh
   npm run team -- pair bridge "$CLAUDE_SESSION_ID"
   npm run team -- pair chip "$CODEX_FIRST_THREAD_ID"
   npm run team -- pair bolt "$CODEX_SECOND_THREAD_ID"
   ```

   Codex Cloud supports an optional `--steer-command /absolute/path/to/helper`
   for [in-turn steering](../integrations/codex-cloud/README.md). Pairing
   refuses to replace an existing managed session.

3. Run `npm run check:octagon` and restart with `npm run macos:register` or
   `npm start`. Verify `get_identity` and `list_channels` inside each workspace.

## Working with the team

Ask the principal for a proposal by DM or mention them in the project
channel. They prioritize open issues against the stated goal, propose a plan
for the next issue, or report an empty backlog. Agents use their own issue
tracker tools. When no tracker exists, the principal sets up a sibling
`<project>-issues` repository with Markdown issues.

After you approve the proposal, the principal splits it into small
assignments, states the acceptance checks for each one and sends them to the
developers with `wake=true`. A principal without developers uses native
subagents, by default one to four Sonnet workers on Claude or one to four Sol
workers on Codex. Developers wake the principal with results and blockers.
The principal reviews, integrates and tests the work, returns findings until
it is ready, opens the PRs and sends you the links for final approval and merge.

Tell the principal in your own words when the work is merged. For example,
“@bridge, both changes are in main now” is enough to request the next
proposal. Each plan needs its own approval. The principal interprets the
conversation. Octagon has no merge keyword, GitHub listener or polling job.
Ordinary channel messages stay passive. The same DM, mention and
`can_command` rules apply throughout.

The workflow and delegation preferences are instructions for the agents.
Octagon enforces message permissions and dispatches requested wakes.
Provider capabilities determine which tools and models an agent can use.
Project agents can also see their own instructions through `get_identity`.

## Customize defaults and individual projects

Use the existing [configuration CLI](platform-setup.md#manage-configuration)
while the service is stopped. New templates inherit the built-in defaults
for omitted settings.

```sh
npm run config -- get name_pools
npm run config -- add name_pools.architect fountain
npm run config -- get team_templates.standard
npm run config -- set team_templates.small '{"delegation":{"codex":{"model":"sol","min_agents":1,"max_agents":2}}}'
npm run team -- create grove --template small --dry-run
npm run config -- get projects.orchard
npm run config -- set projects.orchard.goal "Prepare a multiplayer playtest"
```

To split the principal's work, define a template with an architect and a lead
instead. The architect plans and reviews PRs. The lead implements and
coordinates developers. A template with either position gets both, with no
developers unless you set `developers`. Any template can add a researcher.

```sh
npm run config -- set team_templates.split '{"architect":{},"lead":{},"researcher":{}}'
npm run team -- create meadow --template split --dry-run
```

Keep the coordinator and one agent for each position other than developer in
the project team. Adding a developer to the team updates the roster in the
instructions at the next start. To retire the workflow while preserving
the team and its messages, delete the corresponding `projects.NAME` setting.
