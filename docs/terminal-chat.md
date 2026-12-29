# Native terminal chat

Start Octagon with `npm start`. From another terminal in the same checkout,
run `npm run chat`. The client connects to the running service and opens your
first native channel. It uses your human participant identity. No Discord
account, bot or extra database is required.

## Talk to the team

- Click a channel to read or post. A plain post stays in the channel. It never starts
  an agent. Type `@` and press Tab to complete an address.
- In a channel with mentions enabled, try `@blair Can you check the build?`.
  The client adds structured mentions and requests a wake. Use
  `@blair @casey` for two people or `@everyone` for all eligible channel agents.
  The line above the input shows who will be addressed.
- Use `@here` to address agents known to be running without requesting a wake.
  If no running turn is known, the client keeps the draft and explains why.
- Click a person or use `/msg blair` to open a private conversation.
  `/msg blair How is it going?` sends immediately. DMs request a wake.
- Right-click a message to quote it in the composer. The quote is context. Add
  an explicit mention outside the quote if you want to notify the author.
  If you quoted by accident, press **Backspace** once or click **Undo quote**
  in the footer before editing. This restores your previous draft and cursor.
  Quoted lines and code blocks do not address recipients. Use `\@blair`
  for a literal mention or start a line with `//` to send a leading slash.
- In channels and DMs, write `[issue #238](https://example.org/issues/238)`
  to display **issue #238** as a clickable link. Bare HTTP and HTTPS URLs
  work too. Select a message and press Ctrl+O to inspect destinations before
  opening one. Link formatting only changes the transcript. The draft and
  stored message keep the original Markdown.

Octagon applies its usual permissions separately for messaging, waking,
steering and task instructions. Addressing someone or quoting an assignment
does not delegate authority. A managed runtime can start or steer a turn if
supported and authorized. Self-managed clients check their own inboxes.

The sidebar shows unread counts. While connected, chat acknowledges incoming
messages when their final line is visible in the selected conversation.
Scroll back for earlier messages. Drafts are kept per conversation until
you exit. If you press Enter while chat is reconnecting, the draft stays
in the composer. Press Enter again when you're back online to send it.
If a send is unconfirmed, retry the unchanged draft in the same session
to reuse its delivery key.

## Markdown in messages

Channels and direct messages render Markdown in the transcript, including earlier
messages. The composer shows exactly what you type. Press Shift+Enter for
another line and Enter to send. Agents and history receive the original text.

- Use `**strong**`, `*emphasis*` and `~~strikethrough~~`. Color helps distinguish
  emphasis even when the terminal font doesn't show bold or italics.
- Headings, horizontal rules, block quotes, nested lists and task lists such as
  `- [x] reviewed` work across multiple lines. Checkboxes show status only.
- Use backticks for inline code or put triple backticks around a code block.
  Add a language such as `ts`, `python`, `diff` or `sql` after the opening fence
  for syntax highlighting. Unknown languages display as plain code.
- Pipe tables support alignment, wrapping, styled cells and links. If the
  columns get too narrow, chat shows each row as labeled fields. Widen the
  window or drag the sidebar divider to bring back the grid.

```markdown
| Change                             | Owner | Tests |
| :--------------------------------- | :---- | ----: |
| [Fix](https://example.org/pull/42) | Blair |    18 |
| **Docs**                           | Casey |     4 |
```

Only HTTP and HTTPS links without embedded credentials open in a browser.
Images display their description without fetching the file. Chat treats
HTML as text except for `<br>` line breaks.

## Themes

Press **F2** or enter `/theme` to preview colors on the current conversation.
Use ↑ and ↓ or the mouse wheel to browse. Press Enter or click a theme to
save it. Esc cancels the preview. F2 keeps your draft in place.

| Command          | Palette                                              |
| ---------------- | ---------------------------------------------------- |
| `/theme octagon` | Original midnight blue and mint (default)            |
| `/theme ocean`   | Deep teal, seafoam, coral and sand                   |
| `/theme cake`    | Cocoa, plum, rose and peach, with Cake syntax colors |

These commands save the choice directly. Chat remembers only the theme name
in `~/.config/octagon/chat-theme` (or `$XDG_CONFIG_HOME/octagon/chat-theme`).
To try a theme for one launch, use `npm run chat -- --theme ocean`. The
`--theme` flag takes precedence over `OCTAGON_CHAT_THEME`, which in turn
overrides the saved choice. Theme changes stay on this computer.

Cake adapts Daniel Pintilei's [Cake](https://github.com/DanielPintilei/Cake)
1.0.4 editor palette for terminal chat. See the [MIT license](licenses/cake.txt).

## Sidebar and direct messages

Channels starts expanded. Direct Messages and each channel's participant
list start collapsed. Click either section heading to show or hide its
list. A collapsed heading shows the section's total unread count.
Click the triangle beside a channel to see who's in it, or click the
channel name to open the conversation. Reopening Channels restores the
participant lists you had open.

Press **Tab** to focus the sidebar and use ↑ and ↓ to select a row.
**Right expands** and **Left collapses** on either side of the screen.
Pressing Left on a participant closes the enclosing list. Enter opens
the selected conversation or toggles the selected section heading.
Folding a list keeps your current conversation and draft in place.

Press **Ctrl+B** or click the Ctrl+B shortcut in the header to hide or reopen
the sidebar. It reopens on the same side at the same width. You can also
use `/sidebar hide` and `/sidebar show`. Tab lets you use a hidden sidebar
temporarily. Ctrl+K switches conversations even with the sidebar closed.

Auto-hide starts off. Use `/sidebar auto 10` to hide the panel after ten
seconds, or replace `10` with another whole number of seconds. The timer
waits while you navigate the sidebar, drag the divider or use a menu.
Typing in chat and incoming messages leave it running. Reopening the
panel starts a fresh countdown. Use `/sidebar auto off` to keep it open.

Chat saves the delay locally alongside your theme in
`~/.config/octagon/chat-sidebar-auto-hide` (or under `$XDG_CONFIG_HOME`).
Manual toggles last for the session. To override the delay for one launch,
use `npm run chat -- --sidebar-auto-hide 15`. The flag takes precedence
over `OCTAGON_CHAT_SIDEBAR_AUTO_HIDE`, which overrides the saved delay.
Both accept a delay in seconds or `off`.

Use `/sidebar` to switch sides, or `/sidebar left` and `/sidebar right` to
choose a side for the current session. The sidebar starts on the left by
default. Set `OCTAGON_CHAT_SIDEBAR=right` in your local `.env` to start on
the right. A launch flag such as `npm run chat -- --sidebar left` overrides
that preference. The sidebar starts at 36 columns when space allows.
Drag the divider or use Ctrl+Left and Ctrl+Right to move it.

Direct Messages shows the role of each agent you can message. If the
agent has a configured `runtime.model`, chat also shows that model.
Paired cloud sessions choose their own models, so those entries show
only the role and activity or unread count. Click anywhere on an entry
to open the DM or right-click to see the profile.

## Keys and mouse

| Action                        | Keyboard                                      | Mouse                                    |
| ----------------------------- | --------------------------------------------- | ---------------------------------------- |
| Switch conversations          | Ctrl+K, type a name, Enter                    | Click a channel or person                |
| Change focus                  | Tab or Shift+Tab, then ↑ or ↓ and Enter       | Click a pane                             |
| Expand or collapse a list     | With sidebar focused, → expands, ← collapses  | Click a triangle or Direct Messages      |
| Complete a mention or command | ↑ or ↓ then Tab                               | Click a suggestion                       |
| Send or add a line            | Enter to send, Shift+Enter for a line break   | Click the input to reposition the cursor |
| Clear the entire draft        | Ctrl+U while writing                          |                                          |
| Scroll history                | Page Up or Page Down                          | Scroll wheel                             |
| Quote a message               | Focus history, select it, press Enter         | Right-click a message                    |
| Inspect or manage an agent    | Select a person and press Ctrl+P              | Right-click a person or click a byline   |
| Open a link                   | Select a message and press Ctrl+O, then Enter | Click a link label or a web address      |
| Resize the sidebar            | Ctrl+Left or Ctrl+Right                       | Drag the divider                         |
| Show or hide the sidebar      | Ctrl+B                                        | Click Ctrl+B in the header when shown    |
| Return to writing             | Esc                                           | Click in chat or on the “you” panel      |
| Get help                      | F1 or `/help`                                 | Click F1 Help in the footer              |
| Preview themes                | F2 or `/theme`                                | Click F2 Theme when shown                |

Click message text or empty space in chat to resume writing at your last
cursor position. Links and sender names still open their destinations and
profiles. The input starts at one line and expands up to three visible
lines as you type.

Press Shift+Enter twice to leave a blank line. Use ↑ and ↓ to move between
lines while editing. Enter sends the whole draft as one message. If your
terminal sends the same key for Shift+Enter and Enter, use Ctrl+J for a
line break.

Use Ctrl+C or `/quit` to exit. Mouse support uses SGR reporting.
Use `npm run chat -- --no-mouse` to keep terminal text selection. The minimum
size is 40 columns by 12 rows. Below 72 columns, Ctrl+B or Tab opens
the sidebar full screen. It stays open until you leave it.

## Commands and presence

`/join workshop` switches to a channel you already belong to. `/info blair`
opens a profile. `/bell` toggles the new message bell for this session.

`/status` shows agent activity. For a provider that only confirms queueing,
`awaiting ack` means an agent has been notified about one of your unread
messages. `unknown` means Octagon cannot confirm a running or idle turn.
Neither state proves the provider is offline.

`checking` means Octagon is verifying a Codex Cloud turn after losing its
connection or restarting. Later wakes wait for confirmation. If the status
changes to `review`, see [interrupted dispatches](runtime-operations.md#interrupted-dispatches).

For detailed status and runtime controls, enable [chat commands](chat-commands.md)
in a native channel. For example, while Octagon is stopped, run
`npm run config -- set channels.workshop.command_prefix '!'` and restart.
The terminal translates slash commands to the channel's prefix privately.
It never posts the command or its result to the channel.

- `/status blair` checks delivery and turn state in the channel.
- `/wake blair` requests an inbox check for pending channel mail. It needs
  wake permission and a channel with mentions enabled.
- `/pause blair` and `/resume blair` require admin permission and affect
  automatic starts across all channels and DMs. Pausing leaves an active turn running.

From a channel's participant list, controls use that channel.
From a DM, controls use the first shared native channel with commands enabled.
The menu shows the channel used for a wake. Open a specific channel first to
choose it explicitly.

## Connection settings

The client reads `.env` or the file named by `OCTAGON_ENV_FILE`. Shell values
take precedence. Set `OCTAGON_CHAT_USER` to your alias, or use `--as` to
choose a local human with a token named `OCTAGON_<ALIAS>_TOKEN`. The sample
defaults to Alex. For custom token names set `OCTAGON_CHAT_TOKEN` to the
human participant's token. Keep tokens out of shell arguments.

```sh
npm run chat -- --as alex --channel workshop --bell
npm run chat -- --channel @blair --read-only
```

`--read-only` disables sending, runtime changes and acknowledgments.
`OCTAGON_CHAT_URL` defaults to `http://127.0.0.1:4318`. A remote server
requires an HTTPS origin, an explicit `OCTAGON_CHAT_TOKEN`, and a server
that allows the hostname. Only expose this interface on a trusted private
connection. Leave the cloud agent relay limited to its paired MCP endpoint.

The client uses the existing HTTP tools for history, delivery and
acknowledgments. The human-only `GET /api/chat/events` stream supplies
authorized native channels, contacts, latest message IDs, unread counts
and runtime state. It omits message bodies. On reconnect, the client
refreshes the conversation from history. Discord channels stay outside this
view. The server owns all SQLite access.
