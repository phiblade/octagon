import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { sidebarDelay } from './model.js';
import { themeName } from './theme.js';

// Local display preferences, independent of the server, identity and checkout.
function preference<T extends string | number>(
  file: string,
  parse: (value: string) => T,
  fallback: T,
  root = process.env.XDG_CONFIG_HOME || join(homedir(), '.config'),
) {
  const directory = join(root, 'octagon');
  const path = join(directory, file);
  return {
    load(override?: string): T {
      if (override !== undefined) return parse(override);
      try {
        return parse(readFileSync(path, 'utf8'));
      } catch {
        // A missing or obsolete preference should never prevent opening chat.
        return fallback;
      }
    },
    save(value: T) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const temp = path + '.' + randomUUID();
      writeFileSync(temp, value + '\n', { flag: 'wx', mode: 0o600 });
      try {
        renameSync(temp, path);
      } catch (error) {
        unlinkSync(temp);
        throw error;
      }
    },
  };
}

export function themePreference(root?: string) {
  return preference('chat-theme', themeName, 'octagon', root);
}

export function sidebarAutoHidePreference(root?: string) {
  return preference('chat-sidebar-auto-hide', sidebarDelay, 0, root);
}
