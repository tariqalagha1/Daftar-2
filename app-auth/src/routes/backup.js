/**
 * Data-protection console backend (M01-03).
 *
 * This is a thin, permission-checked HTTP surface over the backup engine that
 * was already certified in M01-01 (`backup-sqlite.js`) — no second snapshot
 * mechanism is introduced here.
 *
 * Rules enforced server-side:
 *  - reading and creating snapshots needs `backup.read` / `backup.create`
 *    (owner and admin); restoring and deleting needs `backup.restore` /
 *    `backup.delete` (owner only, because a restore replaces the whole
 *    installation database);
 *  - every file name is re-resolved inside the backup directory, so a caller
 *    can never reach an arbitrary path through `..` or a manifest field;
 *  - a restore requires the literal confirmation plus the owner's current
 *    password, takes a fresh `pre-restore` snapshot first, and resets the
 *    SQLite pool so live traffic stops writing to the replaced file.
 */
import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { query, pool, ENGINE } from '../db.js';
import { requireAuth } from '../sessions.js';
import { can } from '../permissions.js';
import { ApiError, bad, forbidden, notFound, audit, clientIp, verifyPassword } from '../util.js';
import { backupDir, backupNow, listBackups, verifyBackup, restoreBackup, liveFile } from '../backup-sqlite.js';
import { getSchedule, saveSchedule, runDueSchedules, backupOverview } from '../backupSchedule.js';

export const backupRouter = express.Router();

const UUID = /^[0-9a-f-]{36}$/i;
const SAFE_NAME = /^daftar-[A-Za-z0-9._-]+\.sqlite$/;

async function requireMember(req, companyId, permission) {
  if (!UUID.test(String(companyId || ''))) throw notFound();
  const { rows } = await query(
    "SELECT role FROM membership WHERE user_id = $1 AND company_id = $2 AND status = 'active'",
    [req.auth.user.id, companyId],
  );
  if (!rows.length) throw new ApiError(403, 'not_a_member', 'You are not a member of that company.', 'أنت لست عضواً في هذه الشركة.');
  if (permission && !can(rows[0].role, permission)) throw forbidden();
  return rows[0].role;
}

/** Resolve a caller-supplied snapshot name inside the backup directory only. */
function resolveBackup(name) {
  const raw = String(name || '');
  if (!SAFE_NAME.test(raw)) throw bad('invalid_name', 'Invalid backup name', 'اسم النسخة غير صالح');
  const dir = path.resolve(backupDir());
  const file = path.resolve(dir, raw);
  if (path.dirname(file) !== dir) throw bad('invalid_name', 'Invalid backup name', 'اسم النسخة غير صالح');
  if (!fs.existsSync(file)) throw new ApiError(404, 'backup_not_found', 'That snapshot no longer exists.', 'هذه النسخة لم تعد موجودة.');
  return file;
}

const publicManifest = (m) => ({
  name: m.file ? path.basename(m.file) : null,
  createdAt: m.createdAt || null,
  reason: m.reason || null,
  bytes: m.bytes || null,
  sha256: m.sha256 || null,
  schemaVersion: m.schemaVersion ?? null,
  counts: m.counts || null,
});

backupRouter.get('/companies/:companyId/backups', requireAuth(), async (req, res, next) => {
  try {
    const companyId = req.params.companyId;
    const role = await requireMember(req, companyId, 'backup.read');
    const { dir, live, backups } = await backupOverview();
    const healthy = backups.filter((b) => !b.error && b.sha256).length;
    let liveBytes = null;
    try { liveBytes = fs.statSync(live).size; } catch { liveBytes = null; }
    res.json({
      engine: ENGINE,
      directory: dir,
      live: { path: live, bytes: liveBytes },
      backups: backups.map((b) => ({ ...b, healthy: Boolean(!b.error && b.sha256) })),
      totals: { count: backups.length, healthy },
      scope: 'installation',
      schedule: await getSchedule(companyId),
      permissions: {
        create: can(role, 'backup.create'),
        restore: can(role, 'backup.restore'),
        delete: can(role, 'backup.delete'),
      },
    });
  } catch (err) { next(err); }
});

backupRouter.post('/companies/:companyId/backups', requireAuth(), async (req, res, next) => {
  try {
    const companyId = req.params.companyId;
    await requireMember(req, companyId, 'backup.create');
    const manifest = await backupNow(`manual-${req.auth.user.id.slice(0, 8)}`);
    await audit('backup.create', {
      userId: req.auth.user.id, companyId,
      meta: { name: path.basename(manifest.file), bytes: manifest.bytes, sha256: manifest.sha256 },
      ip: clientIp(req),
    });
    res.status(201).json(publicManifest(manifest));
  } catch (err) { next(err); }
});

backupRouter.post('/companies/:companyId/backups/verify', requireAuth(), async (req, res, next) => {
  try {
    const companyId = req.params.companyId;
    await requireMember(req, companyId, 'backup.read');
    const file = resolveBackup(req.body?.name);
    let result;
    try {
      result = verifyBackup(file);
    } catch (err) {
      result = { ok: false, problems: [err.message], manifest: null };
    }
    await audit('backup.verify', {
      userId: req.auth.user.id, companyId,
      meta: { name: path.basename(file), ok: result.ok, problems: result.problems },
      ip: clientIp(req),
    });
    res.status(result.ok ? 200 : 409).json({
      ok: result.ok,
      problems: result.problems,
      manifest: result.manifest ? publicManifest(result.manifest) : null,
    });
  } catch (err) { next(err); }
});

backupRouter.get('/companies/:companyId/backups/:name/download', requireAuth(), async (req, res, next) => {
  try {
    const companyId = req.params.companyId;
    await requireMember(req, companyId, 'backup.read');
    const file = resolveBackup(req.params.name);
    await audit('backup.download', {
      userId: req.auth.user.id, companyId, meta: { name: path.basename(file) }, ip: clientIp(req),
    });
    res.download(file, path.basename(file));
  } catch (err) { next(err); }
});

backupRouter.delete('/companies/:companyId/backups/:name', requireAuth(), async (req, res, next) => {
  try {
    const companyId = req.params.companyId;
    await requireMember(req, companyId, 'backup.delete');
    const file = resolveBackup(req.params.name);
    if (file === path.resolve(liveFile())) throw bad('live_database', 'Refusing to delete the live database', 'لا يمكن حذف قاعدة البيانات الحالية');
    fs.rmSync(file, { force: true });
    fs.rmSync(`${file}.json`, { force: true });
    await audit('backup.delete', {
      userId: req.auth.user.id, companyId, meta: { name: path.basename(file) }, ip: clientIp(req),
    });
    res.json({ ok: true, deleted: path.basename(file) });
  } catch (err) { next(err); }
});

backupRouter.post('/companies/:companyId/backups/restore', requireAuth(), async (req, res, next) => {
  try {
    const companyId = req.params.companyId;
    await requireMember(req, companyId, 'backup.restore');
    if (ENGINE !== 'sqlite') throw bad('restore_unsupported', 'Restore is available on the desktop SQLite engine only', 'الاستعادة متاحة لنسخة سطح المكتب فقط');
    if (String(req.body?.confirm || '') !== 'RESTORE') {
      throw bad('confirm_required', 'Type RESTORE to confirm', 'اكتب RESTORE للتأكيد');
    }
    const { rows } = await query('SELECT password_hash FROM app_user WHERE id = $1', [req.auth.user.id]);
    const okPassword = rows.length && await verifyPassword(String(req.body?.password || ''), rows[0].password_hash);
    if (!okPassword) throw forbidden('reauth_required', 'Your password is required to restore.', 'كلمة المرور مطلوبة للاستعادة.');

    const file = resolveBackup(req.body?.name);
    const check = verifyBackup(file);
    if (!check.ok) {
      throw new ApiError(409, 'backup_invalid', `Refusing to restore: ${check.problems.join('; ')}`, 'النسخة غير صالحة، تم رفض الاستعادة.');
    }

    const safety = await backupNow('pre-restore');

    await audit('backup.restore.start', {
      userId: req.auth.user.id, companyId,
      meta: { name: path.basename(file), safety: path.basename(safety.file) },
      ip: clientIp(req),
    });

    // A restore swaps the whole file, so every audit row written since the
    // snapshot would vanish with it. Keep the tail in memory and replay it into
    // the restored database: a restore must never erase its own history.
    const { rows: tailRows } = await query(
      'SELECT id, action, user_id, company_id, meta, ip, at FROM audit_log ORDER BY id DESC LIMIT 1000',
    );
    const tailMax = tailRows.length ? Number(tailRows[0].id) : 0;

    const result = restoreBackup(file);
    if (pool && typeof pool.reset === 'function') await pool.reset();

    if (tailRows.length) {
      const { rows: mx } = await query('SELECT COALESCE(MAX(id), 0) AS mx FROM audit_log');
      const restoredMax = Number(mx[0].mx) || 0;
      for (const row of tailRows.slice().reverse()) {
        if (Number(row.id) <= restoredMax || Number(row.id) > tailMax) continue;
        try {
          await query(
            'INSERT INTO audit_log (id, action, user_id, company_id, meta, ip, at) VALUES ($1,$2,$3,$4,$5,$6,$7)',
            [row.id, row.action, row.user_id, row.company_id,
              typeof row.meta === 'string' ? row.meta : JSON.stringify(row.meta ?? null), row.ip, row.at],
          );
        } catch { /* a duplicate id means the restored copy already has it */ }
      }
    }
    await audit('backup.restore.done', {
      userId: req.auth.user.id, companyId,
      meta: { name: path.basename(file), counts: result.counts, sha256: result.sha256 },
      ip: clientIp(req),
    });
    res.json({
      ok: true,
      restoredFrom: path.basename(file),
      safetySnapshot: path.basename(safety.file),
      counts: result.counts,
      schemaVersion: result.schemaVersion,
      sha256: result.sha256,
      note: 'All sessions were issued by the replaced database; sign in again if you are returned to the login screen.',
    });
  } catch (err) { next(err); }
});

backupRouter.get('/companies/:companyId/backups/schedule/state', requireAuth(), async (req, res, next) => {
  try {
    const companyId = req.params.companyId;
    await requireMember(req, companyId, 'backup.read');
    res.json({ schedule: await getSchedule(companyId) });
  } catch (err) { next(err); }
});

backupRouter.put('/companies/:companyId/backups/schedule', requireAuth(), async (req, res, next) => {
  try {
    const companyId = req.params.companyId;
    const role = await requireMember(req, companyId, 'backup.restore'); // owner only
    let schedule;
    try {
      schedule = await saveSchedule(companyId, req.body || {}, req.auth.user.id);
    } catch (err) {
      if (err.code === 'INVALID_SCHEDULE') throw bad('invalid_schedule', err.message, 'إعدادات الجدولة غير صالحة');
      throw err;
    }
    await audit('backup.schedule', {
      userId: req.auth.user.id, companyId, meta: { role, schedule }, ip: clientIp(req),
    });
    res.json({ schedule });
  } catch (err) { next(err); }
});

backupRouter.post('/companies/:companyId/backups/schedule/run', requireAuth(), async (req, res, next) => {
  try {
    const companyId = req.params.companyId;
    await requireMember(req, companyId, 'backup.create');
    const manifest = await backupNow('manual-scheduled');
    await audit('backup.run', {
      userId: req.auth.user.id, companyId, meta: { name: path.basename(manifest.file) }, ip: clientIp(req),
    });
    res.status(201).json(publicManifest(manifest));
  } catch (err) { next(err); }
});

/**
 * Scheduler entry point used by server.js. Kept exported here so the unit test
 * can drive `runDueSchedules` directly instead of waiting on a timer.
 */
export async function tickSchedules(log = () => {}) {
  const ran = await runDueSchedules();
  if (ran) log(`[backup] automatic snapshot ${path.basename(ran.manifest.file)} for ${ran.stamped.length} schedule(s)`);
  return ran;
}

export function startBackupScheduler({ everyMinutes = 30, log = console.log } = {}) {
  const tick = async () => {
    try { await tickSchedules(log); }
    catch (err) { log(`[backup] scheduled snapshot failed: ${err.message}`); }
  };
  const timer = setInterval(tick, Math.max(1, everyMinutes) * 60_000);
  timer.unref?.();
  tick();
  return timer;
}
