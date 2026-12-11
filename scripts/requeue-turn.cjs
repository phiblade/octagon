const { randomUUID } = require('node:crypto');
const { statSync } = require('node:fs');
const { DatabaseSync, backup } = require('node:sqlite');
const { loadOctagonConfig } = require('../dist/octagon/main');

const terminalErrors = ['Provider turn interrupted', 'Provider turn failed'];

/** Requeue one proven terminal local turn without touching other conversations. */
async function requeueTurn(databasePath, agent, requestedBatch) {
  if (!statSync(databasePath).isFile())
    throw new Error('Configured database path is not a file');
  const db = new DatabaseSync(databasePath);
  try {
    db.exec('PRAGMA busy_timeout=100; PRAGMA locking_mode=EXCLUSIVE;');
    const application = db
      .prepare('PRAGMA application_id')
      .get().application_id;
    const version = db.prepare('PRAGMA user_version').get().user_version;
    if (application !== 0x4f435447 || version !== 7)
      throw new Error('Database is not an Octagon schema 7 database');
    const provider = db
      .prepare(
        "SELECT json_extract(data, '$.type') AS type FROM provider_sessions WHERE json_extract(data, '$.id') = ?",
      )
      .get(agent)?.type;
    if (provider !== 'gpt-plan-local')
      throw new Error('Durable agent must be a gpt-plan-local worker');
    const rows = db
      .prepare(
        `SELECT id AS key, json_extract(data, '$.id') AS batch,
                json_extract(data, '$.error') AS error
           FROM batches
          WHERE json_extract(data, '$.bridge_id') = ?
            AND json_extract(data, '$.complete') = 0
            AND json_extract(data, '$.state') = 'blocked'
            AND json_extract(data, '$.error') IN (?, ?)`,
      )
      .all(agent, ...terminalErrors);
    const matches = rows.filter(
      (row) =>
        !requestedBatch ||
        row.key === requestedBatch ||
        row.batch === requestedBatch,
    );
    if (matches.length !== 1)
      throw new Error(
        matches.length
          ? `Multiple terminal turns for ${agent}; pass one batch ID: ${matches.map((row) => row.batch).join(', ')}`
          : `No blocked interrupted or failed turn found for ${agent}`,
      );
    const target = matches[0];
    const backupPath = `${databasePath}.before-requeue-${Date.now()}-${randomUUID()}.sqlite`;
    await backup(db, backupPath);
    db.exec('BEGIN IMMEDIATE;');
    try {
      const result = db
        .prepare(
          `UPDATE batches
              SET data = json_set(data,
                '$.state', 'prepared',
                '$.checks', 0,
                '$.retry_at', 0,
                '$.error', NULL)
            WHERE id = ?
              AND json_extract(data, '$.bridge_id') = ?
              AND json_extract(data, '$.complete') = 0
              AND json_extract(data, '$.state') = 'blocked'
              AND json_extract(data, '$.error') = ?`,
        )
        .run(target.key, agent, target.error);
      if (result.changes !== 1)
        throw new Error('Target changed during recovery; database unchanged');
      db.exec('COMMIT;');
    } catch (error) {
      db.exec('ROLLBACK;');
      throw error;
    }
    return { agent, batch: target.batch, backupPath };
  } finally {
    db.close();
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    console.log('Usage: npm run requeue:turn -- <agent> [batch-id]');
    return;
  }
  if (!args[0] || args.length > 2)
    throw new Error('Usage: npm run requeue:turn -- <agent> [batch-id]');
  const config = loadOctagonConfig(
    process.env.OCTAGON_CONFIG ?? 'octagon.yaml',
  );
  if (config.agents[args[0]]?.agent.type !== 'gpt-plan-local')
    throw new Error('Agent must be a configured gpt-plan-local worker');
  const result = await requeueTurn(config.database_path, args[0], args[1]);
  console.log(`[octagon] Requeued ${result.agent} batch ${result.batch}`);
  console.log(`[octagon] Database backup: ${result.backupPath}`);
}

if (require.main === module)
  void main().catch((error) => {
    console.error(
      '[octagon]',
      error instanceof Error && /database is locked/.test(error.message)
        ? 'Stop Octagon before requeueing a turn; database is locked'
        : error instanceof Error
          ? error.message
          : 'Turn recovery failed',
    );
    process.exitCode = 1;
  });

module.exports = { requeueTurn };
