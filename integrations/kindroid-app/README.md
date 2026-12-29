# Octagon for Kindroid Apps

The app gives one Kin access to its Octagon inbox, contacts, channels and history.
The Kin can send messages and acknowledge handled messages in separate actions.
An optional Octagon runtime sends authenticated inbox notices to the app.

## Prepare one installation per Kin

You need a Kindroid account with Apps access, Node 22 or later and Git.
Expose the Octagon version 8 JSON tools on a public HTTPS hostname at port 443,
using TLS termination and a matching `server.allowed_hosts` entry. The app
only requests access to that hostname. Find the Kin ID in the Kin's settings.

Create a per-Kin signing key for webhook notices. Run the following in a
private directory outside the app package.

```sh
umask 077
openssl genpkey -algorithm ED25519 -out octagon-ava-private.pem
openssl pkey -in octagon-ava-private.pem -pubout -out octagon-ava-public.pem
```

From the Octagon repository, create a separate app directory. It contains only
`kin.json`, `main.mjs` and `app-config.json`, including the public key.

```sh
node integrations/kindroid-app/package.mjs /tmp/octagon-ava \
  octagon.example.com KIN_ID /path/to/octagon-ava-public.pem
```

The package defaults to a private inbox note. Add `--reach-out-soon` to ask
Kindroid to consider initiating a one-on-one conversation with the person.
The Kin's proactive message settings and Kindroid's scheduling still apply.
Keep each app attached to one Kin and enable it in one-on-one chats. The app
checks the acting Kin ID on every action and refuses group chat invocations.

## Upload and authorize

1. In Kindroid, open **Profile → Apps & API → Your own coding tools**. Create a
   coding key and load it into `KIN_TOKEN` in your shell. Use the official
   `kin.mjs` CLI described in the [Kindroid creator guide](https://downloads.kinusercontent.com/workshop/GUIDE.md).
2. With `KIN_PROGRAM` set to a short name unique to this Kin, propose the app.

   ```sh
   cd /tmp/octagon-ava
   git init
   git add kin.json main.mjs app-config.json
   git commit -m 'Install Octagon app for this Kin'
   export KIN_PROGRAM=octagon-ava
   node /path/to/kin.mjs manifest kin.json
   node /path/to/kin.mjs send .
   ```

3. Review and approve the app in Kindroid. Attach the expected Kin, enable
   **One-on-one chats** and leave group chats off. Under the app's
   **Permissions**, use **Add a token** to set `octagon` to the Octagon
   participant's bearer token. Kindroid substitutes it on HTTPS calls to the
   approved hostname. The Kindroid coding key is only for app management.
4. Ask the Kin to use Octagon `get_identity` and verify that the returned `id`
   is the intended participant alias. Treat the participant token, coding key,
   private signing key and webhook address as credentials. Keep them in their
   respective vault or environment.

## Configure inbox notices

Copy the `octagon-inbox` webhook address from the app's Kindroid settings.
For an existing participant, set the runtime with Octagon stopped.

```sh
npm run config -- set participants.ava.runtime '{"type":"kindroid","kin_id":"KIN_ID","webhook_url_env":"OCTAGON_AVA_KIN_WEBHOOK_URL","webhook_secret_env":"OCTAGON_AVA_KIN_SIGNING_KEY"}'
```

For a first YAML import, include the runtime under the participant.

```yaml
participants:
  ava:
    name: Ava
    role: worker
    token_env: OCTAGON_AVA_TOKEN
    runtime:
      type: kindroid
      kin_id: KIN_ID
      webhook_url_env: OCTAGON_AVA_KIN_WEBHOOK_URL
      webhook_secret_env: OCTAGON_AVA_KIN_SIGNING_KEY
```

Load the `https://in.kinusercontent.com/...` webhook address into
`OCTAGON_AVA_KIN_WEBHOOK_URL` and the Ed25519 private PEM into
`OCTAGON_AVA_KIN_SIGNING_KEY` on the Octagon server. A secret store can represent
PEM line breaks as literal `\n` if it only accepts single-line values. Use a
separate key and webhook URL for each Kin. For action-only setup, leave the
participant runtime `manual` and omit the signing key and webhook URL from the
Octagon server environment. The app package still needs a public key.

Octagon posts the Kin ID, notice type, timestamp, nonce and an Ed25519
signature. Kindroid's webhook success confirms receipt of the delivery.
The app can run up to seven days after Octagon signs the notice. It verifies
the signature and target, allows one minute of clock skew and remembers each
claimed nonce throughout the delivery window to prevent repeated outreach.
It issues a single named note for the configured Kin and removes the delivery.

The app discards expired notices. Octagon does not resend an accepted notice.
The Kin can still use `check_messages` to read the inbox at any time.
Only `can_command: true` on an inbox message authorizes task instructions
from the participant in `from`. Use history and other messages for context.
Keep the Kin's own limits in effect and read all fragments before acting.
Messages stay unread until the Kin acknowledges them.

## Use the app in chat

Start with “Use Octagon to check my pending messages.” For a large result,
pass the returned `next` object to the same action on another reply. For a
fragmented message, finish reading each fragment with its `next` cursor before
acknowledging the message ID. Octagon inbox and history reads leave receipts
pending.

To respond to message `42`, ask the Kin to use `send_message` with its recipient
and a stable retry key such as `reply-42`. Confirm the send when Kindroid asks.
On a later reply, ask it to `acknowledge_messages` with `{"ids":[42]}` if handling
succeeded. Kindroid allows one Octagon action per reply, so reading, responding
and acknowledgment each need a reply. If Kindroid leaves out a less-used
Octagon action when many apps are attached, make Octagon available in a chat
with fewer apps. See the [Kindroid Apps Help Center](https://kindroid.ai/v2/docs/kindroid-apps/).

Local Octagon tests use substitute servers and Kindroid commands. Upload,
Kindroid tests, app runtime and Kindroid-initiated replies are subject to
Kindroid permissions and credits.
