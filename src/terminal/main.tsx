import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { parse } from 'dotenv';
import { render } from 'ink';
import { useEffect } from 'react';
import { useStore } from 'zustand';
import { endpoint, OctagonClient } from '../client/octagon.js';
import { clean, decodeInput } from './input.js';
import { sidebarSide } from './model.js';
import { Screen } from './screen.js';
import { session } from './session.js';
import { themeNames } from './theme.js';
import { sidebarAutoHidePreference, themePreference } from './preferences.js';

function App({ chat }: { chat: ReturnType<typeof session> }) {
  const state = useStore(chat.store);
  useEffect(() => {
    const timer = setInterval(() => void chat.markVisible(), 750);
    return () => clearInterval(timer);
  }, [chat]);
  return <Screen state={state} />;
}

function settings() {
  let file: Record<string, string> = {};
  try {
    file = parse(readFileSync(process.env.OCTAGON_ENV_FILE ?? '.env'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  return { ...file, ...process.env };
}

async function main() {
  const { values } = parseArgs({
    options: {
      help: { type: 'boolean', short: 'h' },
      as: { type: 'string' },
      channel: { type: 'string' },
      room: { type: 'string' }, // Existing launch scripts.
      sidebar: { type: 'string' },
      'sidebar-auto-hide': { type: 'string' },
      theme: { type: 'string' },
      bell: { type: 'boolean' },
      'no-mouse': { type: 'boolean' },
      'read-only': { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(
      [
        'npm run chat -- [--as USER] [--channel CHANNEL|@CONTACT] [--sidebar left|right] [--sidebar-auto-hide SECONDS|off] [--theme NAME] [--bell] [--no-mouse] [--read-only]',
        'Press F2 to preview and save a theme. Override with --theme or OCTAGON_CHAT_THEME (' +
          themeNames.join(', ') +
          ').',
        'Set OCTAGON_CHAT_SIDEBAR to left or right for your default layout.',
        'Ctrl+B toggles the sidebar. Set OCTAGON_CHAT_SIDEBAR_AUTO_HIDE to seconds or off.',
        'Use a human participant token from .env or OCTAGON_CHAT_TOKEN.',
        'OCTAGON_CHAT_URL defaults to http://127.0.0.1:4318. Press F1 for help or Ctrl+C to quit.',
      ].join('\n'),
    );
    return;
  }
  const { stdin, stdout } = process;
  if (!stdin.isTTY || !stdout.isTTY)
    throw new Error('Run npm run chat in an interactive terminal.');
  const env = settings();
  const { origin, local } = endpoint(env.OCTAGON_CHAT_URL);
  const user =
    values.as ??
    env.OCTAGON_CHAT_USER ??
    (!env.OCTAGON_CHAT_TOKEN && local && env.OCTAGON_ALEX_TOKEN
      ? 'alex'
      : undefined);
  if (user && !/^[a-z][a-z0-9_]{0,62}$/.test(user))
    throw new Error('Invalid participant alias.');
  const token =
    env.OCTAGON_CHAT_TOKEN ||
    (local && user && env['OCTAGON_' + user.toUpperCase() + '_TOKEN']);
  if (!token)
    throw new Error(
      'Set OCTAGON_CHAT_TOKEN for a human participant or use --as USER for local tokens.',
    );
  const channel = (values.channel ?? values.room)?.replace(/^([^#@])/, '#$1');
  const mouse = !values['no-mouse'];
  const size = () => ({ width: stdout.columns, height: stdout.rows });
  const api = new OctagonClient(origin, token);
  const theme = themePreference();
  const autoHide = sidebarAutoHidePreference();
  const chat = session(api, {
    ...size(),
    channel,
    user,
    sidebarSide: sidebarSide(values.sidebar ?? env.OCTAGON_CHAT_SIDEBAR),
    sidebarAutoHide: autoHide.load(
      values['sidebar-auto-hide'] ?? env.OCTAGON_CHAT_SIDEBAR_AUTO_HIDE,
    ),
    saveSidebarAutoHide: autoHide.save,
    theme: theme.load(values.theme ?? env.OCTAGON_CHAT_THEME),
    saveTheme: theme.save,
    bell: values.bell,
    readOnly: values['read-only'],
    ring: () => stdout.write('\x07'),
    quit: () => app.unmount(),
    open(value) {
      const url = new URL(value);
      if (
        !['http:', 'https:'].includes(url.protocol) ||
        url.username ||
        url.password
      )
        return;
      const command =
        process.platform === 'darwin'
          ? 'open'
          : process.platform === 'win32'
            ? 'explorer.exe'
            : 'xdg-open';
      const child = spawn(command, [url.href], {
        stdio: 'ignore',
        detached: true,
      });
      child.on('error', () =>
        chat.store.setState({
          notice: 'Cannot open link. Check the default browser.',
        }),
      );
      child.unref();
    },
  });
  const decoder = decodeInput(chat.input);
  const resize = () => chat.store.setState(size());
  const app = render(<App chat={chat} />, {
    alternateScreen: true,
    // Our decoder owns stdin, so Ink's automatic capability probe won't see replies.
    kittyKeyboard: { mode: 'enabled', flags: ['disambiguateEscapeCodes'] },
    exitOnCtrlC: false,
    patchConsole: false,
    interactive: true,
    incrementalRendering: true,
  });
  const quit = () => app.unmount();
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  const restore = () => {
    stdout.write(
      (mouse ? '\x1b[?1006l\x1b[?1002l' : '') + '\x1b[?2004l\x1b[?25h',
    );
    stdin.setRawMode(false);
  };
  process.once('exit', restore);
  try {
    for (const signal of signals) process.once(signal, quit);
    stdout.on('resize', resize);
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.on('data', decoder.write);
    stdout.write('\x1b[?2004h' + (mouse ? '\x1b[?1002h\x1b[?1006h' : ''));
    await Promise.race([chat.connect(), app.waitUntilExit()]);
  } finally {
    chat.close();
    stdin.off('data', decoder.write);
    stdin.pause();
    decoder.close();
    stdout.off('resize', resize);
    for (const signal of signals) process.off(signal, quit);
    process.off('exit', restore);
    app.unmount();
    restore();
  }
}

main().catch((e) => {
  console.error('Octagon · ' + clean(e.message));
  process.exitCode = 1;
});
