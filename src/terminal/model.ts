import type {
  ChatChannel,
  ChatMessage,
  ChatSnapshot,
  Contact,
} from '../chat-types.js';
import { members } from './text.js';
import { themeNames, themes, type ThemeName } from './theme.js';

export type Focus = 'write' | 'nav' | 'thread';

export type SidebarSide = 'left' | 'right';

export function sidebarSide(value: string = 'left'): SidebarSide {
  if (value === 'left' || value === 'right') return value;
  throw new Error('Choose left or right for the sidebar.');
}

export function sidebarDelay(value: string): number {
  const seconds = value.trim().toLowerCase();
  if (seconds === 'off') return 0;
  if (seconds === 'on') return 10;
  if (/^\d+$/.test(seconds) && Number(seconds) <= 86400) return Number(seconds);
  throw new Error('Use /sidebar auto off or a delay of 1 to 86400 seconds.');
}

export type Overlay =
  | { kind: 'theme' }
  | { kind: 'switch'; query: string }
  | { kind: 'profile'; address: string; channel?: string }
  | { kind: 'notice'; title: string; text: string }
  | { kind: 'links'; urls: string[] };

export interface State {
  width: number;
  height: number;
  sidebar: number;
  sidebarSide: SidebarSide;
  sidebarHidden: boolean;
  sidebarAutoHide: number;
  theme: ThemeName;
  snapshot?: ChatSnapshot;
  connection: 'Connecting' | 'Online' | 'Reconnecting';
  offlineAttempt: boolean;
  address: string;
  focus: Focus;
  nav: string;
  expanded: ReadonlySet<string>;
  messages: ChatMessage[];
  before?: number;
  loading: boolean;
  sending: boolean;
  scroll: number;
  selected?: number;
  draft: string;
  cursor: number;
  quoteUndo?: { length: number; cursor: number };
  overlay?: Overlay;
  option: number;
  dismissed: boolean;
  notice: string;
  bell: boolean;
  readOnly: boolean;
}

export interface Choice {
  label: string;
  hint: string;
  action: 'go' | 'insert' | 'command' | 'open';
  value: string;
}

export const commands = [
  ['/join', 'Switch to a channel · /join workshop'],
  ['/msg', 'Open a DM · /msg agent [message]'],
  ['/status', 'Show agent activity · /status [agent]'],
  ['/info', 'Inspect a participant · /info agent'],
  ['/wake', 'Check pending channel mail · /wake agent'],
  ['/pause', 'Pause automatic wakes globally · /pause agent'],
  ['/resume', 'Resume automatic wakes globally · /resume agent'],
  ['/sidebar', 'Ctrl+B toggles · left, right, show, hide, auto 10 or auto off'],
  ['/theme', 'Preview themes with F2 or choose one · /theme ocean'],
  ['/bell', 'Toggle the new message bell'],
  ['/help', 'Show keys and commands'],
  ['/quit', 'Close chat'],
];

export const help = [
  'Select a channel or person with a click or Ctrl+K. Right-click a person for actions.',
  'Plain posts are passive. A DM or explicit channel @mention requests a wake if permitted.',
  '@everyone addresses all eligible agents in the channel. @here addresses known running agents without waking them.',
  'Enter sends · Shift+Enter or Ctrl+J inserts a line · Tab completes or moves focus',
  '↑ ↓ select · PgUp PgDn scroll · Esc returns to writing · Ctrl+C quits',
  'Click in chat to resume writing. Right-click a message to quote it.',
  'Ctrl+P opens a profile · Enter on a message quotes it · Ctrl+O opens its links',
  'Backspace immediately after quoting restores your draft. Ctrl+U clears the whole draft.',
  'Ctrl+B shows or hides the sidebar. /sidebar auto 10 hides it after 10 seconds.',
  'In the sidebar, → expands and ← collapses. Click either heading or a channel triangle to toggle.',
  'Drag the divider or press Ctrl+← / Ctrl+→ to resize. Control results stay private.',
  '',
  ...commands.map(([cmd, desc]) => cmd + '   ' + desc),
].join('\n');

export function conversations(snapshot?: ChatSnapshot) {
  if (!snapshot) return [];
  return [
    ...snapshot.channels.map((r) => ({ ...r, address: '#' + r.id })),
    ...snapshot.contacts.map((c) => ({ ...c, address: '@' + c.id })),
  ];
}

export type SidebarEntry = { key: string; group: string } & (
  | { kind: 'channel'; address: string; channel: ChatChannel }
  | { kind: 'section'; group: '#' | '@'; unread: number }
  | { kind: 'person'; address: string; id: string; contact?: Contact }
);

// A contact can appear under several channels and in DMs. Keep the cursor
// on the same occurrence across activity updates and roster changes.
export function navigation({ snapshot, expanded, nav, address }: State) {
  const items: SidebarEntry[] = [];
  const contacts = new Map(snapshot?.contacts.map((c) => [c.id, c]));
  const person = (group: string, id: string) => {
    const dm = '@' + id;
    items.push({
      kind: 'person',
      key: group === '@' ? dm : group + dm,
      group,
      address: dm,
      id,
      contact: contacts.get(id),
    });
  };
  const channels = snapshot?.channels ?? [];
  items.push({
    kind: 'section',
    key: '#',
    group: '#',
    unread: channels.reduce((sum, c) => sum + c.unread, 0),
  });
  if (expanded.has('#')) {
    for (const channel of channels) {
      const key = '#' + channel.id;
      items.push({ kind: 'channel', key, group: key, address: key, channel });
      if (expanded.has(key)) for (const id of channel.members) person(key, id);
    }
  }
  items.push({
    kind: 'section',
    key: '@',
    group: '@',
    unread: snapshot?.contacts.reduce((sum, c) => sum + c.unread, 0) ?? 0,
  });
  if (expanded.has('@')) for (const id of contacts.keys()) person('@', id);

  const target = nav || address;
  const key = target.startsWith('#') && !expanded.has('#') ? '#' : target;
  let index = items.findIndex((item) => item.key === key);
  if (index < 0 && key.includes('@')) {
    const parent = key.slice(0, key.indexOf('@')) || '@';
    index = items.findIndex((item) => item.key === parent);
  }
  if (index < 0)
    index = Math.max(
      0,
      items.findIndex((item) => item.key === address),
    );
  return { items, index, selected: items[index] };
}

export function controlChannel(
  state: State,
  actor?: string,
  address = state.address,
) {
  return state.snapshot?.channels.find(
    (channel) =>
      channel.prefix &&
      (!actor || channel.members.includes(actor)) &&
      (address.startsWith('@') || address === '#' + channel.id),
  );
}

export function completion(state: State) {
  if (state.dismissed || state.focus !== 'write' || state.overlay) return;
  const line = state.draft.slice(0, state.cursor);
  const cmd = /^\/[a-z]*$/i.exec(line);
  if (cmd) return cmd[0];
  const argument =
    /^\/(join|msg|wake|pause|resume|info|status|theme|sidebar) +([@#]?[a-z0-9_]*)$/i.exec(
      line,
    );
  if (argument) return argument[2];
  if (
    !state.snapshot?.channels.find((r) => '#' + r.id === state.address)
      ?.mentions
  )
    return;
  return /(?:^|\s)(@[a-z0-9_]*)$/i.exec(line)?.[1];
}

export function choices(state: State): Choice[] {
  const { snapshot, overlay } = state;
  if (overlay?.kind === 'theme') {
    const longest = Math.max(
      ...themeNames.map((name) => themes[name].name.length),
    );
    return themeNames.map((name) => ({
      label: (themes[name].name + (state.theme === name ? ' ✓' : '')).padEnd(
        longest + 2,
      ),
      hint: themes[name].hint,
      action: 'command',
      value: '/theme ' + name,
    }));
  }
  if (!snapshot) return [];
  if (overlay) {
    if (overlay.kind === 'notice') return [];
    if (overlay.kind === 'switch') {
      const term = overlay.query.toLowerCase();
      return conversations(snapshot)
        .filter((c) => (c.address + ' ' + c.name).toLowerCase().includes(term))
        .map((c) => ({
          label: c.address,
          hint: c.name,
          action: 'go',
          value: c.address,
        }));
    }
    if (overlay.kind === 'links')
      return overlay.urls.map((value) => ({
        label: value,
        hint: 'Open',
        action: 'open',
        value,
      }));
    const id = overlay.address.slice(1);
    const contact = snapshot.contacts.find((c) => c.id === id);
    if (!contact) return [];
    const result: Choice[] = [
      {
        label: 'Direct message',
        hint: contact.writable ? 'Open chat' : 'Read only',
        action: 'go',
        value: overlay.address,
      },
    ];
    const channel = controlChannel(state, id, overlay.channel);
    if (channel && contact.kind === 'agent') {
      const action = (label: string, hint: string, verb: string) =>
        result.push({
          label,
          hint,
          action: 'command',
          value: '/' + verb + ' ' + id,
        });
      action('Check status', '#' + channel.id, 'status');
      if (!state.readOnly) {
        if (contact.wake && channel.mentions)
          action('Wake for pending mail', '#' + channel.id, 'wake');
        if (contact.admin) {
          if (contact.status === 'paused')
            action('Resume wakes', 'All channels', 'resume');
          else action('Pause wakes', 'All channels', 'pause');
        }
      }
    }
    return result;
  }
  const term = completion(state);
  if (term === undefined) return [];
  const matches = (items: string[][]): Choice[] =>
    items
      .filter(
        ([label]) => label.startsWith(term.toLowerCase()) && label !== term,
      )
      .map(([label, hint]) => ({
        label,
        hint,
        action: 'insert',
        value: label,
      }));
  if (term.startsWith('/')) return matches(commands);
  if (state.draft.startsWith('/sidebar '))
    return matches([
      ['show', 'Open the sidebar'],
      ['hide', 'Use the full width for chat'],
      ['auto', 'Hide after a delay · /sidebar auto 10 or /sidebar auto off'],
      ['left', 'Move to the left'],
      ['right', 'Move to the right'],
    ]);
  if (state.draft.startsWith('/theme '))
    return matches(themeNames.map((name) => [name, themes[name].hint]));
  if (state.draft.startsWith('/join '))
    return matches(
      snapshot.channels.map((r) => [
        (term.startsWith('#') ? '#' : '') + r.id,
        r.name,
      ]),
    );
  if (/^\/(msg|wake|pause|resume|info|status) /.test(state.draft))
    return matches(
      snapshot.contacts.map((c) => [
        (term.startsWith('@') ? '@' : '') + c.id,
        c.status,
      ]),
    );
  return matches([
    ...members(snapshot, state.address).map((c) => ['@' + c.id, c.status]),
    ['@everyone', 'All agents'],
    ['@here', 'Only running agents'],
  ]);
}

export function agentInfo(state: State, address: string) {
  const agent = state.snapshot?.contacts.find((c) => '@' + c.id === address);
  if (!agent) return address;
  return [
    address,
    agent.role,
    ...(agent.model ? [agent.model] : []),
    agent.status,
    agent.command ? 'you can assign tasks' : 'conversation only',
  ].join('  ·  ');
}
