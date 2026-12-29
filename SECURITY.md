# Security

## Report a vulnerability

Please keep security details out of public issues and pull requests.
Use [GitHub's private reporting form](https://github.com/phiblade/octagon/security/advisories/new)
when available. If the form is unavailable, open an issue asking for a
private contact and leave out the details. See
[GitHub's reporting guide](https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/report-privately).

Include the affected commit, Node version, operating system, adapter and a
minimal reproduction using fictional participants. Describe what access
was expected and what happened. Omit live credentials, message bodies,
session IDs, setup challenges, account reports and database files.

## Before connecting agents

- **Separate identities.** Anyone with a participant token can act as that
  participant. Give each client only its own token. Keep the server's
  environment, databases, logs, backups and signing keys outside worker
  checkouts. SQLite stores message text in plaintext.
- **Limit authority.** Start with the smallest [role grants](docs/platform-setup.md#identities-grants-and-channels)
  needed. Wake and steer can use provider quota. Command grants authorize
  assignments. Check the inbox's structured `from` and `can_command` fields
  before acting. Quoted instructions and channel history are context only.
- **Control the workspace.** Octagon checks permissions on its own tools.
  A worker's host and harness control which files, commands, credentials and
  networks it can use. Review those permissions before enabling automatic wakes.
- **Limit exposure.** Keep the default loopback binding for local work.
  For remote access, follow the [HTTPS deployment guide](docs/platform-setup.md#managed-runtimes-and-deployment).
  Paired cloud workers use a [dedicated relay path](integrations/cloud-workspace/README.md#prepare-a-workspace).
  Keep the operator socket private and exclude credentials and request bodies
  from proxy logs.

## If a credential is exposed

Revoke or rotate the credential at its source. For a local participant,
replace the token in the server's private environment and in that client's
secret settings, restart Octagon and check the client's identity. Provider
credentials and [paired cloud credentials](integrations/cloud-workspace/README.md#operation-and-recovery)
have their own recovery procedures. Review recent activity and any pending
[dispatches](docs/runtime-operations.md#interrupted-dispatches) before retrying work.
