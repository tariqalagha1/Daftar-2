/**
 * Scheduled automatic snapshots (M01-03).
 *
 * The backup engine (backup-sqlite.js) snapshots the whole SQLite file, so a
 * schedule is installation-wide in effect even though its switch is stored on
 * a company setting row. Two rules keep that honest:
 *
 *  - only an owner can turn it on or change it (route layer enforces), and
 *    the UI states plainly that a snapshot covers the entire installation;
 *  - `last_run` is stamped on every enabled company row, so a second company
 *    enabling the same schedule cannot cause a second snapshot in the same
 *    interval.
 *
 * State lives in app_setting (scope='backup') beside the mail settings, so no
 * new table and no new migration are introduced for it.
 */
import { query } from './db.js';
import { backupNow, backupDir, listBackups, liveFile } from './backup-sqlite.js';

export const BACKUP_SCOPE = 'backup';

export const SCHEDULE_DEFAULTS = {
  enabled: 0,
  interval_hours: 24,
  keep: 5,
  last_run: null,
  last_result: null,
};

const INT_RANGES = { interval_hours: [1, 720], keep: [1, 90] };

function coerce(row) {
  const out = { ...SCHEDULE_DEFAULTS };
  if (!row) return out;
  if (row.enabled !== undefined && row.enabled !== null) out.enabled = Number(row.enabled) ? 1 : 0;
  for (const key of ['interval_hours', 'keep']) {
    if (row[key] !== undefined && row[key] !== null) out[key] = Number(row[key]);
  }
  if (row.last_run) out.last_run = String(row.last_run);
  if (row.last_result) out.last_result = String(row.last_result);
  return out;
}

export async function getSchedule(companyId) {
  const { rows } = await query(
    "SELECT key, value FROM app_setting WHERE scope = $1 AND company_id = $2",
    [BACKUP_SCOPE, companyId],
  );
  const stored = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return coerce(stored);
}

export function validateSchedule(patch = {}) {
  const out = {};
  if (patch.enabled !== undefined) out.enabled = patch.enabled ? 1 : 0;
  for (const [key, [min, max]] of Object.entries(INT_RANGES)) {
    if (patch[key] === undefined) continue;
    const n = Number(patch[key]);
    if (!Number.isInteger(n) || n < min || n > max) {
      const err = new Error(`${key} must be an integer between ${min} and ${max}`);
      err.code = 'INVALID_SCHEDULE';
      throw err;
    }
    out[key] = n;
  }
  return out;
}

async function putSetting(companyId, key, value, actorId) {
  await query(
    `INSERT INTO app_setting (scope, company_id, key, value, is_secret, updated_by)
     VALUES ($1, $2, $3, $4, 0, $5)
     ON CONFLICT (scope, company_id, key) DO UPDATE
       SET value = excluded.value,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
           updated_by = excluded.updated_by`,
    [BACKUP_SCOPE, companyId, key, value === null ? null : String(value), actorId || null],
  );
}

export async function saveSchedule(companyId, patch, actorId = null) {
  const updates = validateSchedule(patch);
  for (const [key, value] of Object.entries(updates)) {
    await putSetting(companyId, key, value, actorId);
  }
  return getSchedule(companyId);
}

/** Every company that switched the schedule on. */
export async function enabledSchedules() {
  const { rows } = await query(
    `SELECT company_id, key, value FROM app_setting
      WHERE scope = $1 AND key IN ('enabled','interval_hours','keep','last_run','last_result')`,
    [BACKUP_SCOPE],
  );
  const byCompany = new Map();
  for (const r of rows) {
    if (!byCompany.has(r.company_id)) byCompany.set(r.company_id, { company_id: r.company_id });
    byCompany.get(r.company_id)[r.key] = r.value;
  }
  return [...byCompany.values()]
    .map((r) => ({ company_id: r.company_id, ...coerce(r) }))
    .filter((r) => r.enabled === 1);
}

const hoursSince = (iso) => {
  if (!iso) return Infinity;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return Infinity;
  return (Date.now() - t) / 36e5;
};

/**
 * Run one snapshot if any enabled schedule is due. Returns null when nothing
 * ran, otherwise the manifest plus which companies were stamped.
 */
export async function runDueSchedules({ now = new Date() } = {}) {
  const schedules = await enabledSchedules();
  if (!schedules.length) return null;
  const due = schedules.filter((s) => hoursSince(s.last_run) >= s.interval_hours);
  if (!due.length) return null;

  const keep = Math.max(...due.map((s) => s.keep || SCHEDULE_DEFAULTS.keep));
  let manifest;
  try {
    manifest = await backupNow('auto', { keep });
  } catch (err) {
    for (const s of due) {
      await putSetting(s.company_id, 'last_result', `failed: ${err.message}`.slice(0, 300), null);
    }
    throw err;
  }
  const stamp = now.toISOString();
  for (const s of due) {
    await putSetting(s.company_id, 'last_run', stamp, null);
    await putSetting(s.company_id, 'last_result', `ok: ${manifest.file}`, null);
  }
  return { manifest, stamped: due.map((s) => s.company_id), at: stamp };
}

/** Cheap, non-destructive summary used by the Settings screen. */
export async function backupOverview() {
  const backups = listBackups().map((m) => ({
    name: m.file ? String(m.file).split('/').pop() : null,
    createdAt: m.createdAt || null,
    reason: m.reason || null,
    bytes: m.bytes || null,
    sha256: m.sha256 || null,
    schemaVersion: m.schemaVersion ?? null,
    counts: m.counts || null,
    error: m.error || null,
  }));
  return { dir: backupDir(), live: liveFile(), backups };
}
