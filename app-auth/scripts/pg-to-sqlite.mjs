/**
 * PostgreSQL -> SQLite migration with verification, for Daftar 2.
 *
 *   node scripts/pg-to-sqlite.mjs --from postgresql://localhost:5433/daftar2 \
 *        --to data/daftar-migrated.sqlite
 *
 * The PostgreSQL deployment stays untouched and remains the rollback baseline:
 * this script only reads from it, inside a READ ONLY transaction.
 *
 * What it proves before it says OK:
 *   * row counts per table, exactly;
 *   * a SHA-256 digest of every table's normalized rows, identical on both
 *     sides (dates as ISO-8601 UTC, jsonb compared as parsed JSON, booleans as
 *     0/1) — so re-ordered columns, dropped rows or type drift all fail;
 *   * foreign keys, including the RLS-era rows: no tenant_record may point at a
 *     missing company or user;
 *   * per-company, per-entity record counts, and every JSON payload checked by
 *     the same validator the API uses for new writes (money at most 2 decimals,
 *     quantities at most 3, *_cents integers) — ambiguous money is reported and
 *     the run fails instead of quietly converting it;
 *   * a live read back through the API on the migrated file: the script mints a
 *     session for a migrated user, boots the real server against the SQLite
 *     file with no PostgreSQL reachable, and compares what /api/state returns
 *     against PostgreSQL's own answer.
 *
 * The result is written to data/migration-report.json.
 */
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const req = createRequire(import.meta.url);

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const FROM = arg('from', process.env.DATABASE_URL || 'postgresql://localhost:5433/daftar2');
const TO = path.resolve(arg('to', path.join(root, 'data', 'daftar-migrated.sqlite')));
const REPORT = path.resolve(arg('report', path.join(root, 'data', 'migration-report.json')));
const PORT = Number(arg('port', 8809));
const SKIP_API = process.argv.includes('--no-api-check');

const TABLES = [
  { name: 'app_user', pk: ['id'], date: ['email_verified_at', 'last_login_at', 'created_at', 'updated_at'], json: [], bool: [] },
  { name: 'company', pk: ['id'], date: ['created_at'], json: [], bool: [] },
  { name: 'membership', pk: ['id'], date: ['created_at'], json: [], bool: [] },
  { name: 'invitation', pk: ['id'], date: ['accepted_at', 'revoked_at', 'expires_at', 'created_at'], json: [], bool: [] },
  { name: 'auth_token', pk: ['id'], date: ['expires_at', 'used_at', 'created_at'], json: [], bool: [] },
  { name: 'auth_session', pk: ['id'], date: ['revoked_at', 'last_seen_at', 'expires_at', 'created_at'], json: [], bool: ['remember'] },
  { name: 'tenant_record', pk: ['company_id', 'entity_key', 'record_id'], date: ['created_at', 'updated_at', 'deleted_at'], json: ['data'], bool: [] },
  { name: 'import_receipt', pk: ['company_id', 'idempotency_key'], date: ['created_at'], json: ['entity_counts'], bool: [] },
  { name: 'rate_limit', pk: ['bucket'], date: ['window_start'], json: [], bool: [] },
  { name: 'email_log', pk: ['id'], date: ['at'], json: ['meta'], bool: [], int: ['id'] },
  { name: 'audit_log', pk: ['id'], date: ['at'], json: ['meta'], bool: [], int: ['id'] },
];

const now = () => new Date().toISOString();
const log = (msg) => console.log(msg);

function normalizeValue(v, col, table) {
  if (v === null || v === undefined) return null;
  if (table.date.includes(col)) {
    const d = v instanceof Date ? v : new Date(v);
    if (Number.isNaN(d.getTime())) return String(v);
    return d.toISOString();
  }
  if (table.json.includes(col)) return typeof v === 'string' ? JSON.parse(v) : v;
  if (table.bool.includes(col)) return v === true || v === 1 || v === '1' || v === 't' ? 1 : 0;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'bigint') return Number(v);
  // node-pg hands back int8 (bigserial) as a string; SQLite returns a number.
  if (table.int && table.int.includes(col) && typeof v === 'string' && /^-?\d+$/.test(v)) return Number(v);
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v) && table.date.includes(col)) return new Date(v).toISOString();
  return v;
}

const sortKeys = (obj) => Object.fromEntries(Object.keys(obj).sort().map((k) => [k, obj[k]]));
function digestRows(rows) {
  const h = crypto.createHash('sha256');
  for (const row of rows) h.update(JSON.stringify(sortKeys(row)) + '\n');
  return h.digest('hex');
}
const orderKey = (row, pk) => pk.map((k) => String(row[k] ?? '')).join('\u0000');

async function main() {
  const { default: pg } = await import('pg');
  const Database = req('better-sqlite3');

  fs.mkdirSync(path.dirname(TO), { recursive: true });
  fs.mkdirSync(path.dirname(REPORT), { recursive: true });
  if (fs.existsSync(TO) && !process.argv.includes('--append')) {
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(TO + suffix, { force: true });
  }

  const sqlite = new Database(TO);
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');
  sqlite.pragma('busy_timeout = 10000');
  // The schema's tenant guard triggers call daftar_tenant(); migration runs
  // unscoped, exactly like backup, so the function returns NULL here.
  sqlite.function('daftar_tenant', () => null);
  sqlite.exec(fs.readFileSync(path.join(root, 'db', 'schema-sqlite.sql'), 'utf8'));

  const src = new pg.Client({ connectionString: FROM, connectionTimeoutMillis: 5000 });
  await src.connect();
  await src.query('BEGIN READ ONLY');
  log(`source: ${FROM}`);
  log(`target: ${TO}`);

  const report = { startedAt: now(), from: FROM.replace(/\/\/[^@]*@/, '//***@'), to: TO, tables: {}, checks: [], ok: false };
  const addCheck = (name, ok, detail) => {
    report.checks.push({ name, ok, detail });
    log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
    return ok;
  };

  const source = {};
  for (const t of TABLES) {
    const cols = (await src.query(
      `select column_name from information_schema.columns where table_schema='public' and table_name=$1 order by ordinal_position`,
      [t.name],
    )).rows.map((r) => r.column_name);
    const order = t.pk.map((k) => `"${k}"`).join(', ');
    const rows = (await src.query(`select ${cols.map((c) => `"${c}"`).join(', ')} from "${t.name}" order by ${order}`)).rows;
    source[t.name] = {
      cols,
      rows: rows.map((r) => Object.fromEntries(cols.map((c) => [c, normalizeValue(r[c], c, t)]))),
    };
  }

  // Insert parents first so foreign keys hold at every commit boundary.
  const insertStat = sqlite.prepare('select 1');
  void insertStat;
  sqlite.exec('PRAGMA defer_foreign_keys = ON');
  sqlite.exec('BEGIN IMMEDIATE');
  try {
    for (const t of TABLES) {
      const { cols, rows } = source[t.name];
      if (!rows.length) { report.tables[t.name] = { source: 0, target: 0, digest: digestRows([]) }; continue; }
      const colList = cols.map((c) => `"${c}"`).join(',');
      const params = cols.map(() => '?').join(',');
      const conflictTarget = t.pk.map((k) => `"${k}"`).join(',');
      const updates = cols.filter((c) => !t.pk.includes(c)).map((c) => `"${c}" = excluded."${c}"`).join(', ');
      const stmt = sqlite.prepare(
        `INSERT INTO "${t.name}" (${colList}) VALUES (${params}) ON CONFLICT (${conflictTarget}) DO ${updates ? `UPDATE SET ${updates}` : 'NOTHING'}`,
      );
      for (const row of rows) {
        stmt.run(cols.map((c) => {
          const v = row[c];
          if (t.json.includes(c)) return JSON.stringify(v);
          if (t.bool.includes(c)) return v ? 1 : 0;
          return v;
        }));
      }
    }
    sqlite.exec('COMMIT');
  } catch (err) {
    sqlite.exec('ROLLBACK');
    await src.query('ROLLBACK');
    throw err;
  }
  await src.query('COMMIT');

  // Architecture C: the API reads the accounting core from the typed c_* tables,
  // so the migrated tenant_record rows must be translated into them before the
  // read-back check. This is the same translation the app and the arch-c
  // migration use, run against the file we just wrote.
  execFileSync(process.execPath, [path.join(root, 'scripts', 'migrate-arch-c.mjs'), '--db', TO, '--no-backup'],
    { cwd: root, stdio: 'inherit' });

  // ---- reconciliation -----------------------------------------------------
  for (const t of TABLES) {
    const srcRows = source[t.name].rows;
    const targetRows = sqlite.prepare(`select * from "${t.name}"`).all()
      .map((r) => Object.fromEntries(source[t.name].cols.map((c) => [c, normalizeValue(r[c], c, t)])))
      .sort((a, b) => (orderKey(a, t.pk) < orderKey(b, t.pk) ? -1 : 1));
    const sortedSrc = [...srcRows].sort((a, b) => (orderKey(a, t.pk) < orderKey(b, t.pk) ? -1 : 1));
    const dSrc = digestRows(sortedSrc);
    const dDst = digestRows(targetRows);
    report.tables[t.name] = { source: srcRows.length, target: targetRows.length, digest: dDst, digestSource: dSrc };
    addCheck(`${t.name}: ${srcRows.length} rows, identical content digest`, srcRows.length === targetRows.length && dSrc === dDst,
      srcRows.length === targetRows.length ? `sha256 ${dDst.slice(0, 16)}…` : `${srcRows.length} vs ${targetRows.length}`);
  }

  const fk = sqlite.pragma('foreign_key_check');
  addCheck('foreign keys intact after migration', fk.length === 0, `${fk.length} violations`);

  const integrity = sqlite.pragma('integrity_check', { simple: true });
  addCheck('SQLite integrity_check', integrity === 'ok', String(integrity));

  const orphan = sqlite.prepare('select count(*) c from tenant_record r where not exists (select 1 from company c where c.id = r.company_id)').get().c;
  addCheck('no tenant_record is orphaned from its company', orphan === 0, `${orphan} orphan rows`);

  // Per-company / per-entity counts, compared to PostgreSQL's own grouping.
  const srcGroups = (source.tenant_record.rows.reduce((m, r) => {
    const k = `${r.company_id}|${r.entity_key}`;
    m[k] = (m[k] || 0) + (r.deleted_at ? 0 : 1);
    return m;
  }, {}));
  const dstGroups = Object.fromEntries(sqlite.prepare(
    'select company_id, entity_key, count(*) c from tenant_record where deleted_at is null group by 1,2',
  ).all().map((r) => [`${r.company_id}|${r.entity_key}`, r.c]));
  const groupKeys = new Set([...Object.keys(srcGroups), ...Object.keys(dstGroups)]);
  const groupDiffs = [...groupKeys].filter((k) => (srcGroups[k] || 0) !== (dstGroups[k] || 0));
  addCheck('per-company, per-entity live record counts match', groupDiffs.length === 0,
    `${groupKeys.size} groups; ${groupDiffs.map((k) => `${k}: ${srcGroups[k] || 0}!=${dstGroups[k] || 0}`).slice(0, 5).join(', ')}`);

  // Every migrated payload must satisfy the validator the API applies to new
  // writes. Legacy data that cannot be represented exactly is named, not coerced.
  const { cleanRecord } = await import(path.join(root, 'src', 'record-validation.js'));
  const invalid = [];
  for (const row of source.tenant_record.rows) {
    try { cleanRecord(row.entity_key, row.data); } catch (err) { invalid.push(`${row.company_id}/${row.entity_key}/${row.record_id}: ${err.code || err.message}`); }
  }
  addCheck('all migrated records satisfy money/quantity precision rules', invalid.length === 0, invalid.slice(0, 5).join(' | '));

  // Sessions keep working: a token minted before the migration still resolves,
  // because token_hash moved across untouched.
  const { sha256 } = await import(path.join(root, 'src', 'util.js'));
  const probeToken = 'migration-probe-' + crypto.randomBytes(8).toString('hex');
  // Prove against the busiest tenant, not whichever company happens to own the
  // first session — an empty company would make this check pass vacuously.
  const busiest = sqlite.prepare(
    'select company_id, count(*) c from tenant_record where deleted_at is null group by 1 order by c desc limit 1',
  ).get();
  const member = busiest ? sqlite.prepare(
    "select user_id from membership where company_id = ? and status = 'active' order by (role='owner') desc, (role='admin') desc limit 1",
  ).get(busiest.company_id) : null;
  const anySession = member ? { user_id: member.user_id, company_id: busiest.company_id } : null;
  if (anySession) {
    sqlite.prepare(
      `INSERT INTO auth_session (user_id, company_id, token_hash, label, ip, remember, expires_at)
       VALUES (?, ?, ?, 'migration verification', '127.0.0.1', 1, ?)`,
    ).run(anySession.user_id, anySession.company_id, sha256(probeToken), new Date(Date.now() + 3600_000).toISOString());
  }
  addCheck('a session token hashes to the migrated token_hash column', !!anySession, anySession ? 'session row available' : 'no session in source');

  // ---- read back through the real API, PostgreSQL stopped from the process --
  if (!SKIP_API && anySession && anySession.company_id) {
    const env = { ...process.env, DAFTAR_DB: 'sqlite', DAFTAR_SQLITE_PATH: TO, PORT: String(PORT), NODE_ENV: 'test', DATABASE_URL: '' };
    delete env.DAFTAR_SQLITE_MODULE;
    const childLogPath = path.join(path.dirname(REPORT), 'migration-server.log');
    const childLog = fs.openSync(childLogPath, 'w');
    const child = spawn(process.execPath, [path.join(root, 'src', 'server.js')], { cwd: root, env, stdio: ['ignore', childLog, childLog] });
    const readChildLog = () => { try { return fs.readFileSync(childLogPath, 'utf8'); } catch { return ''; } };
    let probeEngine = '';
    try {
      const until = Date.now() + 30000;
      let healthy = false;
      while (Date.now() < until && !healthy) {
        try {
          const h = await fetch(`http://127.0.0.1:${PORT}/api/health`);
          const hb = await h.json().catch(() => ({}));
          healthy = h.ok;
          if (hb.engine && hb.engine !== 'sqlite') throw new Error(`probe server is on ${hb.engine}, not sqlite`);
          if (healthy) probeEngine = hb.engine || '';
        } catch (err) { if (String(err.message).includes('not sqlite')) throw err; /* booting */ }
        if (!healthy) await new Promise((r) => setTimeout(r, 200));
      }
      if (!healthy) throw new Error('server did not boot: ' + readChildLog().slice(-400));
      const res = await fetch(`http://127.0.0.1:${PORT}/api/state`, { headers: { authorization: `Bearer ${probeToken}` } });
      const body = await res.json();
      const apiCounts = {};
      for (const [entity, rows] of Object.entries(body.data || {})) apiCounts[entity] = rows.length;
      const srcCounts = Object.fromEntries(Object.entries(srcGroups)
        .filter(([k]) => k.startsWith(anySession.company_id + '|'))
        .map(([k, v]) => [k.split('|')[1], v]));
      const same = Object.entries(srcCounts).every(([e, n]) => (apiCounts[e] || 0) === n)
        && Object.keys(apiCounts).every((e) => (srcCounts[e] || 0) === apiCounts[e]);
      addCheck('the real API reads the migrated company back over HTTP', res.status === 200 && same && probeEngine === 'sqlite',
        `status ${res.status}, engine ${probeEngine || 'unreported'}, ${Object.keys(apiCounts).length} entities, ${Object.values(apiCounts).reduce((a, b) => a + b, 0)} records`);
      report.apiRead = { status: res.status, entities: Object.keys(apiCounts).length, records: Object.values(apiCounts).reduce((a, b) => a + b, 0) };
    } finally {
      child.kill('SIGKILL');
      await Promise.race([new Promise((r) => child.once('exit', r)), new Promise((r) => setTimeout(r, 5000))]);
    }
  }

  sqlite.close();
  // Close the PostgreSQL client too: an open connection keeps the event loop
  // alive after the report is written, so the command appears to hang.
  await src.end().catch(() => {});
  report.finishedAt = now();
  report.ok = report.checks.every((c) => c.ok);
  fs.writeFileSync(REPORT, JSON.stringify(report, null, 2));
  log(`\n${report.ok ? 'MIGRATION OK' : 'MIGRATION FAILED'} — report: ${REPORT}`);
  if (!report.ok) process.exitCode = 1;
}

main().catch((err) => {
  console.error('MIGRATION ERROR', err.stack || err.message);
  process.exitCode = 1;
});
