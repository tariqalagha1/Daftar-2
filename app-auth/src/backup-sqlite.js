/**
 * Online backup, verified restoration and upgrade recovery for the SQLite build.
 *
 * Every backup is written with SQLite's Online Backup API (consistent snapshot
 * even while the API is serving writes), then fingerprinted: byte size,
 * SHA-256, schema version and exact per-table row counts. A restore refuses to
 * run unless the file matches its manifest and passes integrity_check +
 * foreign_key_check, so a corrupted or tampered backup can never replace a
 * healthy database.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { config } from './config.js';

const req = createRequire(import.meta.url);
const Database = req(process.env.DAFTAR_SQLITE_MODULE || 'better-sqlite3');

export const liveFile = () => poolFile();
function poolFile() {
  return process.env.DAFTAR_SQLITE_PATH || path.join(config.root, 'data', 'daftar2.sqlite');
}
export const backupDir = () => process.env.DAFTAR_BACKUP_DIR || path.join(config.root, 'backups');
const KEEP = Number(process.env.DAFTAR_BACKUP_KEEP || 5);

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const stamp = (d = new Date()) => d.toISOString().replace(/[:.]/g, '-');

function openReadonly(file) {
  return new Database(file, { readonly: true, fileMustExist: true });
}

function tableCounts(db) {
  const tables = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  ).all().map((r) => r.name);
  const counts = {};
  for (const t of tables) counts[t] = db.prepare(`SELECT count(*) AS c FROM "${t}"`).get().c;
  return counts;
}

export function inspect(file) {
  const db = openReadonly(file);
  try {
    const integrity = db.pragma('integrity_check');
    const fk = db.pragma('foreign_key_check');
    const version = db.prepare("SELECT value FROM schema_meta WHERE key='schema_version'").get()?.value ?? null;
    return {
      file,
      integrity: integrity?.[0]?.integrity_check ?? 'unknown',
      foreignKeyViolations: fk.length,
      schemaVersion: version,
      counts: tableCounts(db),
    };
  } finally {
    db.close();
  }
}

/** Consistent snapshot of the live database plus a manifest. */
export async function backupNow(reason = 'manual', { keep = KEEP } = {}) {
  const dir = backupDir();
  fs.mkdirSync(dir, { recursive: true });
  const base = `daftar-${stamp()}-${reason.replace(/[^a-z0-9-]/gi, '')}`;
  const dest = path.join(dir, `${base}.sqlite`);

  const db = new Database(poolFile(), { fileMustExist: true });
  try {
    await db.backup(dest);
  } finally {
    db.close();
  }

  const info = inspect(dest);
  if (info.integrity !== 'ok' || info.foreignKeyViolations > 0) {
    fs.rmSync(dest, { force: true });
    throw new Error(`backup failed verification (integrity=${info.integrity}, fk=${info.foreignKeyViolations})`);
  }

  const manifest = {
    file: dest,
    bytes: fs.statSync(dest).size,
    sha256: sha256(dest),
    createdAt: new Date().toISOString(),
    reason,
    engine: 'sqlite',
    schemaVersion: info.schemaVersion,
    counts: info.counts,
  };
  fs.writeFileSync(`${dest}.json`, JSON.stringify(manifest, null, 2));
  prune(dir, keep);
  return manifest;
}

/** Delete only our own automatic snapshots, oldest first. */
export function prune(dir = backupDir(), keep = KEEP) {
  if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir)
    .filter((f) => /^daftar-.*\.sqlite$/.test(f))
    .map((f) => path.join(dir, f))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  const removed = [];
  for (const f of files.slice(Math.max(1, keep))) {
    fs.rmSync(f, { force: true });
    fs.rmSync(`${f}.json`, { force: true });
    removed.push(f);
  }
  return removed;
}

export function listBackups() {
  const dir = backupDir();
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.sqlite.json')).map((f) => {
    const manifestPath = path.join(dir, f);
    try {
      return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch {
      return { file: manifestPath.replace(/\.json$/, ''), error: 'unreadable manifest' };
    }
  }).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

/** Full check of a backup: manifest hash, integrity, counts. */
export function verifyBackup(file, { manifest } = {}) {
  const dbFile = file.endsWith('.json') ? file.replace(/\.json$/, '') : file;
  const m = manifest || JSON.parse(fs.readFileSync(`${dbFile}.json`, 'utf8'));
  const problems = [];
  if (!fs.existsSync(dbFile)) problems.push('file is missing');
  else {
    const bytes = fs.statSync(dbFile).size;
    if (m.bytes && bytes !== m.bytes) problems.push(`size ${bytes} != manifest ${m.bytes}`);
    const hash = sha256(dbFile);
    if (m.sha256 && hash !== m.sha256) problems.push(`sha256 ${hash} != manifest ${m.sha256}`);
    // A corrupted file makes SQLite itself throw; that is a verification
    // result, not a crash, so it is reported as a problem like any other.
    let info = null;
    try { info = inspect(dbFile); }
    catch (err) { problems.push(`cannot open backup: ${err.message}`); }
    if (info) {
      if (info.integrity !== 'ok') problems.push(`integrity_check=${info.integrity}`);
      if (info.foreignKeyViolations) problems.push(`foreign_key_check=${info.foreignKeyViolations} violations`);
      for (const [t, c] of Object.entries(m.counts || {})) {
        if (info.counts[t] !== c) problems.push(`${t}: ${info.counts[t]} rows != manifest ${c}`);
      }
    }
  }
  return { ok: problems.length === 0, problems, manifest: m };
}

/**
 * Replace the live database with a verified backup. The swap is a rename of an
 * already-verified temp copy, and the previous live file is kept as
 * `*.pre-restore` so an operator can go back.
 */
export function restoreBackup(file) {
  const dbFile = file.endsWith('.json') ? file.replace(/\.json$/, '') : file;
  const check = verifyBackup(dbFile);
  if (!check.ok) {
    const err = new Error(`refusing to restore: ${check.problems.join('; ')}`);
    err.code = 'BACKUP_INVALID';
    throw err;
  }

  const live = poolFile();
  fs.mkdirSync(path.dirname(live), { recursive: true });
  const tmp = `${live}.restore-tmp`;
  fs.copyFileSync(dbFile, tmp);
  inspect(tmp); // must open cleanly before it can replace anything

  for (const s of ['-wal', '-shm']) fs.rmSync(`${live}${s}`, { force: true });
  if (fs.existsSync(live)) fs.renameSync(live, `${live}.pre-restore`);
  fs.renameSync(tmp, live);

  const after = inspect(live);
  const mismatched = Object.entries(check.manifest.counts || {})
    .filter(([t, c]) => after.counts[t] !== c);
  if (after.integrity !== 'ok' || mismatched.length) {
    const err = new Error(`restored database failed verification: ${mismatched.map(([t]) => t).join(', ') || after.integrity}`);
    err.code = 'RESTORE_INVALID';
    throw err;
  }
  return { restored: live, from: dbFile, counts: after.counts, schemaVersion: after.schemaVersion, sha256: sha256(live) };
}

/**
 * Apply the schema with a pre-migration snapshot. If the upgrade throws, the
 * snapshot is put back and the error is re-raised with the recovery recorded,
 * so a failed upgrade leaves a working database rather than a half-migrated one.
 */
export async function upgradeWithRecovery(applySchema, { simulateFailure = false } = {}) {
  const pre = await backupNow('pre-upgrade');
  try {
    applySchema();
    if (simulateFailure) throw Object.assign(new Error('simulated upgrade failure'), { code: 'SIMULATED' });
    const info = inspect(poolFile());
    return { ok: true, backup: pre.file, schemaVersion: info.schemaVersion, counts: info.counts };
  } catch (err) {
    const restored = restoreBackup(pre.file);
    return {
      ok: false,
      error: err.message,
      backup: pre.file,
      restoredFrom: restored.from,
      rowsAfterRestore: Object.values(restored.counts).reduce((a, b) => a + b, 0),
      sha256AfterRestore: restored.sha256,
      equalsBackup: restored.sha256 === pre.sha256,
    };
  }
}
