import { Box, Text } from 'ink';
import type { ChatMessage, Contact } from '../chat-types.js';
import { clean } from './input.js';
import { renderMarkdown } from './markdown.js';
import {
  themeNames,
  themes,
  type Color,
  type Style,
  type Theme,
} from './theme.js';
import { agentInfo, choices, navigation, type State } from './model.js';
import { fit, next, targets, width, wrap } from './text.js';

type Hit =
  | { kind: 'nav' | 'fold' | 'option' | 'cursor'; index: number }
  | { kind: 'user' | 'link'; value: string; messageId?: number }
  | { kind: 'write'; messageId?: number }
  | {
      kind:
        | 'divider'
        | 'sidebar'
        | 'help'
        | 'theme'
        | 'undo-quote'
        | 'switch'
        | 'bottom';
    };

interface Span extends Style {
  text: string;
  color: Color;
  hit?: Hit;
}

type Row = Span[];

const span = (
  text: string,
  color: Color = 'text',
  hit?: Hit,
  bold = false,
  bg?: Color,
): Span => ({ text, color, bold, hit, bg });

function line(size: number, bg: Color, items: Row, hit?: Hit) {
  const row: Row = [];
  let left = size;
  for (const item of items) {
    if (left <= 0) break;
    const text = fit(item.text, left);
    if (!text) continue;
    row.push({ ...item, text, bg: item.bg ?? bg, hit: item.hit ?? hit });
    left -= width(text);
  }
  if (left > 0) row.push(span(' '.repeat(left), 'text', hit, false, bg));
  return row;
}

function ends(
  size: number,
  bg: Color,
  left: Span,
  right: Span | Row,
  hit?: Hit,
) {
  const end = Array.isArray(right) ? right : [right];
  const space = size - end.reduce((n, cell) => n + width(cell.text), 0);
  const text = fit(left.text, Math.max(0, space - 1));
  return line(
    size,
    bg,
    [
      { ...left, text },
      span(' '.repeat(Math.max(0, space - width(text)))),
      ...end,
    ],
    hit,
  );
}

export function hitAt(row: Row | undefined, x: number) {
  for (const cell of row ?? []) {
    x -= width(cell.text);
    if (x < 0) return cell.hit;
  }
}

export const splitWidth = 72;

/** Rendering and pointer input use the same zero-based terminal columns. */
export function panes(s: State, requested = s.sidebar) {
  if (s.width < splitWidth) {
    const side = s.focus === 'nav' && !s.overlay ? s.width : 0;
    return { side, main: s.width - side, start: 0, divider: undefined };
  }
  if (s.sidebarHidden && s.focus !== 'nav')
    return { side: 0, main: s.width, start: 0, divider: undefined };
  const side = Math.min(s.width - 48, Math.max(21, requested));
  const main = s.width - side - 1;
  const left = s.sidebarSide === 'left';
  return {
    side,
    main,
    start: left ? side + 1 : 0,
    divider: left ? side : main,
  };
}

// Rewrapping can change the number of rows below the reader by hundreds.
// Anchor the selected or first visible message, keeping a live view at the end.
export function sidebarScroll(before: State, after: State) {
  if (
    (!before.scroll && !before.selected) ||
    before.width < splitWidth ||
    panes(before).main === panes(after).main
  )
    return before.scroll;
  const old = screen(before);
  const anchor = [...old.bounds].find(([id, [, last]]) =>
    before.selected !== undefined ? id === before.selected : last >= old.first,
  );
  if (!anchor) return before.scroll;
  const [id, [start]] = anchor;
  const next = screen(after);
  const [first, last] = next.bounds.get(id)!;
  const top = Math.min(last, first + old.first - start);
  return Math.max(0, Math.min(next.maxScroll, next.maxScroll - top));
}

function sidebar(state: State, w: number, h: number, inputHeight: number) {
  const { snapshot, focus: panel, address, expanded } = state;
  const list: Row[] = [];
  const { items, index: nav } = navigation(state);
  const starts: number[] = [];
  const blank = () => line(w, 'sidebar', []);
  items.forEach((entry, i) => {
    const section = entry.kind === 'section';
    if (section) list.push(blank());
    starts.push(list.length);
    const selected = panel === 'nav' && nav === i;
    const open = expanded.has(entry.group);
    const current = section
      ? !open && address.startsWith(entry.group)
      : entry.address === address &&
        (entry.kind === 'channel' || entry.group === '@');
    const bg = selected ? 'focused' : current ? 'selected' : 'sidebar';
    const mark = selected ? '› ' : current ? '▌ ' : '  ';
    const hit = { kind: 'nav' as const, index: i };
    const toggle = { kind: 'fold' as const, index: i };
    const badge = (unread: number, otherwise = '') =>
      unread
        ? span(' ' + unread + ' ', 'background', undefined, true, 'accent')
        : span(otherwise ? ' ' + otherwise + ' ' : '', 'secondary');

    if (entry.kind !== 'person') {
      const dms = section && entry.group === '@';
      const unread = section ? (open ? 0 : entry.unread) : entry.channel.unread;
      const label = section
        ? dms
          ? 'DIRECT MESSAGES'
          : 'CHANNELS'
        : '# ' + entry.channel.id;
      const prefix = (section ? '' : '  ') + mark + (open ? '▾ ' : '▸ ');
      const count = section
        ? ''
        : entry.channel.members.length +
          (entry.channel.members.length === 1 ? ' member' : ' members');
      const showCount = count && width(prefix + label + count) + 3 <= w;
      const color = selected
        ? 'text'
        : current
          ? 'accent'
          : section
            ? 'muted'
            : 'text';
      const right = badge(unread, showCount ? count : '');
      list.push([
        span(
          prefix,
          selected || current ? 'accent' : 'secondary',
          toggle,
          false,
          bg,
        ),
        ...ends(
          w - width(prefix),
          bg,
          span(
            dms && width(label + right.text) + 5 > w ? 'DMs' : label,
            color,
            undefined,
            section || current || selected || !!unread,
          ),
          right,
          section ? toggle : hit,
        ),
      ]);
      if (
        section &&
        open &&
        !(dms ? snapshot?.contacts : snapshot?.channels)?.length
      )
        list.push(
          line(w, 'sidebar', [
            span(
              dms ? '    No contacts' : '    No native channels',
              'secondary',
            ),
          ]),
        );
      return;
    }

    const { id, contact } = entry;
    const roster = entry.group !== '@';
    const self = id === snapshot?.me.id;
    const unread = roster ? 0 : (contact?.unread ?? 0);
    const right = badge(unread, self ? 'you' : contact?.status);
    const label = mark + (roster ? '    ' : '') + '● ' + id;
    const wrapStatus = !unread && right.text && width(label + right.text) >= w;
    const role =
      contact?.kind === 'agent' && contact.writable ? contact.role : '';
    const model = clean(contact?.model ?? '').replaceAll('\n', ' ');
    const inline =
      role &&
      (roster || !model) &&
      width(label + ' · ' + role + right.text) < w;
    list.push(
      ends(
        w,
        bg,
        span(
          label + (inline ? ' · ' + role : ''),
          selected
            ? 'text'
            : current || self
              ? 'accent'
              : contact
                ? tint(contact)
                : 'muted',
          undefined,
          current || selected || !!unread,
        ),
        wrapStatus ? [] : right,
        hit,
      ),
    );
    if (wrapStatus) list.push(ends(w, bg, span(''), right, hit));
    if (!roster && role && !inline) {
      const details = [span('    ' + role, 'alternate')];
      const fits = width('    ' + role + ' · ' + model) <= w;
      if (model && fits)
        details.push(span(' · ', 'muted'), span(model, 'secondary'));
      list.push(line(w, bg, details, hit));
      if (model && !fits)
        list.push(line(w, bg, [span('    ' + model, 'secondary')], hit));
    }
  });
  // Keep the selection in view without stranding a model label above its owner.
  const end = starts[nav + 1] ?? list.length;
  const capacity = h - inputHeight;
  const first = Math.min(
    starts[nav],
    Math.min(end + 2, list.length) - capacity,
  );
  const top = first <= 0 ? 0 : (starts.find((row) => row >= first) ?? 0);
  const rows = list.slice(top, top + capacity);
  while (rows.length < capacity) rows.push(blank());
  rows.push(
    line(w, 'sidebar', [span('  Ctrl+K  Switch', 'secondary')], {
      kind: 'switch',
    }),
  );
  // Keep the identity block aligned with the entire multiline input.
  const identity = [
    span('  @' + (snapshot?.me.id ?? '…'), 'accent', undefined, true),
    span('  ·  you', 'secondary'),
  ];
  for (let i = 1; i < inputHeight; i++)
    rows.push(
      line(w, 'panel', i === Math.ceil(inputHeight / 2) ? identity : [], {
        kind: 'write',
      }),
    );
  return rows;
}

function tint(c: Contact): Color {
  if (c.status === 'running') return 'accent';
  if (
    ['review', 'paused', 'awaiting ack', 'dispatching', 'checking'].includes(
      c.status,
    )
  )
    return 'warning';
  return c.status === 'idle' ? 'info' : 'secondary';
}

const clock = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const date = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
});

export function links(state: State) {
  const message =
    state.messages.find((m) => m.id === state.selected) ??
    state.messages.at(-1);
  if (!message) return [];
  const main = panes(state).main || state.width;
  return body(message, main - 6).urls;
}

interface TimelineRow {
  spans: Row;
  message?: ChatMessage;
  last?: boolean;
}

const cache = new WeakMap<
  ChatMessage,
  { columns: number; rows: Row[]; urls: string[] }
>();

function body(message: ChatMessage, columns: number) {
  const cached = cache.get(message);
  if (cached?.columns === columns) return cached;
  const rendered = renderMarkdown(
    message.text ?? '[Message unavailable]',
    columns,
  );
  const rows = rendered.rows.map((row) => {
    const parts = [span('    ')];
    for (const { url, color, ...run } of row)
      parts.push({
        ...run,
        color: color ?? 'text',
        hit: url
          ? { kind: 'link', value: url, messageId: message.id }
          : undefined,
      });
    return parts;
  });
  const layout = { columns, rows, urls: rendered.urls };
  cache.set(message, layout);
  return layout;
}

function transcript(state: State, w: number) {
  const lines: TimelineRow[] = [];
  let day = '';
  for (const m of state.messages) {
    const when = date.format(m.at);
    if (when !== day) {
      lines.push({
        spans: [
          span(
            '  ──  ' +
              when +
              '  ' +
              '─'.repeat(Math.max(0, w - 10 - width(when))),
            'muted',
          ),
        ],
      });
      day = when;
    }
    const self = m.from === '@' + state.snapshot?.me.id;
    const color = self
      ? 'accent'
      : m.from.charCodeAt(1) % 2
        ? 'alternate'
        : 'info';
    const who: Hit = { kind: 'user', value: m.from, messageId: m.id };
    lines.push({
      message: m,
      spans: [
        span('  ' + m.from, color, who, true),
        span('   ' + clock.format(m.at), 'muted'),
        span('  ·  ' + m.id, 'muted'),
      ],
    });
    for (const spans of body(m, w - 6).rows) lines.push({ message: m, spans });
    lines[lines.length - 1].last = true;
    lines.push({ spans: [] });
  }
  return lines;
}

function composerHint(state: State) {
  const { address, snapshot, draft } = state;
  if (state.notice) return state.notice;
  if (state.readOnly) return 'Read-only preview';
  if (state.sending) return 'Sending…';
  if (state.connection !== 'Online')
    return state.offlineAttempt
      ? 'Reconnecting · draft not sent'
      : state.connection + ' to Octagon…';
  if (state.offlineAttempt) return 'Back online · press Enter to send';
  if (state.scroll) return 'Viewing history   ↓ Return to latest';
  if (!address || !snapshot) return '';
  if (draft.startsWith('/') && !draft.startsWith('//'))
    return 'Command   ·   /help for details';
  const channel = snapshot.channels.find((r) => '#' + r.id === address);
  if (!channel) {
    const c = snapshot.contacts.find((c) => '@' + c.id === address);
    if (!c?.writable) return 'Read-only contact';
    if (c.kind === 'human') return 'Private message';
    return [
      'Private message',
      c.wake ? 'wake requested on send' : 'no automatic wake',
      c.command ? 'tasks allowed' : 'chat only',
    ].join('   ·   ');
  }
  if (!channel.mentions) return 'Channel mentions disabled';
  try {
    const { mentions, wake } = targets(snapshot, address, draft);
    if (mentions.length)
      return (wake ? 'Addressing   ' : 'Running only   ') + mentions.join('  ');
  } catch (e) {
    if (e instanceof Error) return e.message;
  }
  return '@mention to notify   ·   plain posts are passive';
}

// Keyboard and mouse movement use the same wrapped rows as the composer.
export function draftLayout(state: State, w = panes(state).main) {
  const lines = wrap(state.draft, w - 7);
  const current = lines.findLastIndex((l) => l.offset <= state.cursor);

  function cursorAt(row: number, column: number) {
    const { offset, text } = lines[row];
    let i = 0;
    while (i < text.length && column > 0) {
      const end = next(text, i);
      column -= width(text.slice(i, end));
      // A soft wrap shares its end position with the next row's start.
      if (column < 0 || offset + end === lines[row + 1]?.offset) break;
      i = end;
    }
    return offset + i;
  }

  return { lines, current, cursorAt };
}

function composer(state: State, w: number) {
  const rows: Row[] = [];
  const { draft, cursor, address } = state;
  const writing = state.focus === 'write' && !state.overlay;
  const status = composerHint(state);
  const warning =
    state.notice || state.readOnly || state.connection !== 'Online';
  rows.push(
    line(
      w,
      'background',
      [span('  ' + status, warning ? 'warning' : 'secondary')],
      state.scroll ? { kind: 'bottom' } : { kind: 'write' },
    ),
  );
  const { lines, current } = draftLayout(state, w);
  const top = Math.max(0, current - 2);
  lines.slice(top, top + 3).forEach(({ text, offset }, i) => {
    const cells = [
      span(
        i + top === 0 ? '  ›  ' : '     ',
        writing ? 'accent' : 'muted',
        undefined,
        true,
      ),
    ];
    const position = cursor - offset;
    if (writing && i + top === current) {
      const after = next(text, position);
      cells.push(
        span(text.slice(0, position)),
        span(
          text.slice(position, after) || ' ',
          'background',
          undefined,
          false,
          'accent',
        ),
        span(text.slice(after)),
      );
    } else cells.push(span(text));
    if (!draft)
      cells.push(
        span('Message ' + (address || '…') + '   / for commands', 'muted'),
      );
    rows.push(line(w, 'panel', cells, { kind: 'cursor', index: top + i }));
  });
  return rows;
}

function popupTitle(state: State) {
  const { overlay } = state;
  switch (overlay?.kind) {
    case 'switch':
      return 'Switch  ›  ' + overlay.query + '▏';
    case 'profile':
      return agentInfo(state, overlay.address);
    case 'links':
      return 'Open link';
    case 'notice':
      return overlay.title;
    case 'theme':
      return 'Theme   ·   Live preview';
    default:
      return 'Tab to complete';
  }
}

// Notices share the remaining rows with the transcript. Use the same scroll
// limit for rendering and keyboard input, including after a terminal resize.
export function noticeLayout(
  state: State,
  text: string,
  w = panes(state).main,
  available = state.height - 3 - composer(state, w).length,
) {
  const lines = wrap(clean(text), Math.max(1, w - 4));
  const limit = Math.max(0, lines.length - Math.max(1, available - 1));
  return { lines, limit, top: Math.min(state.option, limit) };
}

function popup(state: State, w: number, available: number) {
  const { overlay, option } = state;
  const options = choices(state);
  const rows: Row[] = [];
  if (!overlay && !options.length) return rows;
  const title = popupTitle(state);
  rows.push(
    ends(
      w,
      'focused',
      span('  ' + title, 'accent', undefined, true),
      span(' Esc  ', 'secondary'),
    ),
  );
  if (overlay?.kind === 'notice') {
    const { lines, top } = noticeLayout(state, overlay.text, w, available);
    if (lines.length >= available)
      rows[0] = ends(
        w,
        'focused',
        span('  ' + title, 'accent', undefined, true),
        span(' ↑↓ ' + (top + 1) + '/' + lines.length + '  Esc  ', 'secondary'),
      );
    for (const { text } of lines.slice(top, top + available - 1))
      rows.push(line(w, 'panel', [span('  ' + text)]));
  } else {
    // Show the selected destination across lines even on narrow terminals.
    const preview =
      overlay?.kind === 'links' ? wrap(overlay.urls[option], w - 2) : [];
    const extra = Math.min(available - 2, Math.max(0, preview.length - 1));
    const n = Math.min(6, available - 1 - extra);
    const start = Math.max(0, option - n + 1);
    options.slice(start, start + n).forEach(({ label, hint }, i) => {
      const active = i + start === option;
      if (active && extra) {
        for (let j = 0; j <= extra; j++) {
          const part =
            j === extra ? label.slice(preview[j].offset) : preview[j].text;
          rows.push(
            line(w, 'selected', [span((j ? '  ' : '› ') + part, 'accent')], {
              kind: 'option',
              index: option,
            }),
          );
        }
        return;
      }
      rows.push(
        line(
          w,
          active ? 'selected' : 'panel',
          [
            span((active ? '› ' : '  ') + label, active ? 'accent' : 'text'),
            span('   ' + hint, 'secondary'),
          ],
          { kind: 'option', index: i + start },
        ),
      );
    });
    if (!options.length)
      rows.push(line(w, 'panel', [span('  No matches', 'secondary')]));
  }
  return rows;
}

function footer({ width: w, focus, overlay, quoteUndo, cursor }: State) {
  const tips = (text: string) =>
    line(w, 'sidebar', [span('  ' + text, 'secondary')], { kind: 'help' });
  if (overlay?.kind === 'theme')
    return tips('↑↓ Preview   Enter Save   Esc Cancel');
  if (overlay?.kind === 'notice') return tips('↑↓ Scroll    Esc Close');
  if (overlay) return tips('↑↓ Select    Enter Choose    Esc Close');
  if (focus === 'nav')
    return tips(
      '← Collapse  → Expand  ↑↓ Move  Enter Open  Ctrl+P Profile  Esc Write',
    );
  if (focus === 'thread')
    return tips(
      '↑↓ Select    Enter Reply    Ctrl+P Profile    Ctrl+O Link    Esc Write',
    );
  if (quoteUndo?.length === cursor)
    return line(w, 'sidebar', [
      span('  Backspace Undo quote', 'accent', { kind: 'undo-quote' }),
      span(
        '   Enter Send   Shift+Enter New line   Ctrl+U Clear draft',
        'secondary',
      ),
    ]);
  if (w < 60) return tips('Enter Send  Shift+Enter New line');

  const keys =
    '  Enter Send   Shift+Enter New line' +
    (w >= 88 ? '   Tab Focus   Ctrl+K Switch' : '') +
    '   F1 Help';
  const shortcut = '   F2 Theme';
  const quit = '   Ctrl+C Quit';
  const items = [span(keys, 'secondary')];
  if (width(keys + shortcut + quit) <= w)
    items.push(span(shortcut, 'secondary', { kind: 'theme' }));
  items.push(span(quit, 'secondary'));
  return line(w, 'sidebar', items, { kind: 'help' });
}

export function screen(state: State) {
  const {
    width: w,
    height: h,
    address,
    connection,
    snapshot,
    focus: panel,
  } = state;
  const rows: Row[] = [];
  const visible: number[] = [];
  const bounds = new Map<number, [number, number]>();
  const view = { rows, visible, bounds, maxScroll: 0, first: 0, count: 0 };
  if (w < 40 || h < 12) {
    rows.push(
      line(w, 'background', [span(' Resize to at least 40 × 12', 'warning')]),
    );
    return view;
  }
  const { side, main } = panes(state);
  const railOnly = side === w;
  const channel = snapshot?.channels.find((r) => '#' + r.id === address);
  const input = railOnly ? [] : composer(state, main);
  const navigation = side ? sidebar(state, side, h - 2, input.length || 2) : [];
  const tag = state.readOnly ? '  PREVIEW' : '';
  const label = address
    ? channel
      ? '# ' + channel.id
      : '@' + address.slice(1)
    : 'Chat';
  const status = [
    span(
      '● ' + connection + '  ',
      connection === 'Online' ? 'accent' : 'warning',
    ),
  ];
  if (!state.overlay && w >= 48)
    status.unshift(
      span(
        'Ctrl+B' +
          (w < 60 ? '' : side ? ' Hide sidebar' : ' Show sidebar') +
          '   ',
        'secondary',
        { kind: 'sidebar' },
      ),
    );
  rows.push(
    ends(
      w,
      'panel',
      span(
        '  OCTAGON    ' + (railOnly ? 'Conversations' : label) + tag,
        'accent',
        undefined,
        true,
      ),
      status,
      { kind: 'switch' },
    ),
  );
  if (railOnly) rows.push(...navigation);
  else {
    const dm = snapshot?.contacts.find((c) => '@' + c.id === address);
    const meta = channel
      ? [
          channel.name,
          channel.visibility,
          channel.members.length + ' members',
        ].join('   ·   ')
      : dm
        ? [dm.name, dm.role, dm.model, dm.status]
            .filter(Boolean)
            .join('   ·   ')
        : '';
    const content = [
      line(
        main,
        'background',
        [span('  ' + meta, 'secondary')],
        address.startsWith('@')
          ? { kind: 'user', value: address }
          : { kind: 'write' },
      ),
    ];
    const available = h - 3 - input.length;
    const menu = popup(state, main, available);
    const count = available - menu.length;
    const lines = transcript(state, main);
    view.count = count;
    view.maxScroll = Math.max(0, lines.length - count);
    view.first = Math.max(0, view.maxScroll - state.scroll);
    lines.forEach(({ message }, i) => {
      if (message)
        bounds.set(message.id, [bounds.get(message.id)?.[0] ?? i, i]);
    });
    if (!lines.length && count > 0) {
      const welcome = state.loading
        ? 'Loading messages…'
        : !snapshot
          ? 'Connecting to Octagon…'
          : !address
            ? 'No native channels or contacts'
            : channel
              ? 'Welcome to ' + address
              : 'Private conversation with ' + address;
      const tip = channel?.mentions
        ? 'Type @ to choose who to notify.'
        : 'Only participants can read this conversation.';
      const centered = (s: string) =>
        ' '.repeat(Math.max(1, Math.floor((main - width(s)) / 2))) + s;
      for (let i = 0; i < count; i++) {
        const n = i - Math.floor(count / 2);
        content.push(
          line(
            main,
            'background',
            n === -1
              ? [span(centered(welcome), 'text', undefined, true)]
              : n === 0 && address && !state.loading
                ? [span(centered(tip), 'secondary')]
                : [],
            { kind: 'write' },
          ),
        );
      }
    } else {
      for (const { spans, message, last } of lines.slice(
        view.first,
        view.first + count,
      )) {
        if (message && last && message.from !== '@' + snapshot?.me.id)
          visible.push(message.id);
        content.push(
          line(
            main,
            message && panel === 'thread' && message.id === state.selected
              ? 'focused'
              : 'background',
            spans,
            { kind: 'write', messageId: message?.id },
          ),
        );
      }
      while (content.length <= count)
        content.push(line(main, 'background', [], { kind: 'write' }));
    }
    content.push(...menu, ...input);
    const divider = span('│', 'muted', { kind: 'divider' }, false, 'sidebar');
    content.forEach((row, i) => {
      if (!side) rows.push(row);
      else if (state.sidebarSide === 'right')
        rows.push([...row, divider, ...navigation[i]]);
      else rows.push([...navigation[i], divider, ...row]);
    });
  }
  rows.push(footer(state));
  return view;
}

export function Screen({
  state,
  theme = themes[
    state.overlay?.kind === 'theme' ? themeNames[state.option] : state.theme
  ].colors,
}: {
  state: State;
  theme?: Theme;
}) {
  return (
    <Box flexDirection="column" width={state.width}>
      {screen(state).rows.map((row, i) => (
        <Text key={i} wrap="truncate-end">
          {row.map((cell, j) => (
            <Text
              key={j}
              color={theme[cell.color]}
              backgroundColor={cell.bg && theme[cell.bg]}
              bold={cell.bold}
              italic={cell.italic}
              strikethrough={cell.strikethrough}
              underline={cell.underline}
            >
              {cell.text}
            </Text>
          ))}
        </Text>
      ))}
    </Box>
  );
}
