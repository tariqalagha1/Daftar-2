/**
 * Versioned, transactional SQLite migrations.
 *
 * Level 1 is whatever `db/schema-sqlite.sql` + `db/arch-c.sql` +
 * `db/functional.sql` create on a fresh file. Levels 2..n are the numbered
 * files in `db/migrations/`, applied in order, each inside one IMMEDIATE
 * transaction.
 *
 * Before the first pending migration the database file is backed up to
 * `<dataDir>/backups/pre-migration-v<level>-<timestamp>.db` (after a WAL
 * truncate, so the copy is a complete database). If a migration throws, the
 * transaction is rolled back, the transaction file is replaced with that
 * backup and the original error is re-thrown — the process refuses to start
 * instead of running on a half-upgraded schema.
 *
 * Recovery behaviour (documented for the operator): the backups directory
 * holds the last 10 pre-upgrade snapshots; restoring one by hand is
 * `cp backups/<file> <database file>` with the app stopped, then delete any
 * `-wal`/`-shm` siblings.
 */
import fs from 'node:fs';
import path from 'node:path';

const KEEP_BACKUPS = 10;

function readLevel(db) {
  try {
    const row = db.prepare("SELECT value FROM schema_meta WHERE key = 'migration_level'").get();
    return row?.value ? Number(row.value) : 1;
  } catch {
    return 1;
  }
}

function pendingFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => /^\d+_.*\.sql$/.test(f))
    .map((f) => ({ file: f, level: Number(f.split('_')[0]) }))
    .sort((a, b) => a.level - b.level);
}

function backup(db, file, dataDir, level, log) {
  const dir = path.join(dataDir, 'backups');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(dir, `pre-migration-v${level}-${stamp}.db`);
  try {
    // FULL, never TRUNCATE: a TRUNCATE checkpoint deletes the -wal file in
    // this SQLite build, which strands any other process that holds the
    // database open on a deleted handle. FULL gets the same complete copy
    // without removing the WAL.
    db.pragma('wal_checkpoint(FULL)');
  } catch { /* non-fatal: checkpoint only improves the copy */ }
  fs.copyFileSync(file, dest);
  fs.chmodSync(dest, 0o600);

  const old = fs.readdirSync(dir).filter((f) => f.startsWith('pre-migration-')).sort();
  for (const f of old.slice(0, Math.max(0, old.length - KEEP_BACKUPS))) {
    try { fs.unlinkSync(path.join(dir, f)); } catch { /* ignore */ }
  }
  log?.(`[migrate] backup written: ${dest}`);
  return dest;
}

/**
 * @param {import('better-sqlite3').Database} db open connection
 * @param {{file: string, root: string, dataDir: string, log?: Function}} opts
 * @returns {{from: number, to: number, applied: string[], backup: string|null}}
 */
export function runMigrations(db, { file, root, dataDir, log = console.log }) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  );
  const from = readLevel(db);
  const all = pendingFiles(path.join(root, 'db', 'migrations'));
  const todo = all.filter((m) => m.level > from);
  if (!todo.length) return { from, to: from, applied: [], backup: null };

  const check = db.pragma('integrity_check', { simple: true });
  if (check !== 'ok') {
    throw new Error(`refusing to migrate: integrity_check returned "${check}"`);
  }

  const snapshot = backup(db, file, dataDir, from, log);
  const applied = [];

  for (const m of todo) {
    const sql = fs.readFileSync(path.join(root, 'db', 'migrations', m.file), 'utf8');
    // A migration may rebuild a table (SQLite cannot drop NOT NULL in place).
    // Foreign keys must be off while the table is dropped and renamed, or the
    // DROP would cascade into child rows. The pragma is a no-op inside a
    // transaction, so it is toggled here, and `foreign_key_check` below is what
    // proves the rebuild left no orphans before anything is committed.
    const fkWasOn = db.pragma('foreign_keys', { simple: true }) === 1;
    if (fkWasOn) db.pragma('foreign_keys = OFF');
    try {
      db.exec('BEGIN IMMEDIATE');
      db.exec(sql);
      const orphans = db.pragma('foreign_key_check');
      if (orphans.length) {
        throw new Error(`foreign_key_check found ${orphans.length} orphan row(s) after ${m.file}`);
      }
      db.prepare(
        "INSERT INTO schema_meta (key, value) VALUES ('migration_level', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      ).run(String(m.level));
      db.exec('COMMIT');
      if (fkWasOn) db.pragma('foreign_keys = ON');
      applied.push(m.file);
      log?.(`[migrate] applied ${m.file} (level ${m.level})`);
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      if (fkWasOn) { try { db.pragma('foreign_keys = ON'); } catch { /* closing anyway */ } }
      // Restore the pre-upgrade file so the next start sees a consistent level.
      try {
        db.close();
        fs.copyFileSync(snapshot, file);
        for (const suffix of ['-wal', '-shm']) {
          const s = file + suffix;
          if (fs.existsSync(s)) fs.unlinkSync(s);
        }
      } catch (restoreErr) {
        log?.(`[migrate] RESTORE FAILED: ${restoreErr.message} — restore ${snapshot} manually`);
      }
      const wrapped = new Error(`migration ${m.file} failed: ${err.message}`);
      wrapped.code = 'MIGRATION_FAILED';
      wrapped.restoredFrom = snapshot;
      throw wrapped;
    }
  }

  return { from, to: todo[todo.length - 1].level, applied, backup: snapshot };
}

export const migrationDir = (root) => path.join(root, 'db', 'migrations');
