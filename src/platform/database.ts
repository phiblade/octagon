import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  statSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { transaction } from './sqlite';

const applicationId = 0x4f435438; // OCT8
const schemaVersion = 8;

function prepareDatabase(path: string) {
  mkdirSync(dirname(resolve(path)), { recursive: true, mode: 0o700 });
  // SQLite inherits the process umask when creating a file itself.
  try {
    closeSync(openSync(path, 'wx', 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

function verifyDatabase(db: DatabaseSync, create: boolean): void {
  const application = db.prepare('PRAGMA application_id').get()?.application_id;
  const version = db.prepare('PRAGMA user_version').get()?.user_version;
  if (application === applicationId && version === schemaVersion) return;
  const schema = db
    .prepare(
      `
      SELECT name FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT 1
    `,
    )
    .get();
  if (!create || application !== 0 || version !== 0 || schema) {
    throw new Error(
      'Not an Octagon coordination database. Configure a separate version 8 database.',
    );
  }
  db.exec(`
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sender TEXT NOT NULL,
        destination TEXT NOT NULL,
        conversation TEXT NOT NULL,
        body_json TEXT NOT NULL,
        mentions TEXT NOT NULL,
        sent_at INTEGER NOT NULL,
        requested_wake INTEGER NOT NULL CHECK (requested_wake IN (0, 1)),
        retry_key TEXT,
        UNIQUE (sender, retry_key)
      ) STRICT;
      CREATE INDEX message_history ON messages (conversation, id);
      CREATE TABLE receipts (
        recipient TEXT NOT NULL,
        message_id INTEGER NOT NULL REFERENCES messages(id),
        wake INTEGER NOT NULL CHECK (wake IN (0, 1)),
        steer INTEGER NOT NULL CHECK (steer IN (0, 1)),
        can_command INTEGER NOT NULL DEFAULT 0 CHECK (can_command IN (0, 1)),
        acknowledged_at INTEGER,
        notified_at INTEGER,
        PRIMARY KEY (recipient, message_id)
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX receipt_inbox ON receipts (recipient, message_id)
        WHERE acknowledged_at IS NULL;
      CREATE INDEX receipt_pending ON receipts (recipient, message_id)
        WHERE acknowledged_at IS NULL AND notified_at IS NULL AND (wake = 1 OR steer = 1);
      PRAGMA application_id=${applicationId};
      PRAGMA user_version=${schemaVersion};
    `);
}

export class PlatformDatabase {
  readonly db: DatabaseSync;
  private closed = false;

  constructor(
    readonly path: string,
    mode: 'read' | 'existing' | 'create' = 'create',
  ) {
    if (mode === 'create') {
      if (path !== ':memory:') prepareDatabase(path);
    } else if (!existsSync(path)) {
      throw new Error(
        'No coordination database. Run npm run init:platform or npm run config -- import FILE',
      );
    }
    this.db = new DatabaseSync(path, { readOnly: mode === 'read' });
    try {
      if (mode === 'read') {
        verifyDatabase(this.db, false);
        return;
      }
      this.db.exec(`
        PRAGMA busy_timeout=100;
        PRAGMA locking_mode=EXCLUSIVE;
        PRAGMA synchronous=FULL;
        PRAGMA foreign_keys=ON;
        PRAGMA secure_delete=ON;
      `);
      transaction(
        this.db,
        () => {
          verifyDatabase(this.db, mode === 'create');
          // Older v8 receipts predate command grants. Never upgrade their authority.
          if (
            !this.db
              .prepare(
                "SELECT 1 FROM pragma_table_info('receipts') WHERE name='can_command'",
              )
              .get()
          )
            this.db.exec(
              'ALTER TABLE receipts ADD COLUMN can_command INTEGER NOT NULL DEFAULT 0 CHECK (can_command IN (0, 1))',
            );
        },
        'EXCLUSIVE',
      );
      // Only tighten existing files after verifying they belong to Octagon.
      if (
        path !== ':memory:' &&
        process.platform !== 'win32' &&
        statSync(path).mode & 0o077
      )
        chmodSync(path, 0o600);
    } catch (error) {
      this.db.close();
      if (
        error instanceof Error &&
        'errcode' in error &&
        typeof error.errcode === 'number' &&
        [5, 6].includes(error.errcode & 0xff)
      )
        throw new Error(
          'Octagon coordination database already has an owner. Stop Octagon first',
        );
      throw error;
    }
  }

  close(): void {
    if (this.closed) return;
    this.db.close();
    this.closed = true;
  }
}
