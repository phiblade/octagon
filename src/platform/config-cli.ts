import { config as loadEnv } from 'dotenv';
import { isDeepStrictEqual } from 'node:util';
import { databasePath } from './config';
import { PlatformDatabase } from './database';
import { renameParticipant, renameRole } from './rename';
import { editSettings, importSettings, readSettings } from './settings';

const usage = `npm run config -- import FILE [--replace]
npm run config -- get [PATH]
npm run config -- set PATH VALUE
npm run config -- add PATH VALUE
npm run config -- subtract PATH VALUE
npm run config -- delete PATH
npm run config -- rename-participant OLD NEW [DISPLAY_NAME]
npm run config -- rename-role OLD NEW

Stop Octagon first. Use dotted paths and zero-based indexes.
Values are plain strings or JSON. Quote numeric IDs as JSON strings.
Add and subtract apply to lists and numbers. Set replaces the whole value.
OCTAGON_DB selects the SQLite database. See docs/platform-setup.md.`;

function parseValue(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    if (/^\s*[[{"]/.test(text)) throw new Error('Invalid JSON value');
    return text;
  }
}

function locate(root: Record<string, unknown>, path: string, create = false) {
  const parts = path.split('.');
  if (parts[0] === 'rooms') parts[0] = 'channels';
  let parent = root;
  for (const [i, key] of parts.entries()) {
    if (
      !/^[a-z0-9_]+$/.test(key) ||
      ['__proto__', 'prototype', 'constructor'].includes(key)
    )
      throw new Error('Invalid configuration path');
    if (
      Array.isArray(parent) &&
      (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= parent.length)
    )
      throw new Error('Invalid list index');
    const value = Object.prototype.hasOwnProperty.call(parent, key)
      ? parent[key]
      : undefined;
    if (i === parts.length - 1) return { parent, key, value };
    if (create && value === undefined) {
      parent = parent[key] = {};
      continue;
    }
    if (!value || typeof value !== 'object')
      throw new Error(
        'Unknown configuration path. Set the parent object first',
      );
    parent = value as Record<string, unknown>;
  }
  throw new Error('Invalid configuration path');
}

function edit(
  root: Record<string, unknown>,
  operation: string,
  path: string,
  text?: string,
) {
  if (['version', 'database_path'].includes(path))
    throw new Error('Version and database path are read-only');
  const { parent, key, value } = locate(
    root,
    path,
    operation === 'set' || operation === 'add',
  );
  if (operation === 'set') {
    parent[key] = parseValue(text!);
    return;
  }
  if (value === undefined) {
    if (operation !== 'add') throw new Error('Unknown configuration path');
    parent[key] = [parseValue(text!)];
    return;
  }
  if (operation === 'delete') {
    if (Array.isArray(parent)) parent.splice(Number(key), 1);
    else delete parent[key];
    return;
  }
  const operand = parseValue(text!);
  if (typeof value === 'number' && typeof operand === 'number') {
    parent[key] = operation === 'add' ? value + operand : value - operand;
  } else if (Array.isArray(value)) {
    if (operation === 'add') value.push(operand);
    else {
      const index = value.findIndex((item) => isDeepStrictEqual(item, operand));
      if (index === -1) throw new Error('Value is absent from the list');
      value.splice(index, 1);
    }
  } else throw new Error('Use add and subtract on lists or with two numbers');
}

function main(args: string[]) {
  const [command, path, value] = args;
  if (!args.length || (command === '--help' && args.length === 1)) {
    console.log(usage);
    return;
  }
  loadEnv({ path: process.env.OCTAGON_ENV_FILE ?? '.env' });
  if (command === 'rename-role' && args.length === 3) {
    editSettings((document, db) => renameRole(document, path, value, db));
    console.log('Renamed role', path, 'to', value);
    return;
  }
  if (
    command === 'rename-participant' &&
    (args.length === 3 || args.length === 4)
  ) {
    editSettings((document, db) =>
      renameParticipant(document, db, path, value, args[3]),
    );
    console.log('Renamed @' + path + ' to @' + value);
    return;
  }
  if (
    command === 'import' &&
    (args.length === 2 || (args.length === 3 && value === '--replace'))
  ) {
    const destination = importSettings(path, value === '--replace');
    console.log('Imported settings into', destination);
    if (destination !== databasePath())
      console.log('Set OCTAGON_DB to this path for subsequent commands.');
    return;
  }
  if (command === 'get' && args.length <= 2) {
    const storage = new PlatformDatabase(databasePath(), 'read');
    try {
      const { document } = readSettings(storage);
      const root = { ...document, database_path: storage.path };
      const result = path === undefined ? root : locate(root, path).value;
      if (result === undefined) throw new Error('Unknown configuration path');
      console.log(JSON.stringify(result, null, 2));
    } finally {
      storage.close();
    }
    return;
  }
  if (
    (['set', 'add', 'subtract'].includes(command) && args.length === 3) ||
    (command === 'delete' && args.length === 2)
  ) {
    editSettings((root) => edit(root, command, path, value));
    console.log('Updated', path);
    return;
  }
  throw new Error(usage);
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(
    '[octagon]',
    error instanceof Error ? error.message : 'Configuration failed',
  );
  process.exitCode = 1;
}
