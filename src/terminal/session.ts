import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createStore } from 'zustand/vanilla';
import type { ChatSnapshot } from '../chat-types.js';
import {
  ConnectionError,
  type OctagonClient,
  type Post,
} from '../client/octagon.js';
import { clean, type Input, type Mouse } from './input.js';
import {
  choices,
  commands,
  completion,
  controlChannel,
  conversations,
  help,
  navigation,
  sidebarDelay,
  sidebarSide,
  type Overlay,
  type SidebarEntry,
  type SidebarSide,
  type State,
} from './model.js';
import {
  draftLayout,
  hitAt,
  links,
  noticeLayout,
  panes,
  screen,
  sidebarScroll,
  splitWidth,
} from './screen.js';
import { next, previous, targets, width } from './text.js';
import { themeName, themeNames, type ThemeName } from './theme.js';

interface Options {
  width: number;
  height: number;
  sidebarSide?: SidebarSide;
  sidebarAutoHide?: number;
  saveSidebarAutoHide?: (seconds: number) => void;
  theme?: ThemeName;
  saveTheme?: (name: ThemeName) => void;
  channel?: string;
  user?: string;
  readOnly?: boolean;
  bell?: boolean;
  ring: () => void;
  open: (url: string) => void;
  quit: () => void;
}

function problem(e: unknown) {
  return clean(e instanceof Error ? e.message : 'Operation failed');
}

const editing = {
  option: 0,
  dismissed: false,
  offlineAttempt: false,
  quoteUndo: undefined,
  notice: '',
  overlay: undefined,
  focus: 'write' as const,
};

export function session(api: OctagonClient, options: Options) {
  const store = createStore<State>(() => ({
    width: options.width,
    height: options.height,
    sidebar: 36,
    sidebarSide: options.sidebarSide ?? 'left',
    sidebarHidden: false,
    sidebarAutoHide: options.sidebarAutoHide ?? 0,
    theme: options.theme ?? 'octagon',
    connection: 'Connecting',
    address: '',
    nav: '',
    expanded: new Set(['#']),
    messages: [],
    loading: false,
    sending: false,
    scroll: 0,
    draft: '',
    cursor: 0,
    bell: !!options.bell,
    readOnly: !!options.readOnly,
    ...editing,
  }));
  const get = store.getState;
  const set = store.setState;
  const drafts = new Map<string, { draft: string; cursor: number }>();
  const retries = new Map<string, Post>();
  const closed = new AbortController();
  let revision = 0;
  let refreshed = 0;
  let dragging = false;
  let preferredColumn: number | undefined;
  let retryHistory: NodeJS.Timeout | undefined;
  const acknowledged = new Set<number>();
  let acknowledging = false;
  let hideTimer: NodeJS.Timeout | undefined;

  function autoHideDelay(s: State) {
    if (
      !s.sidebarAutoHide ||
      s.connection === 'Connecting' ||
      s.overlay ||
      s.focus === 'nav'
    )
      return 0;
    return panes(s).divider === undefined ? 0 : s.sidebarAutoHide;
  }

  function scheduleHide() {
    clearTimeout(hideTimer);
    const seconds = autoHideDelay(get());
    if (seconds && !dragging && !closed.signal.aborted)
      hideTimer = setTimeout(() => showSidebar(false), seconds * 1000);
  }

  // Messages and typing are independent of activity in the sidebar.
  const unsubscribe = store.subscribe((s, prev) => {
    if (
      autoHideDelay(s) !== autoHideDelay(prev) ||
      s.sidebar !== prev.sidebar ||
      s.sidebarSide !== prev.sidebarSide ||
      s.address !== prev.address
    )
      scheduleHide();
  });

  function showSidebar(show: boolean) {
    const s = get();
    dragging = false;
    let focus = s.focus;
    if (show && s.width < splitWidth) focus = 'nav';
    if (!show && s.focus === 'nav') focus = s.selected ? 'thread' : 'write';
    const update = {
      sidebarHidden: s.width < splitWidth ? s.sidebarHidden : !show,
      focus,
    };
    if (s.sidebarHidden === update.sidebarHidden && s.focus === focus) {
      scheduleHide();
      return;
    }
    set({ ...update, scroll: sidebarScroll(s, { ...s, ...update }) });
  }

  function configureSidebar(arg: string) {
    const s = get();
    if (arg === 'show' || arg === 'hide' || arg === 'toggle') {
      showSidebar(arg === 'toggle' ? !panes(s).side : arg === 'show');
      return;
    }
    const auto = /^auto(?:\s+(.+))?$/.exec(arg);
    if (auto) {
      const seconds = sidebarDelay(auto[1] ?? 'on');
      set({
        sidebarAutoHide: seconds,
        notice: seconds
          ? 'Sidebar auto-hide · ' + seconds + 's'
          : 'Sidebar auto-hide off',
      });
      if (s.width >= splitWidth) showSidebar(true);
      try {
        options.saveSidebarAutoHide?.(seconds);
      } catch {
        set({
          notice:
            'Auto-hide changed for this session only. Could not save preference.',
        });
      }
      return;
    }
    const side = arg
      ? sidebarSide(arg)
      : s.sidebarSide === 'left'
        ? 'right'
        : 'left';
    set({ sidebarSide: side });
    if (s.width >= splitWidth) showSidebar(true);
  }

  function overlay(value?: Overlay) {
    const option =
      value?.kind === 'theme' ? themeNames.indexOf(get().theme) : 0;
    set({ overlay: value, option, dismissed: true });
  }

  function report(title: string, text: string) {
    overlay({ kind: 'notice', title, text });
  }

  function current() {
    return conversations(get().snapshot).find(
      (c) => c.address === get().address,
    );
  }

  function go(address: string, nav = address) {
    const s = get();
    if (!conversations(s.snapshot).some((c) => c.address === address)) {
      set({ notice: 'Conversation unavailable' });
      return;
    }
    if (address === s.address) {
      set({ ...editing, nav, scroll: 0 });
      return;
    }
    drafts.set(s.address, { draft: s.draft, cursor: s.cursor });
    revision++;
    refreshed = 0;
    acknowledged.clear();
    set({
      ...editing,
      ...(drafts.get(address) ?? { draft: '', cursor: 0 }),
      address,
      nav,
      scroll: 0,
      selected: undefined,
      messages: [],
      before: undefined,
      loading: false,
    });
    void load();
  }

  async function load(older = false) {
    const { address, loading, before } = get();
    if (!address || loading || (older && !before)) return;
    const version = revision;
    const target = current()?.latest ?? 0;
    clearTimeout(retryHistory);
    set({ loading: true });
    try {
      const page = await api.history(address, older ? before : undefined);
      if (version !== revision) return;
      const s = get();
      const messages = page.messages.reverse();
      // Newest and older pages may meet after a burst of more than 50 sends.
      const retain =
        older ||
        !page.next_before ||
        s.messages.some((m) => m.id === messages[0]?.id);
      const byId = new Map((retain ? s.messages : []).map((m) => [m.id, m]));
      for (const m of messages) byId.set(m.id, m);
      if (!older) refreshed = Math.max(target, messages.at(-1)?.id ?? 0);
      const preserve =
        !older && retain && s.messages.length > 0 && page.next_before;
      const update = {
        messages: [...byId.values()].sort((a, b) => a.id - b.id),
        before: preserve ? s.before : page.next_before,
        loading: false,
      };
      const extra =
        s.scroll && !older && retain
          ? screen({ ...s, ...update }).maxScroll - screen(s).maxScroll
          : 0;
      set({ ...update, scroll: Math.max(0, s.scroll + extra) });
      if ((current()?.latest ?? 0) > refreshed) void load();
    } catch (e) {
      if (version !== revision || closed.signal.aborted) return;
      set({ loading: false, notice: 'History unavailable · ' + problem(e) });
      retryHistory = setTimeout(() => void load(older), 3000);
    }
  }

  async function markVisible() {
    const s = get();
    if (
      acknowledging ||
      s.readOnly ||
      s.overlay ||
      !current()?.unread ||
      s.connection !== 'Online'
    )
      return;
    const ids = screen(s)
      .visible.filter((id) => !acknowledged.has(id))
      .slice(0, 100);
    if (!ids.length) return;
    acknowledging = true;
    const version = revision;
    try {
      await api.acknowledge(ids);
      if (revision === version) ids.forEach((id) => acknowledged.add(id));
    } catch (e) {
      if (version === revision && !closed.signal.aborted)
        set({ notice: 'Could not mark messages read · ' + problem(e) });
    } finally {
      acknowledging = false;
    }
  }

  function accept(snapshot: ChatSnapshot) {
    const s = get();
    if (
      (options.user && snapshot.me.id !== options.user) ||
      (s.snapshot && snapshot.me.id !== s.snapshot.me.id)
    )
      throw new ConnectionError('Token belongs to another participant.', true);
    const items = conversations(snapshot);
    const old = conversations(s.snapshot);
    if (
      s.bell &&
      old.length &&
      items.some(
        (c) =>
          c.unread > (old.find((o) => o.address === c.address)?.unread ?? 0),
      )
    )
      options.ring();
    const address = s.address || options.channel || items[0]?.address;
    const changed = s.connection !== 'Online';
    if (
      !s.snapshot &&
      options.channel &&
      !items.some((c) => c.address === options.channel)
    )
      throw new ConnectionError(
        'The requested native conversation is unavailable.',
        true,
      );
    const expanded = new Set(
      snapshot.channels
        .map((c) => '#' + c.id)
        .concat('#', '@')
        .filter((key) => s.expanded.has(key)),
    );
    const nav = navigation({ ...s, snapshot, expanded }).selected.key;
    set({ snapshot, expanded, nav, connection: 'Online' });
    if (address && !items.some((c) => c.address === address)) {
      revision++;
      set({
        ...editing,
        address: '',
        messages: [],
        draft: '',
        cursor: 0,
        loading: false,
        notice: 'Conversation unavailable. Choose another with Ctrl+K.',
      });
    } else if (address !== s.address && address) go(address);
    else if (changed || (current()?.latest ?? 0) > refreshed) void load();
  }

  async function connect() {
    while (!closed.signal.aborted) {
      try {
        for await (const snapshot of api.events()) accept(snapshot);
      } catch (e) {
        if (e instanceof ConnectionError && e.fatal) throw e;
      }
      if (closed.signal.aborted) return;
      set({ connection: 'Reconnecting' });
      await delay(2000, undefined, { signal: closed.signal }).catch(() => {});
    }
  }

  function edit(text: string, from = get().cursor, to = get().cursor) {
    const { draft } = get();
    const result = draft.slice(0, from) + text + draft.slice(to);
    if (result.length > 16000) {
      set({ notice: 'Message limit is 16,000 characters' });
      return false;
    }
    set({ ...editing, draft: result, cursor: from + text.length });
    return true;
  }

  function profile(address: string, channel?: string) {
    const { snapshot } = get();
    const contact = snapshot?.contacts.find((c) => '@' + c.id === address);
    if (contact) overlay({ kind: 'profile', address, channel });
    else if (snapshot && address === '@' + snapshot.me.id)
      report(address, snapshot.me.name + ' · ' + snapshot.me.role);
    else report(address, 'No direct contact available.');
  }

  function quote(id: number) {
    const message = get().messages.find((m) => m.id === id);
    if (!message) return;
    const excerpt = clean(message.text ?? '').split('\n')[0];
    const text =
      '> ' +
      message.from +
      ' · ' +
      id +
      ' — ' +
      Array.from(excerpt).slice(0, 100).join('') +
      '\n';
    const { cursor } = get();
    if (edit(text, 0, 0))
      set({ scroll: 0, quoteUndo: { length: text.length, cursor } });
  }

  function undoQuote() {
    const { draft, quoteUndo } = get();
    if (quoteUndo)
      set({
        ...editing,
        draft: draft.slice(quoteUndo.length),
        cursor: quoteUndo.cursor,
      });
  }

  async function send() {
    const s = get();
    if (s.readOnly)
      throw new Error(
        'Read-only preview. Restart without --read-only to send.',
      );
    if (!s.address || !s.snapshot)
      throw new Error('Choose a conversation with Ctrl+K.');
    const contact = s.snapshot.contacts.find((c) => '@' + c.id === s.address);
    if (contact && !contact.writable)
      throw new Error('This conversation is read only.');
    if (s.connection !== 'Online') {
      set({ offlineAttempt: true });
      return;
    }
    const text = s.draft.startsWith('//') ? s.draft.slice(1) : s.draft;
    const prior = retries.get(s.address);
    const post =
      prior?.text === text
        ? prior
        : {
            to: s.address,
            text,
            key: randomUUID(),
            ...targets(s.snapshot, s.address, text),
          };
    retries.set(s.address, post);
    set({ sending: true, offlineAttempt: false, notice: '' });
    try {
      await api.send(post);
      retries.delete(s.address);
      if (get().address === s.address) {
        if (get().draft === s.draft)
          set({ ...editing, draft: '', cursor: 0, scroll: 0 });
        void load();
      } else if (drafts.get(s.address)?.draft === s.draft)
        drafts.delete(s.address);
    } catch (e) {
      throw new Error(
        'Send to ' +
          s.address +
          ' unconfirmed · retry unchanged safely · ' +
          problem(e),
      );
    } finally {
      set({ sending: false });
    }
  }

  async function run(input: string, source?: string) {
    const [, verb, arg = ''] =
      /^\/(\S+)(?:\s+([^]*))?$/.exec(input.trim()) ?? [];
    const id = arg.replace(/^[@#]/, '').toLowerCase();
    if (!commands.some(([cmd]) => cmd === '/' + verb))
      throw new Error('Unknown command. Try /help or // for a literal slash.');
    if (verb === 'quit') {
      options.quit();
      return;
    }
    if (verb === 'help') {
      report('Octagon   /   Keys and commands', help);
      return;
    }
    if (verb === 'bell') {
      set({ bell: !get().bell, notice: 'Bell ' + (get().bell ? 'off' : 'on') });
      return;
    }
    if (verb === 'theme') {
      if (!arg) {
        overlay({ kind: 'theme' });
        return;
      }
      const theme = themeName(arg);
      set({ theme });
      try {
        options.saveTheme?.(theme);
      } catch {
        set({
          notice:
            'Theme applied for this session only. Could not save preference.',
        });
      }
      return;
    }
    if (verb === 'sidebar') {
      configureSidebar(arg.toLowerCase());
      return;
    }
    if (verb === 'join') {
      if (!id) {
        overlay({ kind: 'switch', query: '#' });
        return;
      }
      go('#' + id);
      return;
    }
    if (verb === 'msg') {
      if (!arg) {
        overlay({ kind: 'switch', query: '@' });
        return;
      }
      const [, alias, body] =
        /^@?([a-z][a-z0-9_]*)(?:\s+([^]*))?$/i.exec(arg) ?? [];
      const dest = '@' + alias?.toLowerCase();
      if (!get().snapshot?.contacts.some((c) => '@' + c.id === dest))
        throw new Error('Unknown contact. Try /msg agent [message].');
      if (body && get().address !== dest && drafts.get(dest)?.draft)
        throw new Error('A draft already exists. Open ' + dest + ' first.');
      go(dest);
      if (body) {
        edit(body, 0, get().draft.length);
        await send();
      }
      return;
    }
    if (verb === 'info') {
      if (!id) throw new Error('Use /info agent');
      profile('@' + id);
      return;
    }
    if (!id && verb !== 'status') throw new Error('Use /' + verb + ' agent');
    if (id && !/^[a-z][a-z0-9_]*$/.test(id))
      throw new Error('Expected one agent alias');
    if (get().readOnly && verb !== 'status')
      throw new Error('Read-only preview.');
    const channel = controlChannel(get(), id, source);
    if (!channel) {
      if (verb === 'status') {
        const contacts =
          get().snapshot?.contacts.filter((c) => !id || c.id === id) ?? [];
        report(
          'Status',
          contacts.map((c) => '@' + c.id + ' · ' + c.status).join('\n') ||
            'No matching contacts.',
        );
        return;
      }
      throw new Error(
        'Controls need a shared native channel with command_prefix enabled.',
      );
    }
    const result = await api.command(
      channel.id,
      [channel.prefix, verb, id].join(' ').trim(),
    );
    report('#' + channel.id + '   /   ' + verb, result.reply);
  }

  async function submit() {
    const { draft, sending, address } = get();
    if (sending || !draft.trim()) return;
    try {
      if (draft.startsWith('/') && !draft.startsWith('//')) {
        set({ ...editing, draft: '', cursor: 0 });
        await run(draft);
      } else await send();
    } catch (e) {
      if (
        !get().draft &&
        draft.startsWith('/') &&
        !draft.startsWith('//') &&
        get().address === address
      )
        set({ draft, cursor: draft.length, dismissed: true });
      set({ notice: problem(e) });
    }
  }

  function choose(index: number) {
    const state = get();
    const choice = choices(state)[index];
    if (!choice) return;
    if (choice.action === 'insert') {
      const start = state.cursor - (completion(state)?.length ?? 0);
      edit(choice.value + ' ', start);
      set({ dismissed: true });
    } else {
      overlay();
      if (choice.action === 'go') go(choice.value);
      if (choice.action === 'command')
        void run(
          choice.value,
          state.overlay?.kind === 'profile' ? state.overlay.channel : undefined,
        ).catch((e) => set({ notice: problem(e) }));
      if (choice.action === 'open') options.open(choice.value);
    }
  }

  function scroll(amount: number) {
    const s = get();
    const { maxScroll } = screen(s);
    const value = Math.max(0, Math.min(s.scroll + amount, maxScroll));
    set({ scroll: value, selected: undefined });
    if (amount > 0 && value === maxScroll && s.before) void load(true);
  }

  function select(delta: number) {
    const s = get();
    const view = screen(s);
    const ids = [...view.bounds.keys()];
    const i = ids.indexOf(s.selected ?? -1);
    const visible = ids.filter((id) => {
      const [first, last] = view.bounds.get(id)!;
      return last >= view.first && first < view.first + view.count;
    });
    const id =
      i === -1
        ? visible.at(-1)
        : ids[Math.min(ids.length - 1, Math.max(0, i + delta))];
    if (!id) return;
    const [first, last] = view.bounds.get(id)!;
    const top = Math.max(
      0,
      Math.min(first, Math.max(last - view.count + 1, view.first)),
    );
    set({ selected: id, scroll: Math.max(0, view.maxScroll - top) });
    if (first < 2 && s.before) void load(true);
  }

  function moveDivider(x: number) {
    const s = get();
    if (panes(s).divider === undefined) return;
    const requested = s.sidebarSide === 'left' ? x : s.width - x - 1;
    set({ sidebar: panes(s, requested).side });
  }

  function fold(group: string, open = !get().expanded.has(group)) {
    const expanded = new Set(get().expanded);
    if (open === expanded.has(group)) return;
    if (open) expanded.add(group);
    else expanded.delete(group);
    set({ expanded, nav: group });
    scheduleHide();
  }

  function openEntry(entry: SidebarEntry, right = false) {
    if (entry.kind === 'section') fold(entry.group);
    else if (entry.kind === 'person' && (right || !entry.contact))
      profile(entry.address, entry.group === '@' ? undefined : entry.group);
    else if (!right) go(entry.address, entry.key);
  }

  function moveNav(delta: number, wheel = false) {
    const { items, index } = navigation(get());
    const next = wheel
      ? Math.max(0, Math.min(items.length - 1, index + delta))
      : (index + items.length + delta) % items.length;
    set({ nav: items[next].key, focus: 'nav', dismissed: true });
  }

  function mouse(event: Mouse) {
    const s = get();
    const { button, x, y } = event;
    if (event.release) {
      if (!dragging) return;
      dragging = false;
      scheduleHide();
      return;
    }
    if (button & 32 && !(button & 64)) {
      if (dragging) moveDivider(x);
      return;
    }
    if (button & 64) {
      const delta = button & 1 ? 1 : -1;
      const { side } = panes(s);
      const overSidebar =
        s.sidebarSide === 'left' ? x < side : x >= s.width - side;
      if (s.overlay) move(delta);
      else if (overSidebar && y > 0 && y < s.height - 1) moveNav(delta, true);
      else scroll(-delta * 3);
      return;
    }
    const hit = hitAt(screen(s).rows[y], x);
    if (s.overlay && hit?.kind !== 'option') {
      overlay();
      return;
    }
    if (!hit) return;
    const right = (button & 3) === 2;
    if (right && 'messageId' in hit && hit.messageId !== undefined)
      return quote(hit.messageId);
    if (right && hit.kind !== 'nav' && hit.kind !== 'user') return;
    switch (hit.kind) {
      case 'sidebar':
        showSidebar(!panes(s).side);
        break;
      case 'fold':
        fold(navigation(s).items[hit.index].group);
        break;
      case 'nav': {
        openEntry(navigation(s).items[hit.index], right);
        scheduleHide();
        break;
      }
      case 'divider':
        dragging = true;
        clearTimeout(hideTimer);
        break;
      case 'option':
        choose(hit.index);
        break;
      case 'user':
        profile(hit.value);
        break;
      case 'link':
        options.open(hit.value);
        break;
      case 'undo-quote':
        undoQuote();
        break;
      case 'write':
        set({ focus: 'write', dismissed: true, selected: undefined });
        break;
      case 'bottom':
        set({ scroll: 0 });
        break;
      case 'switch':
        overlay({ kind: 'switch', query: '' });
        break;
      case 'help':
        report('Octagon   /   Keys and commands', help);
        break;
      case 'theme':
        overlay({ kind: 'theme' });
        break;
      case 'cursor': {
        const cursor = draftLayout(s).cursorAt(
          hit.index,
          x - panes(s).start - 5,
        );
        set({ focus: 'write', cursor, dismissed: true, selected: undefined });
      }
    }
  }

  function move(delta: number) {
    const s = get();
    if (s.overlay?.kind === 'notice') {
      const { limit, top } = noticeLayout(s, s.overlay.text);
      set({ option: Math.max(0, Math.min(limit, top + delta)) });
    } else {
      const n = choices(s).length;
      if (n) set({ option: (s.option + (delta % n) + n) % n });
    }
  }

  function input(event: Input) {
    if (
      event.kind !== 'key' ||
      (event.value !== 'up' && event.value !== 'down')
    )
      preferredColumn = undefined;
    if (event.kind === 'mouse') {
      mouse(event);
      return;
    }
    const s = get();
    const { draft, cursor, focus, overlay: menu } = s;
    const key = event.value;
    if (event.kind !== 'key') {
      if (menu?.kind === 'switch')
        overlay({ ...menu, query: (menu.query + key).slice(0, 100) });
      else if (!menu && s.address) edit(key);
      return;
    }
    if (key === 'quit') {
      options.quit();
      return;
    }
    if (s.width < 40 || s.height < 12) return;
    if (key === 'sidebar' && !menu) {
      showSidebar(!panes(s).side);
      return;
    }
    if (key === 'escape') {
      if (menu) overlay();
      else set({ ...editing, dismissed: true, scroll: 0, selected: undefined });
      return;
    }
    if (key === 'divider-left' || key === 'divider-right') {
      const { divider } = panes(s);
      if (divider !== undefined)
        moveDivider(divider + (key === 'divider-left' ? -2 : 2));
      return;
    }
    if (key === 'help') {
      report('Octagon   /   Keys and commands', help);
      return;
    }
    if (key === 'theme') {
      overlay({ kind: 'theme' });
      return;
    }
    if (key === 'switch') {
      set({ focus: 'write' });
      overlay({ kind: 'switch', query: '' });
      return;
    }
    const delta = key === 'up' ? -1 : 1;
    const arrow = key === 'up' || key === 'down';
    if (menu) {
      if (arrow) move(delta);
      if (key === 'pgup' || key === 'pgdn') move(key === 'pgup' ? -5 : 5);
      if (key === 'enter') {
        if (menu.kind === 'notice') overlay();
        else choose(s.option);
      }
      if (menu.kind === 'switch' && key === 'backspace')
        overlay({
          ...menu,
          query: menu.query.slice(0, previous(menu.query, menu.query.length)),
        });
      return;
    }
    if (key === 'pgup' || key === 'pgdn') {
      scroll((key === 'pgup' ? 1 : -1) * Math.max(1, screen(s).count - 2));
      return;
    }
    if (key === 'profile') {
      if (focus === 'nav') {
        const { selected } = navigation(s);
        if (selected.kind === 'person') openEntry(selected, true);
        else overlay({ kind: 'switch', query: '@' });
        return;
      }
      const address =
        focus === 'thread'
          ? s.messages.find((m) => m.id === s.selected)?.from
          : s.address;
      if (address?.startsWith('@')) profile(address);
      else overlay({ kind: 'switch', query: '@' });
      return;
    }
    if (key === 'link') {
      const urls = links(s);
      if (urls.length) overlay({ kind: 'links', urls });
      else set({ notice: 'No links in this message' });
      return;
    }
    const matches = choices(s);
    if (matches.length) {
      if (arrow) {
        move(delta);
        return;
      }
      if (
        key === 'tab' ||
        (key === 'enter' &&
          draft === completion(s) &&
          !commands.some(([c]) => c === draft))
      ) {
        choose(s.option);
        return;
      }
    }
    if (key === 'tab' || key === 'backtab') {
      const panels = ['write', 'nav', 'thread'] as const;
      const panel =
        panels[(panels.indexOf(focus) + (key === 'tab' ? 1 : 2)) % 3];
      set({ focus: panel, dismissed: true, option: 0, selected: undefined });
      if (panel === 'thread') select(0);
      return;
    }
    if (focus === 'nav') {
      const { selected } = navigation(s);
      if (arrow) moveNav(delta);
      if (key === 'left' || key === 'right')
        fold(selected.group, key === 'right');
      if (key === 'enter') openEntry(selected);
      return;
    }
    if (focus === 'thread') {
      if (arrow) select(delta);
      if (key === 'enter' && s.selected) quote(s.selected);
      return;
    }
    switch (key) {
      case 'enter':
        void submit();
        break;
      case 'newline':
        edit('\n');
        break;
      case 'backspace':
        if (s.quoteUndo?.length === cursor) undoQuote();
        else edit('', previous(draft, cursor));
        break;
      case 'delete':
        edit('', cursor, next(draft, cursor));
        break;
      case 'word':
        edit('', draft.slice(0, cursor).replace(/\S+\s*$/, '').length);
        break;
      case 'clear':
        edit('', 0, draft.length);
        break;
      case 'left':
        set({ cursor: previous(draft, cursor), dismissed: true });
        break;
      case 'right':
        set({ cursor: next(draft, cursor), dismissed: true });
        break;
      case 'home':
        set({ cursor: 0, dismissed: true });
        break;
      case 'end':
        set({ cursor: draft.length, dismissed: true });
        break;
      case 'up':
      case 'down': {
        if (!draft.includes('\n')) {
          scroll(-delta);
          break;
        }
        const { lines, current, cursorAt } = draftLayout(s);
        if (!lines[current + delta]) break;
        preferredColumn ??= width(draft.slice(lines[current].offset, cursor));
        set({
          cursor: cursorAt(current + delta, preferredColumn),
          dismissed: true,
        });
        break;
      }
    }
  }

  function close() {
    revision++;
    unsubscribe();
    clearTimeout(hideTimer);
    clearTimeout(retryHistory);
    closed.abort();
    api.close();
  }

  return { store, input, connect, close, markVisible };
}
