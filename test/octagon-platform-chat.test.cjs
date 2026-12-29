const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const {
  setImmediate: flush,
  setTimeout: delay,
} = require('node:timers/promises');
const { parse } = require('yaml');
const { parsePlatformConfig } = require('../dist/platform/config');
const { startPlatform } = require('../dist/platform/service');
const { CoordinationCore } = require('../dist/platform/core');
const { Scheduler } = require('../dist/platform/scheduler');
const { chatSnapshot } = require('../dist/platform/chat');

const env = {
  OCTAGON_ALEX_TOKEN: 'test-credential-for-alex-only',
  OCTAGON_BLAIR_TOKEN: 'test-credential-for-blair-only',
  OCTAGON_CASEY_TOKEN: 'test-credential-for-casey-only',
};

function config() {
  const raw = parse(readFileSync('platform.example.yaml', 'utf8'));
  raw.channels.workshop.command_prefix = '!';
  raw.channels.hidden = {
    name: 'Hidden',
    visibility: 'private',
    members: ['casey', 'blair'],
  };
  raw.roles.coordinator.command = raw.roles.coordinator.wake;
  const settings = parsePlatformConfig(raw, 'test.yaml');
  settings.database_path = ':memory:';
  settings.server.port = 0;
  return settings;
}

async function server(t) {
  const { OctagonClient } = await import('../dist/chat/client/octagon.js');
  const app = await startPlatform(config(), env);
  const url = 'http://127.0.0.1:' + app.port;
  const alex = new OctagonClient(url, env.OCTAGON_ALEX_TOKEN);
  const blair = new OctagonClient(url, env.OCTAGON_BLAIR_TOKEN);
  t.after(async () => {
    alex.close();
    blair.close();
    await app.close();
  });
  return { app, alex, blair, url };
}

test(
  'chat event streams require a human token, isolate native conversations and close on shutdown',
  { timeout: 10000 },
  async (t) => {
    const { alex, blair, url, app } = await server(t);
    const path = url + '/api/chat/events';
    assert.equal((await fetch(path)).status, 401);
    assert.equal(
      (await fetch(path + '?token=' + env.OCTAGON_ALEX_TOKEN)).status,
      401,
    );
    await assert.rejects(blair.events().next(), /human participant/);
    const stream = alex.events();
    const first = (await stream.next()).value;
    assert.equal(first.me.id, 'alex');
    assert.deepEqual(
      first.channels.map((r) => r.id),
      ['workshop'],
    );
    assert.equal(first.channels[0].prefix, '!');
    assert.equal(first.channels[0].latest, 0);
    assert.ok(first.contacts.every((c) => !('model' in c)));
    await blair.send({ to: '#hidden', text: 'hidden discussion' });
    await blair.send({ to: '@casey', text: 'another private thread' });
    const dm = await blair.send({ to: '@alex', text: 'private body' });
    const room = await blair.send({ to: '#workshop', text: 'room body' });
    let event;
    do {
      event = (await stream.next()).value;
    } while (event.channels[0].latest !== room.id);
    assert.equal(event.channels[0].unread, 1);
    assert.equal(event.contacts.find((c) => c.id === 'blair').latest, dm.id);
    assert.equal(event.contacts.find((c) => c.id === 'casey').latest, 0);
    assert.doesNotMatch(JSON.stringify(event), /credential|hidden|body|token/);
    assert.deepEqual(
      (await alex.history('#workshop')).messages.map((m) => m.text),
      ['room body'],
    );
    await alex.acknowledge([room.id]);
    assert.equal((await stream.next()).value.channels[0].unread, 0);
    assert.match(
      (await alex.command('workshop', '! status blair')).reply,
      /blair/,
    );
    await stream.return();
    await app.close();
  },
);

test('snapshot omits bridged channels, limits blocked contacts and represents queued, paused and running agents', async (t) => {
  const cfg = config();
  cfg.participants.blair.runtime = {
    type: 'codex_cloud',
    session_id: 'private-thread',
    token_sha256: 'private-digest',
    command: 'private-command',
  };
  cfg.participants.casey.runtime = {
    type: 'codex',
    model: 'model-id',
    workspace: 'private-workspace',
    command: 'private-command',
  };
  cfg.roles.coordinator.admin = cfg.roles.coordinator.wake;
  cfg.channels.bridge = {
    ...cfg.channels.workshop,
    transport: { type: 'discord' },
  };
  const core = new CoordinationCore(cfg);
  const scheduler = new Scheduler(core, {
    blair: { queued: true, start: async () => {} },
    casey: { start: async () => {} },
  });
  t.after(async () => {
    await scheduler.close();
    core.close();
  });
  const snapshot = () => chatSnapshot(cfg, core, scheduler, 'alex');
  const find = (id) => snapshot().contacts.find((c) => c.id === id);
  assert.equal(chatSnapshot(cfg, core, scheduler, 'blair'), undefined);
  assert.deepEqual(
    snapshot().channels.map((r) => r.id),
    ['workshop'],
  );
  assert.equal(find('blair').status, 'unknown');
  assert.ok(!('model' in find('blair')));
  assert.equal(find('casey').model, 'model-id');
  assert.doesNotMatch(
    JSON.stringify(snapshot()),
    /private-(thread|digest|workspace|command)/,
  );
  const { id } = core.send('alex', { to: '@blair', text: 'hello', wake: true });
  scheduler.tick();
  await flush();
  assert.equal(find('blair').status, 'awaiting ack');
  core.call('blair', 'acknowledge_messages', { ids: [id] });
  assert.equal(find('blair').status, 'unknown');
  scheduler.pause('blair', true);
  assert.equal(find('blair').status, 'paused');
  cfg.participants.blair.runtime = cfg.participants.casey.runtime;
  cfg.participants.blair.block = ['alex'];
  assert.equal(find('blair').writable, false);
  assert.equal(find('blair').admin, false);
  assert.equal(find('blair').model, undefined);
  cfg.participants.casey.block = ['alex'];
  assert.equal(find('casey'), undefined);
  cfg.participants.casey.block = [];
  core.send('alex', { to: '@casey', text: 'hello', wake: true });
  scheduler.tick();
  assert.equal(find('casey').status, 'running');
});

test('remote credentials require HTTPS and an origin without embedded credentials', async () => {
  const { endpoint } = await import('../dist/chat/client/octagon.js');
  assert.equal(endpoint().local, true);
  assert.equal(endpoint('https://chat.example.org').local, false);
  for (const url of [
    'http://example.org',
    'https://x:y@example.org',
    'https://example.org/mcp',
    'file:///',
    'http://127.0.0.1/?secret',
  ])
    assert.throws(() => endpoint(url));
});

test('terminal decodes fragmented mouse, paste, modified Enter and Unicode without executing pasted control sequences', async () => {
  const { decodeInput } = await import('../dist/chat/terminal/input.js');
  const events = [];
  const decoder = decodeInput((e) => events.push(e));
  for (const chunk of [
    '\x1b',
    '[<0;7;',
    '4M',
    '\x1b[<0;7;4m',
    '\x1b[200~',
    'hi\r\n/join test\x03\x07',
    '\x1b[20',
    '1~',
    '🌿',
    '\x1b[13;2u',
    '\x1b[<64;1;1M',
    '\x1b[<32;32;5M',
  ])
    decoder.write(chunk);
  decoder.close();
  assert.deepEqual(events, [
    { kind: 'mouse', x: 6, y: 3, button: 0, release: false },
    { kind: 'mouse', x: 6, y: 3, button: 0, release: true },
    { kind: 'paste', value: 'hi\n/join test' },
    { kind: 'text', value: '🌿' },
    { kind: 'key', value: 'newline' },
    { kind: 'mouse', x: 0, y: 0, button: 64, release: false },
    { kind: 'mouse', x: 31, y: 4, button: 32, release: false },
  ]);
});

test('enhanced keyboard reporting preserves control shortcuts and distinguishes modified Enter', async () => {
  const { decodeInput } = await import('../dist/chat/terminal/input.js');
  const keys = [];
  const decoder = decodeInput((event) => keys.push(event.value));
  decoder.write('\x1b[13;');
  decoder.write('2u\x1b[13;2:3u\x1b[13;66u\x1b[27;2;13~\x1b[57414;2u');
  decoder.write('\x1b[13u\r\x1b[27u\x1b[9;2u\x1b[P');
  decoder.write('\x1bOQ\x1b[Q\x1b[1Q\x1b[12~');
  decoder.write('\x1b[106;5u\x1b[107;5u\x1b[112;5u\x1b[111;5u\x1b[99;5u');
  decoder.close();
  assert.deepEqual(keys, [
    'newline',
    'newline',
    'newline',
    'newline',
    'enter',
    'enter',
    'escape',
    'backtab',
    'help',
    'theme',
    'theme',
    'theme',
    'theme',
    'newline',
    'switch',
    'profile',
    'link',
    'quit',
  ]);
});

const snapshot = {
  me: { id: 'alex', name: 'Alex', role: 'coordinator' },
  channels: [
    {
      id: 'workshop',
      name: 'Workshop',
      members: ['alex', 'blair', 'casey', 'charlie'],
      prefix: '!',
      mentions: true,
      visibility: 'private',
      latest: 0,
      unread: 0,
    },
  ],
  contacts: ['blair', 'casey', 'charlie', 'outside'].map((id) => ({
    id,
    name: id,
    kind: id === 'charlie' ? 'human' : 'agent',
    role: 'reviewer',
    status: id === 'blair' ? 'running' : 'unknown',
    writable: true,
    admin: true,
    active: id === 'blair',
    wake: true,
    unread: 0,
    latest: 0,
  })),
};

test('mention expansion respects membership, quotes, code, passive channels and known activity', async () => {
  const { targets } = await import('../dist/chat/terminal/text.js');
  const parse = (text) => targets(snapshot, '#workshop', text);
  assert.deepEqual(parse('plain @Blair, @blair'), {
    mentions: ['@blair'],
    wake: true,
  });
  assert.deepEqual(parse('hello @everyone'), {
    mentions: ['@blair', '@casey'],
    wake: true,
  });
  assert.deepEqual(parse('@here'), { mentions: ['@blair'], wake: false });
  assert.deepEqual(
    parse(
      '> @everyone\nuser@blair.test \\@casey `@casey`\n```\n@everyone\n```',
    ),
    { mentions: [], wake: false },
  );
  assert.throws(() => parse('@outside'), /Cannot address/);
  assert.deepEqual(targets(snapshot, '@blair', '@everyone'), {
    mentions: [],
    wake: true,
  });
  assert.deepEqual(
    targets(
      { ...snapshot, channels: [{ ...snapshot.channels[0], mentions: false }] },
      '#workshop',
      '@everyone',
    ),
    { mentions: [], wake: false },
  );
});

async function setup(t, overrides = {}, options = {}) {
  const { session } = await import('../dist/chat/terminal/session.js');
  const { screen } = await import('../dist/chat/terminal/screen.js');
  const sent = [],
    actions = [],
    opened = [],
    acks = [];
  const api = {
    history: async () => ({ messages: [] }),
    send: async (post) => {
      sent.push(post);
      return { id: 1 };
    },
    acknowledge: async (ids) => acks.push(...ids),
    command: async (...args) => {
      actions.push(args);
      return { reply: 'private reply' };
    },
    close() {},
    ...overrides,
  };
  const chat = session(api, {
    width: 104,
    height: 22,
    ring() {},
    quit() {},
    open: (url) => opened.push(url),
    ...options,
  });
  t.after(chat.close);
  chat.store.setState({ snapshot, connection: 'Online', address: '#workshop' });
  const state = chat.store.getState;
  const key = (value) => chat.input({ kind: 'key', value });
  const type = (value) => chat.input({ kind: 'text', value });
  const click = (x, y, button = 0, release = false) =>
    chat.input({ kind: 'mouse', button, release, x, y });
  return {
    chat,
    key,
    type,
    click,
    state,
    sent,
    actions,
    opened,
    acks,
    view: () => screen(state()),
  };
}

test('Ink renders a bounded full screen, sanitizes agent text, and exposes profiles and links by keyboard and mouse', async (t) => {
  const { chat, key, click, state, view, opened, actions } = await setup(t);
  const { render } = await import('ink-testing-library');
  const { createElement } = await import('react');
  const { Screen } = await import('../dist/chat/terminal/screen.js');
  const { width } = await import('../dist/chat/terminal/text.js');
  chat.store.setState({
    messages: [
      {
        id: 1,
        at: 10000,
        from: '@blair',
        text: 'See https://example.com/notes.\n\x1b]52;bad\x07 今日は 🌿',
      },
    ],
  });
  const frame = render(createElement(Screen, { state: state() }));
  assert.match(view().rows[0][0].text, /^  OCTAGON    # workshop/);
  assert.match(frame.lastFrame(), /workshop/);
  assert.match(frame.lastFrame(), /今日は/);
  frame.unmount();
  assert.equal(view().rows.length, 22);
  for (const row of view().rows) {
    const text = row.map((c) => c.text).join('');
    assert.equal(width(text), 104);
    assert.doesNotMatch(text, /[\x1b\x07]/);
  }
  const divider = state().sidebar;
  for (const [x, y] of [
    [divider + 11, 4],
    [divider + 4, 3],
  ]) {
    click(x, y, 2);
    assert.match(state().draft, /^> @blair · 1 — See https:/);
    assert.equal(state().overlay, undefined);
    assert.deepEqual(opened, []);
    key('backspace');
    assert.equal(state().draft, '');
  }
  click(divider + 11, 4);
  assert.deepEqual(opened, ['https://example.com/notes']);
  click(divider + 4, 3);
  assert.equal(state().overlay.address, '@blair');
  key('down');
  key('enter');
  await flush();
  assert.deepEqual(actions, [['workshop', '! status blair']]);
  assert.equal(state().overlay.text, 'private reply');
  key('escape');
  click(divider, 7);
  click(37, 7, 32);
  click(37, 7, 0, true);
  assert.equal(state().sidebar, 37);
  key('backtab');
  key('enter');
  assert.match(state().draft, /^> @blair/);
  chat.store.setState({ width: 48 });
  key('tab');
  key('down');
  key('right');
  key('down');
  key('profile');
  assert.match(
    view()
      .rows.flat()
      .map((c) => c.text)
      .join(''),
    /Direct message/,
  );
});

test('Markdown and bare links preserve punctuation and leave literal or unsafe markup alone', async () => {
  const { renderMarkdown } = await import('../dist/chat/terminal/markdown.js');
  const source =
    '[engine #238](https://example.org/238 "issue"), [PR](<https://example.org/pull/244#diff>).\n' +
    'See (https://example.org/wiki/Octagon_(shape)). [more](https://example.org/a(b(c))?q=4#part).';
  const { rows } = renderMarkdown(source, 120);
  const text = rows
    .map((row) => row.map((run) => run.text).join(''))
    .join('\n');
  assert.equal(
    text,
    'engine #238, PR.\nSee (https://example.org/wiki/Octagon_(shape)). more.',
  );
  assert.deepEqual(
    rows
      .flat()
      .filter((run) => run.url)
      .map(({ text, url }) => [text, url]),
    [
      ['engine #238', 'https://example.org/238'],
      ['PR', 'https://example.org/pull/244#diff'],
      [
        'https://example.org/wiki/Octagon_(shape)',
        'https://example.org/wiki/Octagon_(shape)',
      ],
      ['more', 'https://example.org/a(b(c))?q=4#part'],
    ],
  );
  const literal = [
    '`[code](https://example.org/)`',
    '```md\n[example](https://example.org/)\n```',
    '![image](https://example.org/pic.png)',
    '\\[literal](https://example.org/)',
    '[local](file:///tmp/test) [script](javascript:alert(1))',
    '[bad](https://) [relative](/docs) [login](https://user:pass@example.org/)',
    'https://user:pass@example.org/',
  ].join('\n');
  const safe = renderMarkdown(literal, 120);
  assert.deepEqual(safe.urls, []);
  assert.ok(safe.rows.flat().every((run) => !run.url));
  const visible = safe.rows.map((row) =>
    row
      .map((run) => run.text)
      .join('')
      .trimEnd(),
  );
  assert.equal(visible[0], '[code](https://example.org/)');
  assert.ok(visible.includes('│ [example](https://example.org/)'));
  assert.ok(visible.includes('[Image · image]'));
  assert.ok(visible.includes('[literal](https://example.org/)'));
  assert.deepEqual(visible.slice(-3), literal.split('\n').slice(-3));
});

test('wrapped Markdown labels and Ctrl+O open the same destinations in message order', async (t) => {
  const { chat, key, click, state, view, opened } = await setup(
    t,
    {},
    {
      width: 48,
      height: 24,
    },
  );
  const { width } = await import('../dist/chat/terminal/text.js');
  const issue = 'https://github.com/example-org/example-engine/issues/238';
  const pr = 'https://github.com/example-org/example-engine/pull/244';
  const label = 'engine #238 · door-change signals and related changes';
  const text =
    '🌿 [' +
    label +
    '](' +
    issue +
    '). See [PR #244](' +
    pr +
    ') and https://example.org.';
  chat.store.setState({
    messages: [{ id: 1, from: '@blair', at: 10000, text }],
  });
  const cells = [];
  const rows = view().rows.map((row, y) => {
    let line = '';
    for (const { text, hit } of row) {
      if (hit?.kind === 'link') {
        cells.push({ x: width(line), y, text, url: hit.value });
      }
      line += text;
    }
    assert.equal(width(line), 48);
    return line;
  });
  assert.doesNotMatch(rows.join('\n'), /github\.com|\]\(/);
  const parts = cells.filter((c) => c.url === issue);
  assert.ok(parts.length > 1);
  assert.equal(parts.map((c) => c.text).join(''), label);
  assert.equal(cells.find((c) => c.url === pr).text, 'PR #244');
  assert.equal(cells.at(-1).text, 'https://example.org');
  for (const { x, y } of cells) click(x, y);
  assert.deepEqual(
    opened,
    cells.map((c) => c.url),
  );
  assert.equal(state().draft, '');
  key('link');
  assert.deepEqual(state().overlay.urls, [issue, pr, 'https://example.org']);
  const selectedUrl = () =>
    view()
      .rows.filter(
        (row) =>
          row[0].hit?.kind === 'option' && row[0].hit.index === state().option,
      )
      .map((row) =>
        row
          .map((c) => c.text)
          .join('')
          .slice(2)
          .trimEnd(),
      )
      .join('');
  assert.equal(selectedUrl(), issue);
  key('down');
  assert.equal(selectedUrl(), pr);
  key('enter');
  assert.equal(opened.at(-1), pr);
  assert.equal(state().messages[0].text, text);
});

test('themed table links survive resizing and formatting never changes what is sent', async (t) => {
  const { chat, view, state, opened, key, click, type, sent } = await setup(
    t,
    {},
    {
      width: 124,
      height: 26,
      sidebarSide: 'right',
    },
  );
  const { Screen } = await import('../dist/chat/terminal/screen.js');
  const { defaultTheme } = await import('../dist/chat/terminal/theme.js');
  const { width } = await import('../dist/chat/terminal/text.js');
  const target = 'https://example.org/issues/238';
  const text = [
    '**Ready**',
    '',
    'Change | Engineer | Status | Next step',
    '---|---|---|---',
    '[#238](' + target + ') | Blair | In review | Wait for feedback.',
  ].join('\n');
  chat.store.setState({
    messages: [{ id: 1, from: '@blair', at: 10000, text }],
  });
  // The same cached message should repaint without a layout change.
  const painted = (theme) =>
    Screen({ state: state(), theme })
      .props.children.flatMap((line) => line.props.children)
      .find((part) => part.props.children === 'Ready').props;
  assert.equal(painted().color, defaultTheme.strong);
  assert.equal(
    painted({ ...defaultTheme, strong: '#fedcba' }).color,
    '#fedcba',
  );
  for (const columns of [124, 40, 124]) {
    chat.store.setState({ width: columns });
    const { rows } = view();
    assert.equal(rows.length, 26);
    assert.equal(
      rows.flat().some((c) => c.text.includes('┼')),
      columns === 124,
    );
    const y = rows.findIndex((row) => row.some((c) => c.text === '#238'));
    assert.ok(y >= 0);
    const at = rows[y].findIndex((cell) => cell.text === '#238');
    click(
      width(
        rows[y]
          .slice(0, at)
          .map((c) => c.text)
          .join(''),
      ),
      y,
    );
    assert.equal(opened.at(-1), target);
    key('link');
    assert.deepEqual(state().overlay.urls, [target]);
    key('escape');
  }
  assert.equal(opened.length, 3);
  type(text);
  assert.equal(state().draft, text);
  key('enter');
  await flush();
  assert.equal(sent[0].text, text);
  assert.equal(sent[0].wake, false);
});

test('theme previews repaint the transcript, preserve drafts and only save on confirmation', async (t) => {
  const saved = [];
  const { chat, state, key, type, click, view, sent, actions } = await setup(
    t,
    {},
    { saveTheme: (name) => saved.push(name), sidebarSide: 'right' },
  );
  const { Screen } = await import('../dist/chat/terminal/screen.js');
  const { themes } = await import('../dist/chat/terminal/theme.js');
  chat.store.setState({
    messages: [{ id: 1, from: '@blair', at: 10000, text: '**Ready**' }],
  });
  const check = (name) => {
    const parts = Screen({ state: state() }).props.children.flatMap(
      (row) => row.props.children,
    );
    const ready = parts.find((part) => part.props.children === 'Ready').props;
    assert.equal(ready.color, themes[name].colors.strong);
    assert.equal(ready.backgroundColor, themes[name].colors.background);
    assert.equal(parts[0].props.color, themes[name].colors.accent);
  };
  type('draft');
  key('left');
  check('octagon');
  key('theme');
  key('pgup');
  check('ocean');
  key('down');
  check('cake');
  assert.equal(state().theme, 'octagon');
  key('escape');
  check('octagon');
  assert.deepEqual(saved, []);

  const footer = view()
    .rows.at(-1)
    .map((cell) => cell.text)
    .join('');
  click(footer.indexOf('F2 Theme'), state().height - 1);
  assert.equal(state().overlay.kind, 'theme');
  click(0, 0, 65);
  check('ocean');
  key('enter');
  assert.equal(state().theme, 'ocean');
  key('theme');
  assert.equal(state().option, 1);
  const row = view().rows.findIndex((cells) =>
    cells.some((c) => c.text.includes('Cake')),
  );
  click(1, row);
  check('cake');
  assert.deepEqual(saved, ['ocean', 'cake']);
  assert.equal(state().draft, 'draft');
  assert.equal(state().cursor, 4);
  assert.equal(state().overlay, undefined);
  assert.deepEqual([sent, actions], [[], []]);
});

test('theme commands complete locally and remain usable when preferences cannot be saved', async (t) => {
  const { state, type, key, sent, actions, view } = await setup(
    t,
    {},
    {
      width: 40,
      height: 12,
      readOnly: true,
      theme: 'cake',
      saveTheme() {
        throw new Error('read only');
      },
    },
  );
  type('/theme');
  key('enter');
  assert.equal(state().overlay.kind, 'theme');
  assert.equal(view().rows.length, 12);
  key('escape');
  type('/theme ocE');
  key('tab');
  assert.equal(state().draft, '/theme ocean ');
  key('enter');
  assert.equal(state().theme, 'ocean');
  assert.match(state().notice, /session only/);
  type('/theme constructor');
  key('enter');
  await flush();
  assert.equal(state().theme, 'ocean');
  assert.match(state().notice, /Choose a theme/);
  assert.equal(state().draft, '/theme constructor');
  assert.deepEqual([sent, actions], [[], []]);
});

test('chat remembers a theme across launches and honors an explicit override without saving it', async (t) => {
  const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  const { themePreference } =
    await import('../dist/chat/terminal/preferences.js');
  const root = mkdtempSync(join(tmpdir(), 'octagon-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const preference = themePreference(root);
  assert.equal(preference.load(), 'octagon');
  preference.save('ocean');
  preference.save('cake');
  assert.equal(preference.load('Ocean'), 'ocean');
  assert.throws(() => preference.load('missing'), /Choose a theme/);
  assert.equal(themePreference(root).load(), 'cake');
  writeFileSync(join(root, 'octagon', 'chat-theme'), 'obsolete');
  assert.equal(preference.load(), 'octagon');
});

test('Channels folds independently, totals unread posts and restores rosters across updates', async (t) => {
  const closed = Promise.withResolvers();
  const data = structuredClone(snapshot);
  data.channels[0].unread = 2;
  data.channels.push({ ...data.channels[0], id: 'design', unread: 3 });
  const { chat, key, type, state, view, sent, acks } = await setup(t, {
    async *events() {
      yield data;
      await closed.promise;
    },
    close: closed.resolve,
  });
  const sidebar = () =>
    view()
      .rows.slice(1, -1)
      .map(
        (row) =>
          row
            .map((cell) => cell.text)
            .join('')
            .split('│')[0],
      )
      .join('\n');
  type('keep me');
  key('tab');
  key('right');
  key('up');
  assert.match(sidebar(), /› ▾ CHANNELS/);
  key('left');
  assert.match(sidebar(), /› ▸ CHANNELS/);
  assert.doesNotMatch(sidebar(), /# workshop|● alex/);
  const run = chat.connect();
  await flush();
  assert.match(sidebar(), /› ▸ CHANNELS +5 /);
  assert.doesNotMatch(sidebar(), /# design/);
  key('down');
  key('enter');
  assert.match(sidebar(), /› ▾ DIRECT MESSAGES/);
  key('up');
  key('right');
  assert.match(sidebar(), /› ▾ CHANNELS +\n/);
  assert.match(sidebar(), /▾ # workshop +2 /);
  assert.match(sidebar(), /● alex +you/);
  assert.match(sidebar(), /▸ # design +3 /);
  assert.match(sidebar(), /▾ DIRECT MESSAGES/);
  key('enter');
  assert.match(sidebar(), /› ▸ CHANNELS +5 /);
  assert.equal(state().address, '#workshop');
  assert.equal(state().draft, 'keep me');
  assert.deepEqual([sent, acks], [[], []]);
  key('switch');
  type('design');
  key('enter');
  assert.equal(state().address, '#design');
  assert.match(sidebar(), /▌ ▸ CHANNELS/);
  key('tab');
  key('enter');
  assert.match(sidebar(), /› ▾ CHANNELS/);
  assert.match(sidebar(), /▌ ▸ # design/);
  chat.close();
  await run;
});

test('channel rosters and DMs start closed, open independently with Right and collapse with Left without changing the draft', async (t) => {
  const { chat, key, type, state, view, sent, actions, acks } = await setup(t);
  const { decodeInput } = await import('../dist/chat/terminal/input.js');
  const decoder = decodeInput(chat.input);
  t.after(decoder.close);
  const data = structuredClone(snapshot);
  data.channels.push({
    ...data.channels[0],
    id: 'design',
    members: ['alex', 'outside'],
  });
  data.contacts[0].unread = 2;
  data.contacts[1].unread = 3;
  chat.store.setState({ snapshot: data });
  const sidebar = () =>
    view()
      .rows.slice(1, -1)
      .map(
        (row) =>
          row
            .map((cell) => cell.text)
            .join('')
            .split('│')[0],
      )
      .join('\n');
  assert.match(sidebar(), /▸ # workshop +4 members/);
  assert.match(sidebar(), /▸ # design +2 members/);
  assert.match(sidebar(), /▸ DIRECT MESSAGES +5 /);
  assert.doesNotMatch(sidebar(), /● /);
  type('keep this draft');
  key('left');
  const cursor = state().cursor;
  key('tab');
  decoder.write('\x1b[C\x1b[C');
  assert.match(sidebar(), /› ▾ # workshop/);
  assert.match(sidebar(), /● alex +you/);
  assert.match(sidebar(), /● blair · reviewer +running/);
  assert.match(sidebar(), /● charlie +unknown/);
  assert.doesNotMatch(sidebar(), /outside/);
  key('up');
  assert.match(sidebar(), /› ▾ CHANNELS/);
  key('up');
  key('right');
  assert.match(sidebar(), /› ▾ DIRECT MESSAGES/);
  assert.match(sidebar(), /● outside/);
  assert.equal(sidebar().match(/● blair/g).length, 2);
  key('down');
  assert.match(sidebar(), /› ● blair · reviewer +2 /);
  decoder.write('\x1b[D\x1b[D');
  assert.match(sidebar(), /› ▸ DIRECT MESSAGES +5 /);
  assert.match(sidebar(), /▾ # workshop/);
  key('up');
  key('right');
  assert.match(sidebar(), /› ▾ # design/);
  assert.match(sidebar(), /● outside/);
  key('up');
  key('left');
  assert.match(sidebar(), /› ▸ # workshop/);
  assert.doesNotMatch(sidebar(), /● blair/);
  assert.match(sidebar(), /▾ # design/);
  key('sidebar');
  key('sidebar');
  assert.match(sidebar(), /▾ # design/);
  assert.equal(state().address, '#workshop');
  assert.equal(state().draft, 'keep this draft');
  assert.equal(state().cursor, cursor);
  assert.deepEqual([sent, actions, acks], [[], [], []]);
});

test('sidebar mouse targets separate disclosure, opening a channel, member DMs and channel-specific profiles', async (t) => {
  for (const side of ['left', 'right']) {
    const { chat, key, type, click, state, view, actions, sent } = await setup(
      t,
      {},
      { sidebarSide: side },
    );
    const data = structuredClone(snapshot);
    data.channels.push({
      ...data.channels[0],
      id: 'design',
      members: ['alex', 'blair', 'visitor'],
    });
    chat.store.setState({ snapshot: data });
    const left = side === 'left' ? 0 : state().width - state().sidebar;
    const locate = (label) => {
      const y = view().rows.findIndex((row) =>
        row
          .map((cell) => cell.text)
          .join('')
          .slice(left, left + state().sidebar)
          .includes(label),
      );
      assert.ok(y > 0, label);
      return y;
    };
    type('unsent');
    click(left + 2, locate('# design'));
    assert.equal(state().address, '#workshop');
    click(left + 7, locate('CHANNELS'));
    assert.equal(locate('DIRECT MESSAGES'), locate('CHANNELS') + 2);
    assert.equal(state().draft, 'unsent');
    click(left + 2, locate('▸ CHANNELS'));
    click(left + 7, locate('● visitor'));
    assert.match(state().overlay.text, /No direct contact/);
    key('escape');
    click(left + 7, locate('● alex'));
    assert.equal(state().overlay.title, '@alex');
    key('escape');
    click(left + 7, locate('● blair'), 2);
    assert.equal(state().overlay.address, '@blair');
    key('down');
    key('enter');
    await flush();
    assert.deepEqual(actions, [['design', '! status blair']]);
    key('escape');
    click(left + 7, locate('● blair'));
    assert.equal(state().address, '@blair');
    click(left + 7, locate('# design'));
    assert.equal(state().address, '#design');
    click(left + 2, locate('▾ # design'));
    click(left + 7, locate('DIRECT MESSAGES'));
    click(left + 7, locate('● outside'));
    assert.equal(state().address, '@outside');
    click(left + 7, locate('DIRECT MESSAGES'));
    click(left + 7, locate('# workshop'));
    assert.equal(state().draft, 'unsent');
    assert.deepEqual(sent, []);
  }
});

test('roster navigation survives membership changes and keeps Ctrl+K independent of collapsed rows', async (t) => {
  const { chat, key, type, state, view } = await setup(
    t,
    {},
    { width: 48, height: 12 },
  );
  const lines = () =>
    view()
      .rows.map((row) => row.map((cell) => cell.text).join(''))
      .join('\n');
  key('tab');
  assert.match(lines(), /← Collapse +→ Expand/);
  key('right');
  key('down');
  key('down');
  assert.match(lines(), /› +● blair/);
  const changed = structuredClone(snapshot);
  changed.channels[0].members.reverse();
  chat.store.setState({ snapshot: changed });
  assert.match(lines(), /› +● blair/);
  key('profile');
  assert.equal(state().overlay.address, '@blair');
  key('escape');
  changed.channels[0].members = changed.channels[0].members.filter(
    (id) => id !== 'blair',
  );
  chat.store.setState({ snapshot: { ...changed } });
  assert.match(lines(), /› ▾ # workshop/);
  key('left');
  key('down');
  key('enter');
  assert.match(lines(), /› ▾ DIRECT MESSAGES/);
  key('enter');
  assert.match(lines(), /› ▸ DIRECT MESSAGES/);
  key('switch');
  type('casey');
  key('enter');
  assert.equal(state().address, '@casey');
  assert.deepEqual([...state().expanded], ['#']);
  key('tab');
  assert.match(lines(), /› ▸ DIRECT MESSAGES/);
  key('right');
  key('down');
  key('down');
  key('enter');
  assert.equal(state().address, '@casey');
  assert.equal(state().focus, 'write');
});

test('a narrow sidebar scrolls long participant lists and keeps names beside long activity labels readable', async (t) => {
  const { chat, key, state, view, click } = await setup(
    t,
    {},
    { width: 72, height: 12, sidebarSide: 'right' },
  );
  const data = structuredClone(snapshot);
  data.contacts[0].status = 'awaiting ack';
  data.channels[0].members.push(
    ...Array.from({ length: 25 }, (_, i) => 'guest' + i),
  );
  chat.store.setState({ snapshot: data, sidebar: 21 });
  const sidebar = () =>
    view()
      .rows.slice(1, -1)
      .map(
        (row) =>
          row
            .map((cell) => cell.text)
            .join('')
            .split('│')[1],
      )
      .join('\n');
  key('tab');
  key('right');
  assert.match(sidebar(), /● blair +\n +awaiting ack /);
  for (let i = 0; i < 29; i++) click(65, 5, 65);
  assert.match(sidebar(), /› +● guest24/);
  assert.doesNotMatch(sidebar(), /guest0/);
  click(65, 5, 64);
  assert.match(sidebar(), /› +● guest23/);
  key('left');
  assert.match(sidebar(), /› ▸ # workshop/);
  assert.doesNotMatch(sidebar(), /guest/);
  assert.equal(state().address, '#workshop');
});

test('DM details, divider movement and cursor placement follow the selected sidebar side', async (t) => {
  const { sidebarSide } = await import('../dist/chat/terminal/model.js');
  const { decodeInput } = await import('../dist/chat/terminal/input.js');
  const { width } = await import('../dist/chat/terminal/text.js');
  assert.equal(sidebarSide(), 'left');
  assert.throws(() => sidebarSide('bottom'), /left or right/);
  const { chat, key, type, state, click, view, sent, actions } = await setup(
    t,
    {},
    { sidebarSide: 'right' },
  );
  const decoder = decodeInput(chat.input);
  t.after(decoder.close);
  const contacts = structuredClone(snapshot.contacts);
  Object.assign(contacts[0], {
    role: 'researcher',
    model: 'GPT-6.3 Astra',
    unread: 7,
  });
  contacts[1].role = 'architect';
  chat.store.setState({ snapshot: { ...snapshot, contacts } });
  const lines = () => view().rows.map((row) => row.map((c) => c.text).join(''));
  click(
    91,
    lines().findIndex((line) => line.includes('DIRECT MESSAGES')),
  );
  const detail = lines().findIndex((line) =>
    line.includes('researcher · GPT-6.3 Astra'),
  );
  assert.equal(state().sidebar, 36);
  assert.ok(detail > 0);
  assert.match(lines()[detail - 1], /│ +● blair +7 $/);
  assert.match(lines().join('\n'), /CHANNELS/);
  assert.match(lines()[detail + 1], /│ +● casey · architect +unknown $/);
  assert.match(lines()[detail + 2], /│ +● charlie +unknown $/);
  assert.match(lines()[detail + 3], /│ +● outside · reviewer +unknown $/);
  assert.doesNotMatch(lines().join('\n'), /model unknown|unknown model/i);
  for (const line of lines()) assert.equal(width(line), state().width);

  click(91, detail, 2);
  assert.equal(state().overlay.address, '@blair');
  assert.match(lines().join('\n'), /@blair +· +researcher +· +GPT-6.3 Astra/);
  key('escape');
  click(91, detail);
  assert.equal(state().address, '@blair');
  assert.match(lines()[1], /researcher +· +GPT-6.3 Astra/);
  type('hello');
  click(7, state().height - 2);
  assert.equal(state().cursor, 2);
  key('clear');
  const start = state().width - state().sidebar - 1;
  click(start, 7);
  click(start - 3, 7, 32);
  click(start - 3, 7, 0, true);
  assert.equal(lines()[1].indexOf('│'), start - 3);
  decoder.write('\x1b[1;5C');
  assert.equal(lines()[1].indexOf('│'), start - 1);
  type('/sidebar left');
  key('enter');
  await flush();
  assert.equal(state().sidebarSide, 'left');
  assert.match(lines()[detail + 1], /^ +● casey · architect +unknown │/);
  decoder.write('\x1b[1;5D');
  assert.equal(lines()[1].indexOf('│'), state().width - start - 2);
  type('hello');
  click(state().sidebar + 1 + 7, state().height - 2);
  assert.equal(state().cursor, 2);
  key('clear');
  type('/sidebar');
  key('enter');
  await flush();
  assert.equal(state().sidebarSide, 'right');
  type('/sidebar invalid');
  key('enter');
  await flush();
  assert.match(state().notice, /left or right/);
  assert.equal(state().sidebarSide, 'right');
  assert.deepEqual([sent, actions], [[], []]);
});

test('Ctrl+B and the header toggle either sidebar without losing draft, width or keyboard access', async (t) => {
  const { decodeInput } = await import('../dist/chat/terminal/input.js');
  const { panes } = await import('../dist/chat/terminal/screen.js');
  const { chat, key, type, click, view, state, actions, sent } = await setup(t);
  const decoder = decodeInput(chat.input);
  t.after(decoder.close);
  type('a draft');
  key('left');
  for (const side of ['left', 'right']) {
    chat.store.setState({ sidebarSide: side, sidebar: 29 });
    const open = panes(state());
    decoder.write('\x02');
    assert.deepEqual(panes(state()), {
      side: 0,
      main: 104,
      start: 0,
      divider: undefined,
    });
    assert.ok(
      !view()
        .rows.flat()
        .some(
          (cell) => cell.hit?.kind === 'nav' || cell.hit?.kind === 'divider',
        ),
    );
    key('divider-left');
    decoder.write('\x1b[98;5u');
    assert.deepEqual(panes(state()), open);
    assert.equal(state().cursor, 6);
    const header = () =>
      view()
        .rows[0].map((cell) => cell.text)
        .join('');
    click(header().indexOf('Ctrl+B'), 0);
    assert.match(header(), /Show sidebar/);
    key('tab');
    assert.equal(state().focus, 'nav');
    assert.deepEqual(panes(state()), open);
    key('sidebar');
    assert.equal(state().focus, 'write');
    assert.equal(panes(state()).side, 0);
    click(header().indexOf('Ctrl+B'), 0);
    assert.deepEqual(panes(state()), open);
  }
  chat.store.setState({ width: 48 });
  key('sidebar');
  assert.equal(panes(state()).side, 48);
  key('sidebar');
  assert.equal(panes(state()).main, 48);
  assert.equal(state().draft, 'a draft');
  assert.equal(state().cursor, 6);
  assert.deepEqual([actions, sent], [[], []]);
});

test('sidebar auto-hide waits for navigation, menus and drags, then reflows around the same message', async (t) => {
  const { chat, state, key, type, click, view } = await setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tick = (ms) => t.mock.timers.tick(ms);
  chat.store.setState({
    sidebarAutoHide: 3,
    messages: Array.from({ length: 20 }, (_, i) => ({
      id: i + 1,
      from: '@blair',
      at: 10000,
      text: 'long message '.repeat(12),
    })),
  });
  key('tab');
  tick(4000);
  assert.equal(state().sidebarHidden, false);
  key('escape');
  tick(2000);
  key('theme');
  tick(4000);
  assert.equal(state().sidebarHidden, false);
  key('escape');
  click(36, 5);
  click(32, 5, 32);
  tick(4000);
  assert.equal(state().sidebarHidden, false);
  click(32, 5, 0, true);
  tick(2000);
  type('unsent');
  key('pgup');
  const first = () => {
    const { bounds, first } = view();
    return [...bounds].find(([, [, last]]) => last >= first)[0];
  };
  const reading = first();
  tick(1000);
  assert.equal(state().sidebarHidden, true);
  assert.equal(first(), reading);
  assert.equal(state().draft, 'unsent');
  key('sidebar');
  assert.equal(first(), reading);
  tick(2999);
  assert.equal(state().sidebarHidden, false);
  tick(1);
  assert.equal(state().sidebarHidden, true);
  key('sidebar');
  chat.close();
  tick(4000);
  assert.equal(state().sidebarHidden, false);
});

test('sidebar commands save only the delay locally and let launches override it', async (t) => {
  const { mkdtempSync, rmSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  const { sidebarAutoHidePreference } =
    await import('../dist/chat/terminal/preferences.js');
  const root = mkdtempSync(join(tmpdir(), 'octagon-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const preference = sidebarAutoHidePreference(root);
  assert.equal(preference.load(), 0);
  const { state, key, type, sent, actions } = await setup(
    t,
    {},
    {
      saveSidebarAutoHide: preference.save,
      readOnly: true,
    },
  );
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const command = (arg) => {
    type('/sidebar ' + arg);
    key('enter');
  };
  command('auto 7');
  assert.equal(preference.load('off'), 0);
  assert.equal(sidebarAutoHidePreference(root).load(), 7);
  t.mock.timers.tick(7000);
  assert.equal(state().sidebarHidden, true);
  command('auto off');
  t.mock.timers.tick(8000);
  assert.equal(state().sidebarHidden, false);
  command('hide');
  assert.equal(state().sidebarHidden, true);
  command('show');
  assert.equal(state().sidebarHidden, false);
  command('auto -2');
  await flush();
  assert.match(state().notice, /seconds/);
  assert.equal(state().draft, '/sidebar auto -2');
  assert.equal(preference.load(), 0);
  assert.throws(() => preference.load('1.2'), /seconds/);
  assert.deepEqual([actions, sent], [[], []]);
});

test('small terminals keep selected agent details on screen and use the full composer width', async (t) => {
  const { chat, key, type, state, view, click } = await setup(
    t,
    {},
    { width: 72, height: 12, sidebarSide: 'right' },
  );
  const contacts = structuredClone(snapshot.contacts);
  Object.assign(contacts.at(-1), {
    model: '測試 ' + 'x'.repeat(120),
    role: 'researcher',
  });
  chat.store.setState({
    snapshot: { ...snapshot, contacts },
    focus: 'nav',
  });
  key('down');
  key('right');
  for (const _ of contacts) key('down');
  const { width } = await import('../dist/chat/terminal/text.js');
  const lines = () => view().rows.map((row) => row.map((c) => c.text).join(''));
  for (const line of lines()) assert.equal(width(line), 72);
  assert.match(
    lines().join('\n'),
    /● outside[^\n]*\n[^\n]*researcher[^\n]*\n[^\n]*測試 x+…/,
  );
  chat.store.setState({ width: 48 });
  assert.doesNotMatch(lines().join('\n'), /│/);
  assert.match(lines().join('\n'), /● outside/);
  key('enter');
  assert.equal(state().address, '@outside');
  type('hello');
  click(8, 10);
  assert.equal(state().cursor, 3);
  assert.doesNotMatch(lines().join('\n'), /DIRECT MESSAGES/);
});

test('one-line input aligns with the identity panel and chat clicks restore the draft cursor on either side', async (t) => {
  const { hitAt, panes } = await import('../dist/chat/terminal/screen.js');
  for (const sidebarSide of ['left', 'right']) {
    const { chat, key, type, state, view, click, sent } = await setup(
      t,
      {},
      { sidebarSide },
    );
    chat.store.setState({
      messages: Array.from({ length: 12 }, (_, i) => ({
        id: i + 1,
        from: '@blair',
        at: 10000,
        text: 'Previous message',
      })),
    });
    type('hello');
    key('left');
    const { start, main } = panes(state());
    const side = sidebarSide === 'left' ? 1 : state().width - 2;
    const rows = view().rows;
    assert.match(
      rows
        .at(-2)
        .map((c) => c.text)
        .join(''),
      /@alex +· +you/,
    );
    const input = rows.length - 2;
    assert.equal(hitAt(rows[input], start).kind, 'cursor');
    assert.equal(hitAt(rows[input - 1], start).kind, 'write');
    assert.equal(hitAt(rows[input - 1], side).kind, 'switch');
    const body = rows.findIndex((row) =>
      row.some((c) => c.text.includes('Previous message')),
    );
    assert.ok(body > 0);
    for (const [x, y] of [
      [start + 5, body],
      [start, body],
      [start + main - 1, body],
      [start + 12, body - 1],
      [start, body + 1],
      [side, input],
    ]) {
      key('tab');
      assert.equal(state().focus, 'nav');
      click(x, y);
      assert.equal(state().focus, 'write');
      assert.equal(state().cursor, 4);
      assert.equal(state().draft, 'hello');
    }
    key('backtab');
    assert.ok(state().selected);
    click(start + 5, body);
    assert.equal(state().focus, 'write');
    assert.equal(state().selected, undefined);
    click(start + 6, input);
    assert.equal(state().cursor, 1);
    key('newline');
    key('newline');
    assert.equal(view().rows.length, 22);
    for (const row of view().rows.slice(-4, -1)) {
      assert.equal(hitAt(row, side).kind, 'write');
      assert.ok(
        row.every(
          (cell) =>
            cell.hit?.kind === 'divider' ||
            cell.bg === 'panel' ||
            cell.bg === 'accent',
        ),
      );
    }
    key('sidebar');
    key('backtab');
    click(0, 16);
    assert.equal(state().focus, 'write');
    assert.equal(state().draft, 'h\n\nello');
    assert.equal(state().cursor, 3);
    assert.deepEqual(sent, []);
  }
});

test('right-click quotes a message, with one-step mouse or keyboard undo before editing', async (t) => {
  const { decodeInput } = await import('../dist/chat/terminal/input.js');
  const { chat, key, type, state, view, click, sent } = await setup(
    t,
    {},
    { sidebarSide: 'right' },
  );
  const decoder = decodeInput(chat.input);
  t.after(decoder.close);
  chat.store.setState({
    messages: [{ id: 8, from: '@blair', at: 10000, text: 'Try this 🌿' }],
  });
  const footer = () =>
    view()
      .rows.at(-1)
      .map((c) => c.text)
      .join('');
  type('saved draft');
  key('left');
  click(1, 4);
  click(45, 4);
  click(5, 4);
  click(5, 5, 2);
  assert.equal(state().draft, 'saved draft');
  decoder.write('\x1b[<2;6;5M\x1b[<2;6;5m');
  assert.match(state().draft, /^> @blair · 8 — Try this 🌿\nsaved draft$/);
  assert.match(footer(), /Backspace Undo quote/);
  decoder.write('\x7f');
  assert.equal(state().draft, 'saved draft');
  assert.equal(state().cursor, 10);
  assert.doesNotMatch(footer(), /Undo quote/);
  key('backtab');
  key('enter');
  click(footer().indexOf('Undo quote'), state().height - 1);
  assert.equal(state().draft, 'saved draft');
  assert.equal(state().cursor, 10);
  click(5, 4, 2);
  const quoted = state().draft;
  type('x');
  key('backspace');
  assert.equal(state().draft, quoted);
  assert.doesNotMatch(footer(), /Undo quote/);
  decoder.write('\x15');
  assert.equal(state().draft, '');
  assert.deepEqual(sent, []);
});

test('clicking empty chat resumes writing and help scrolls above multiline drafts on short terminals', async (t) => {
  const { chat, key, type, state, click, view } = await setup(
    t,
    {},
    { width: 72, height: 12 },
  );
  type('first');
  key('tab');
  click(32, 5);
  assert.equal(state().focus, 'write');
  assert.equal(state().cursor, 5);
  type('\nsecond\nthird');
  key('tab');
  click(32, 7);
  assert.equal(state().focus, 'write');
  assert.equal(state().cursor, state().draft.length);
  key('help');
  for (const height of [12, 16, 25]) {
    chat.store.setState({ height });
    for (let i = 0; i < 15; i++) key('pgdn');
    const rows = view().rows.map((row) =>
      row.map((cell) => cell.text).join(''),
    );
    assert.equal(rows.length, height);
    assert.ok(
      rows.join('\n').includes(state().overlay.text.split('\n').at(-1)),
    );
  }
});

test('Shift+Enter edits a single multiline draft and Enter sends once', async (t) => {
  const { decodeInput } = await import('../dist/chat/terminal/input.js');
  const { chat, state, sent, view } = await setup(t);
  const decoder = decodeInput(chat.input);
  t.after(decoder.close);
  const frame = () => view().rows.map((row) => row.map((c) => c.text).join(''));
  assert.match(frame().at(-1), /Shift\+Enter New line/);
  decoder.write('🌿 notes\x1b[13;2u\x1b[13;2uok');
  assert.equal(state().draft, '🌿 notes\n\nok');
  assert.match(frame().at(-4), /🌿 notes/);
  assert.match(frame().at(-2), /ok/);
  decoder.write('\x1b[A\x1b[A');
  assert.equal(state().cursor, '🌿'.length);
  decoder.write(' first\x1b[B\x1b[B');
  assert.equal(state().cursor, state().draft.length);
  decoder.write('\x1b[D\x1b[13;2u');
  assert.equal(state().draft, '🌿 first notes\n\no\nk');
  assert.equal(sent.length, 0);
  decoder.write('\r');
  await flush();
  assert.deepEqual(
    sent.map((p) => p.text),
    ['🌿 first notes\n\no\nk'],
  );
  assert.equal(state().draft, '');
});

test('completion, private commands, draft preservation, retry keys and safe DM targeting', async (t) => {
  const attempts = [];
  const { key, type, state, actions } = await setup(t, {
    send: async (post) => {
      attempts.push(post);
      if (attempts.length === 1) throw new Error('timeout');
    },
  });
  type('@bl');
  key('tab');
  type('test');
  key('enter');
  await flush();
  assert.deepEqual(attempts[0].mentions, ['@blair']);
  assert.equal(state().draft, '@blair test');
  key('enter');
  await flush();
  assert.deepEqual(attempts[0], attempts[1]);
  type('keep this');
  key('switch');
  type('case');
  key('enter');
  await flush();
  assert.equal(state().address, '@casey');
  type('Hi');
  key('newline');
  type('🌿');
  key('backspace');
  type('there');
  key('enter');
  await flush();
  assert.equal(attempts[2].text, 'Hi\nthere');
  assert.equal(attempts[2].wake, true);
  assert.equal(attempts[2].to, '@casey');
  type('/pause blair');
  key('enter');
  await flush();
  assert.deepEqual(actions, [['workshop', '! pause blair']]);
  key('escape');
  type('/join workshop');
  key('enter');
  await flush();
  assert.equal(state().draft, 'keep this');
  key('clear');
  type('/msg casey hello');
  key('enter');
  await flush();
  assert.equal(attempts[3].to, '@casey');
  assert.equal(attempts[3].text, 'hello');
});

test('a disconnected chat keeps the draft and waits for Enter after reconnecting', async (t) => {
  const closed = Promise.withResolvers();
  const { chat, key, type, state, sent, view } = await setup(t, {
    async *events() {
      yield snapshot;
      await closed.promise;
    },
    close: closed.resolve,
  });
  const frame = () =>
    view()
      .rows.map((row) => row.map((cell) => cell.text).join(''))
      .join('\n');
  type('@blair please review');
  chat.store.setState({ connection: 'Reconnecting' });
  assert.match(frame(), /Reconnecting to Octagon/);
  key('enter');
  await flush();
  assert.match(frame(), /Reconnecting · draft not sent/);
  assert.equal(state().address, '#workshop');
  assert.deepEqual(sent, []);

  const run = chat.connect();
  await flush();
  assert.match(frame(), /Back online · press Enter to send/);
  assert.equal(state().draft, '@blair please review');
  assert.deepEqual(sent, []);
  key('enter');
  await flush();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, '#workshop');
  assert.deepEqual(sent[0].mentions, ['@blair']);
  assert.equal(state().draft, '');
  assert.doesNotMatch(frame(), /Back online/);
  chat.close();
  await run;
});

test('only seen incoming messages are acknowledged and scrolling fetches older pages', async (t) => {
  const messages = Array.from({ length: 20 }, (_, i) => ({
    id: i + 2,
    text: 'row ' + i,
    from: i === 19 ? '@alex' : '@casey',
    at: 10,
  }));
  const { chat, click, state, acks, view } = await setup(t, {
    history: async (address, before) => {
      assert.equal(address, '#workshop');
      assert.equal(before, 2);
      return { messages: [{ id: 1, text: 'first', at: 9, from: '@blair' }] };
    },
  });
  chat.store.setState({
    snapshot: {
      ...snapshot,
      channels: [{ ...snapshot.channels[0], unread: 19, latest: 0 }],
    },
    messages,
    before: 2,
  });
  const seen = view().visible;
  await chat.markVisible();
  assert.deepEqual(acks, seen);
  assert.ok(acks.length > 0 && !acks.includes(2) && !acks.includes(21));
  for (let n = 0; n < 30; n++) click(40, 5, 64);
  await flush();
  assert.equal(state().messages[0].id, 1);
  assert.equal(state().before, undefined);
});

test('read-only mode never posts, controls runtimes or consumes receipts', async (t) => {
  const { chat, key, type, actions, sent, acks, state } = await setup(
    t,
    {},
    { readOnly: true },
  );
  chat.store.setState({
    snapshot: {
      ...snapshot,
      channels: [{ ...snapshot.channels[0], unread: 1 }],
    },
    messages: [{ id: 1, text: 'read me', from: '@casey', at: 1000 }],
  });
  await chat.markVisible();
  type('/wake blair');
  key('enter');
  await flush();
  key('clear');
  type('@everyone hello');
  key('enter');
  await flush();
  assert.match(state().notice, /Read-only/);
  assert.deepEqual([actions, sent, acks], [[], [], []]);
});

test(
  'real client and server exchange native posts, preserve private DMs, stream incoming messages and grant authority only to targets',
  { timeout: 10000 },
  async (t) => {
    const { alex, blair, url } = await server(t);
    const { session } = await import('../dist/chat/terminal/session.js');
    const chat = session(alex, {
      width: 104,
      height: 28,
      quit() {},
      open() {},
      ring() {},
    });
    const run = chat.connect();
    t.after(async () => {
      chat.close();
      await run;
    });
    const state = chat.store.getState;
    const wait = async (predicate) => {
      for (let i = 0; i < 200; i++) {
        if (predicate()) return;
        await delay(20);
      }
      assert.fail('chat did not update');
    };
    await wait(() => state().address === '#workshop' && !state().loading);
    const { decodeInput } = await import('../dist/chat/terminal/input.js');
    const decoder = decodeInput(chat.input);
    t.after(decoder.close);
    decoder.write('@blair\x1b[13;2uplease check');
    assert.equal(state().draft, '@blair\nplease check');
    decoder.write('\r');
    await wait(() => state().messages.length === 1);

    async function inbox(token) {
      const response = await fetch(url + '/api/tools/check_messages', {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + token,
          'content-type': 'application/json',
        },
        body: '{}',
      });
      return (await response.json()).messages;
    }

    assert.equal((await inbox(env.OCTAGON_BLAIR_TOKEN))[0].can_command, true);
    assert.equal((await inbox(env.OCTAGON_CASEY_TOKEN))[0].can_command, false);
    await blair.send({ to: '@alex', text: 'private' });
    await blair.send({ to: '#workshop', text: 'room reply' });
    await wait(
      () =>
        state().messages.length === 2 &&
        state().snapshot.channels[0].unread === 1,
    );
    assert.deepEqual(
      state().messages.map((m) => m.text),
      ['@blair\nplease check', 'room reply'],
    );
    await chat.markVisible();
    assert.deepEqual(
      (await inbox(env.OCTAGON_ALEX_TOKEN)).map((m) => m.text),
      ['private'],
    );
  },
);

test('a slow DM history response cannot replace a newer conversation or its draft', async (t) => {
  const delayed = Promise.withResolvers();
  const { key, type, state } = await setup(t, {
    history: async (address) =>
      address === '@blair'
        ? delayed.promise
        : {
            messages: [{ id: 20, from: '@casey', text: 'casey inbox', at: 1 }],
          },
  });
  type('/msg blair');
  key('enter');
  await flush();
  assert.equal(state().loading, true);
  type('draft for blair');
  key('switch');
  type('casey');
  key('enter');
  await flush();
  type('draft for casey');
  delayed.resolve({
    messages: [{ id: 10, from: '@blair', text: 'different inbox', at: 1 }],
  });
  await flush();
  assert.equal(state().address, '@casey');
  assert.equal(state().draft, 'draft for casey');
  assert.deepEqual(
    state().messages.map((m) => m.text),
    ['casey inbox'],
  );
});

test('a queued send stays in the original room while switching to a DM', async (t) => {
  const delivery = Promise.withResolvers();
  const { key, type, state, view } = await setup(t, {
    send: async (post) => {
      assert.equal(post.to, '#workshop');
      assert.deepEqual(post.mentions, ['@blair', '@casey']);
      return delivery.promise;
    },
  });
  type('@everyone check in');
  assert.match(
    view()
      .rows.flat()
      .map((cell) => cell.text)
      .join(''),
    /Addressing +@blair +@casey/,
  );
  key('enter');
  key('switch');
  type('blair');
  key('enter');
  type('private draft');
  delivery.resolve({ id: 99 });
  await flush();
  assert.equal(state().draft, 'private draft');
  assert.equal(state().address, '@blair');
  key('switch');
  type('workshop');
  key('enter');
  assert.equal(state().draft, '');
});
