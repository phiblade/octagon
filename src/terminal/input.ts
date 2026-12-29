export type Mouse = {
  kind: 'mouse';
  x: number;
  y: number;
  button: number;
  release: boolean;
};

export type Input = Mouse | { kind: 'key' | 'text' | 'paste'; value: string };

const keys: Record<string, string> = {
  '\x02': 'sidebar',
  '\x03': 'quit',
  '\x04': 'delete',
  '\x0b': 'switch',
  '\x10': 'profile',
  '\x0f': 'link',
  '\x7f': 'backspace',
  '\b': 'backspace',
  '\t': 'tab',
  '\r': 'enter',
  '\n': 'newline',
  '\x01': 'home',
  '\x05': 'end',
  '\x17': 'word',
  '\x15': 'clear',
  '\x1b': 'escape',
  '\x1b[A': 'up',
  '\x1b[B': 'down',
  '\x1b[C': 'right',
  '\x1b[D': 'left',
  '\x1b[1;5D': 'divider-left',
  '\x1b[1;5C': 'divider-right',
  '\x1b[H': 'home',
  '\x1b[F': 'end',
  '\x1b[1~': 'home',
  '\x1b[4~': 'end',
  '\x1b[Z': 'backtab',
  '\x1b[3~': 'delete',
  '\x1b[5~': 'pgup',
  '\x1b[6~': 'pgdn',
  '\x1b[27;2;13~': 'newline',
  '\x1b\r': 'newline',
  '\x1bOP': 'help',
  '\x1b[P': 'help',
  '\x1b[1P': 'help',
  '\x1b[11~': 'help',
  '\x1bOQ': 'theme',
  '\x1b[Q': 'theme',
  '\x1b[1Q': 'theme',
  '\x1b[12~': 'theme',
};

// Enhanced keyboards distinguish Shift+Enter, but also encode Esc and Ctrl
// shortcuts as CSI u instead of the single bytes in the legacy key table.
function keyName(token: string) {
  if (!token.startsWith('\x1b[') || !token.endsWith('u')) return keys[token];
  const match = /^(\d+)(?:;(\d+)(?::([123]))?)?$/.exec(token.slice(2, -1));
  if (!match || match[3] === '3') return; // Ignore key releases.
  const code = Number(match[1]);
  // Modifiers are one-based. Ignore Caps Lock and Num Lock.
  const modifiers = (Number(match[2] ?? 1) - 1) & 63;
  if (code === 13 || code === 57414) {
    if (modifiers === 0) return 'enter';
    if (modifiers === 1 || modifiers === 2) return 'newline';
  }
  if (code === 9 && modifiers === 1) return 'backtab';
  if (modifiers === 4 && code >= 97 && code <= 122)
    return keys[String.fromCharCode(code - 96)];
  if (modifiers === 0 && code < 128) return keys[String.fromCharCode(code)];
}

export function clean(text: string) {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '    ')
    .replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, (char) =>
      char === '\n' ? char : '',
    );
}

/** Keep CSI sequences, mouse packets and bracketed paste intact across stdin chunks. */
export function decodeInput(emit: (event: Input) => void) {
  let buffer = '';
  let paste = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function write(chunk: string) {
    clearTimeout(timer);
    buffer += chunk;
    while (buffer) {
      if (paste) {
        const end = buffer.indexOf('\x1b[201~');
        if (end < 0) return;
        emit({ kind: 'paste', value: clean(buffer.slice(0, end)) });
        buffer = buffer.slice(end + 6);
        paste = false;
        continue;
      }
      const text = /^[^\p{Cc}]+/u.exec(buffer)?.[0];
      if (text) {
        buffer = buffer.slice(text.length);
        emit({ kind: 'text', value: clean(text) });
        continue;
      }
      if (buffer === '\x1b') {
        timer = setTimeout(() => {
          buffer = '';
          emit({ kind: 'key', value: 'escape' });
        }, 35);
        return;
      }
      let token = buffer[0];
      if (buffer.startsWith('\x1b[') || buffer.startsWith('\x1bO')) {
        const suffix = /^(?:\[[0-?]*[ -/]*[@-~]|O.)/.exec(buffer.slice(1))?.[0];
        const sequence = suffix && '\x1b' + suffix;
        if (!sequence && buffer.length < 64) return;
        token = sequence ?? buffer;
      } else if (buffer.startsWith('\x1b\r')) token = buffer.slice(0, 2);
      buffer = buffer.slice(token.length);
      if (token === '\x1b[200~') {
        paste = true;
        continue;
      }
      const mouse = /^\[<(\d+);(\d+);(\d+)([mM])$/.exec(token.slice(1));
      if (mouse)
        emit({
          kind: 'mouse',
          button: Number(mouse[1]),
          x: Number(mouse[2]) - 1,
          y: Number(mouse[3]) - 1,
          release: mouse[4] === 'm',
        });
      else {
        const value = keyName(token);
        if (value) emit({ kind: 'key', value });
      }
    }
  }

  return {
    write,
    close() {
      clearTimeout(timer);
    },
  };
}
