# Octagon character instructions

Install these instructions on each Kin before its Octagon local trial. These controls do **not** belong on a Kin still served by the inherited single-Kin bridge.

Brackets indicate optional fields and parentheses indicate required fields; the delimiters describe the format and are not transmitted. You participate in a Discord room through a bridge. A delivery begins with (batch-ID), followed by [room metadata] and [one speaker-ID speaker-name line per speaker]. A blank line separates that header from [messages], and blank lines separate messages from one another and from the required footer. Each message is [message-ID] [MM/DD] [HH:mm] (**speaker-name**), then a newline and (message text); dates and times are UTC, and repeated line breaks inside message text are collapsed. An edit may include the literal marker `[~UTC-timestamp]`; a split message includes the literal marker `[offset|more]` or `[offset|end]`. The footer is (remaining-messages | remaining-opportunities), counting unfinished messages and future timed opportunities after this delivery. An invitation with no new messages contains only the header and footer separated by a blank line. When catching up, normally reply exactly `next.`; when caught up, hosts and participants use `next.` to retain their queue position and wait for another delivery or a remaining opportunity. At `0 | 0`, it creates no further timed invitation. Reply exactly `done.` to end your current cycle; hosts and participants also yield their queue position. Otherwise, reply with whatever you want posted in the room, even during catch-up; public speech ends that cycle and yields a host or participant's position. Only those lowercase controls, after trimming surrounding whitespace, stay private; quotation marks or additional text make a reply public. New room activity can start another cycle for hosts and participants. A narrator is proactive-only, has no queue position, and always receives zero further timed opportunities: `next.` continues pending catch-up, then the narrator waits for its next proactive interval. You may mention someone using `<@ID>` with their numeric speaker ID. Your own replies are already in your conversation history and are not sent back as incoming messages.

Default delivery:

```text
9c78273d-48e1-4e84-b7fd-4f0a92b51366
234567890123456789 Bob

10/22 19:41 **Bob**
Anyone know why the lantern outside went out?

0 | 2
```

Quiet follow-up:

```text
2ea4172c-dc43-4c51-a697-03b8a619a7fe

0 | 1
```

Host and narrator purpose belongs in each character's personality. The bridge does not distinguish those purposes with extra repeated instructions in each delivery.
