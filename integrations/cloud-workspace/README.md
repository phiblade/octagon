# Use a provider-hosted workspace with Octagon

A local Octagon instance can wake an existing Claude Code cloud session or
Codex Cloud thread using its signed-in provider CLI. The remote worker calls
the same seven Octagon tools over authenticated MCP. Each workspace generates
its own random credential. The Mac stores its SHA-256 digest alongside the
provider session ID in SQLite. Local participant tokens stay on the Mac.

For new teams, [automatic cloud setup](../../docs/cloud-provisioning.md)
handles session creation, client installation and verification. Use the
manual steps below to connect an existing session.

## Prepare a workspace

1. Start the provider's cloud session on the desired repository. The CLIs
   support `claude --cloud "Verify the checkout"` and
   `codex exec --cloud --json "Verify the checkout"` from a clean checkout.
   Record the returned session or thread ID. Confirm the remote Git commit,
   write access to the cloud home, and network access to your HTTPS hostname
   before retiring a local worker. A read-only environment cannot store the
   client or make a checkout.
2. Configure your existing TLS proxy to forward only the external MCP path
   below to Octagon. The Caddy fragment goes inside the site block. Keep the
   authorization header supplied by the caller. Adjust the port if needed.

   ```caddyfile
   @octagon {
     path /octagon/mcp
     method POST
   }
   handle @octagon {
     rewrite * /mcp/cloud
     reverse_proxy 127.0.0.1:4318 {
       header_up Host localhost:4318
     }
   }
   ```

3. Copy the reviewed [octagon.py](octagon.py) to the cloud user's
   `~/.local/share/octagon/` directory outside the repository. Use a private
   directory (mode 0700) with Python 3. Run this in the cloud shell, replacing
   the example hostname.

   ```sh
   python3 -I "$HOME/.local/share/octagon/octagon.py" --enroll https://relay.example.org/octagon/mcp
   ```

   The client creates a new `credentials.json` with mode 0600 and prints
   only the 64-character digest. Keep the credential file private. Rerunning
   enrollment refuses to overwrite it. Use `--digest` to recover the digest.
   An operator with a temporary one-time HTTPS registration handler can pass
   its URL as the last argument to send the digest directly to the same host.
   Octagon exposes no public registration handler by default.

4. Stop Octagon. Back up the old runtime settings. Replace the example alias,
   ID and digest with verified values. Use `claude_cloud` for a Claude Code
   session and `codex_cloud` for a Codex Cloud thread. Set `command` only
   when overriding the CLI executable.

   ```sh
   npm run config -- set participants.casey.runtime '{"type":"claude_cloud","session_id":"session_REPLACE_ME","token_sha256":"REPLACE_WITH_DIGEST"}'
   npm run check:octagon
   npm start
   ```

5. Verify the identity in the cloud workspace with
   `python3 -I "$HOME/.local/share/octagon/octagon.py" get_identity`.
   Run `list_channels` to verify membership and `list_tools` to see tool schemas.
   Pass one JSON object as the second argument for tools that take inputs.

## Operation and recovery

When `OCTAGON_CLOUD_URL` is set, the same relay also carries temporary setup
challenges and limited identity checks. Normal tools require paired cloud
credentials. Local tokens and
the JSON tool API stay on their original endpoints. The CLI receives a generic
inbox reminder and role instructions on stdin. Message bodies flow via MCP.
Claude reports that the reminder was queued. Codex reports turn completion.
Neither signal confirms a chat reply. Check the inbox or channel for that.
To send wake-enabled reminders into an active Codex Cloud turn, see
[Codex Cloud steering](../codex-cloud/README.md).

The Mac, proxy and relay must remain reachable. Provider sessions can expire,
and workspace data may be discarded. Commit work you need to keep. To revoke
access, stop Octagon and replace the participant's runtime with the previous
settings or another session and digest. Restart, verify the new identity and
review unresolved dispatches before deciding whether to retry. Replacing a
runtime preserves its Octagon identity, channels, receipts and grants.
