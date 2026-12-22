import type { DatabaseSync } from 'node:sqlite';

/** Keep the transaction synchronous. All transport work happens outside it. */
export function transaction<T>(
  db: DatabaseSync,
  run: () => T,
  mode: 'EXCLUSIVE' | 'IMMEDIATE' = 'IMMEDIATE',
): T {
  db.exec(`BEGIN ${mode}`);
  try {
    const result = run();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // SQLite can roll back the transaction itself before returning an error.
    }
    throw error;
  }
}
