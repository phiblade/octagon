import { dirname, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { readConfigDocument } from '../octagon/config';
import { checkRoomBindings } from './bindings';
import { compilePlatformConfig, databasePath } from './config';
import { PlatformDatabase } from './database';
import { transaction } from './sqlite';
import type { PlatformConfig } from './types';

function configured(storage: PlatformDatabase) {
  return storage.db
    .prepare(
      "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='platform_config'",
    )
    .get();
}

export function readSettings(storage: PlatformDatabase) {
  const row =
    configured(storage) &&
    storage.db.prepare('SELECT document FROM platform_config WHERE id=1').get();
  if (!row)
    throw new Error(
      'No stored configuration. Run npm run config -- import FILE',
    );
  let value: unknown;
  try {
    value = JSON.parse(String(row.document));
  } catch {
    throw new Error(
      'Invalid stored configuration. Restore the database or import with --replace',
    );
  }
  return compilePlatformConfig(value, dirname(storage.path), storage.path);
}

function save(
  storage: PlatformDatabase,
  settings: ReturnType<typeof compilePlatformConfig>,
) {
  checkRoomBindings(storage.db, settings.config);
  storage.db.exec(`CREATE TABLE IF NOT EXISTS platform_config (
    id INTEGER PRIMARY KEY CHECK (id=1),
    document TEXT NOT NULL CHECK (json_valid(document))
  ) STRICT`);
  storage.db
    .prepare(
      `INSERT INTO platform_config (id,document) VALUES (1,?)
    ON CONFLICT(id) DO UPDATE SET document=excluded.document`,
    )
    .run(JSON.stringify(settings.document));
}

export function importSettings(
  file: string,
  replace = false,
  destination?: string,
) {
  let source: string;
  try {
    source = readFileSync(file, 'utf8');
  } catch {
    throw new Error('Cannot read configuration import file');
  }
  const settings = compilePlatformConfig(
    readConfigDocument(source),
    dirname(resolve(file)),
    destination ??
      (process.env.OCTAGON_DB === undefined ? undefined : databasePath()),
  );
  const storage = new PlatformDatabase(settings.config.database_path);
  try {
    transaction(storage.db, () => {
      if (!replace && configured(storage))
        throw new Error(
          'Configuration already exists. Use --replace to replace all settings',
        );
      save(storage, settings);
    });
    return storage.path;
  } finally {
    storage.close();
  }
}

export function editSettings(
  edit: (
    document: ReturnType<typeof readSettings>['document'],
    db: PlatformDatabase['db'],
  ) => void,
  options: {
    preview?: boolean;
    validated?: (config: PlatformConfig) => void;
    storage?: PlatformDatabase;
  } = {},
) {
  const storage =
    options.storage ??
    new PlatformDatabase(databasePath(), options.preview ? 'read' : 'existing');
  try {
    const apply = () => {
      const { document } = readSettings(storage);
      edit(document, storage.db);
      const settings = compilePlatformConfig(
        document,
        process.cwd(),
        storage.path,
      );
      if (options.preview) checkRoomBindings(storage.db, settings.config);
      else save(storage, settings);
      options.validated?.(settings.config);
    };
    if (options.preview) apply();
    else transaction(storage.db, apply);
  } finally {
    if (!options.storage) storage.close();
  }
}
