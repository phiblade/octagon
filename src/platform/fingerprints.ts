import { createHash, createHmac, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, lstatSync, writeFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { transaction } from './sqlite';

const keys = new WeakMap<DatabaseSync, Buffer>();

/** A database copy alone must not act as a dictionary of short message bodies. */
function databaseKey(db: DatabaseSync): Buffer {
  const saved = keys.get(db);
  if (saved) return saved;
  const file = db
    .prepare("SELECT file FROM pragma_database_list WHERE name='main'")
    .get()?.file;
  let key: Buffer;
  if (typeof file === 'string' && file) {
    const path = file + '.room-key';
    if (!existsSync(path)) {
      if (
        db
          .prepare(
            "SELECT 1 FROM room_publications WHERE fingerprint LIKE 'v1:%' LIMIT 1",
          )
          .get()
      )
        throw new Error(
          'Restore the missing channel fingerprint key before sending',
        );
      writeFileSync(path, randomBytes(32), {
        mode: 0o600,
        flag: 'wx',
        flush: true,
      });
    }
    const stat = lstatSync(path);
    if (
      !stat.isFile() ||
      stat.size !== 32 ||
      (process.platform !== 'win32' && stat.mode & 0o077)
    )
      throw new Error(
        'The channel fingerprint key must be a private 32-byte file',
      );
    key = readFileSync(path);
  } else {
    key = randomBytes(32);
  }
  keys.set(db, key);
  return key;
}

/** Offline checks must never generate a replacement key for a restored database. */
export function checkFingerprintKey(db: DatabaseSync) {
  if (
    db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='room_publications'",
      )
      .get() &&
    db
      .prepare(
        "SELECT 1 FROM room_publications WHERE fingerprint LIKE 'v1:%' LIMIT 1",
      )
      .get()
  )
    databaseKey(db);
}

function keyed(db: DatabaseSync, id: number, digest: string) {
  return (
    'v1:' +
    createHmac('sha256', databaseKey(db))
      .update('octagon-room:' + id + ':' + digest)
      .digest('hex')
  );
}

export function fingerprint(db: DatabaseSync, id: number, bodyJson: string) {
  return keyed(db, id, createHash('sha256').update(bodyJson).digest('hex'));
}

// Protect even already-redacted legacy messages without retrieving Discord history.
export function upgradeFingerprints(db: DatabaseSync) {
  const legacy = db.prepare(
    'SELECT message_id, fingerprint FROM room_publications WHERE length(fingerprint)=64',
  );
  if (!legacy.get()) return;
  transaction(db, () => {
    const update = db.prepare(
      'UPDATE room_publications SET fingerprint=? WHERE message_id=?',
    );
    for (const row of legacy.all()) {
      const id = Number(row.message_id);
      update.run(keyed(db, id, String(row.fingerprint)), id);
    }
  });
}
