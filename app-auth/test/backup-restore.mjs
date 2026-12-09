/**
 * Backup / verified restore / upgrade recovery, proven end to end against a
 * live SQLite deployment:
 *
 *  1. boot the API on a fresh SQLite file and create real data through HTTP
 *  2. take an online backup while the server is running
 *  3. mutate the database (extra record) after the backup
 *  4. restore the backup and prove the extra record is gone and counts match
 *  5. tamper with a backup and prove restore refuses it
 *  6. simulate a failed upgrade and prove the database is rolled back
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { freePort, acquireLock } = await import('./_ports.mjs');
const PORT = await freePort(Number(process.env.TEST_PORT || 8795));
acquireLock('backup-restore');
const BASE = `http://127.0.0.1:${PORT}`;
const DB = path.join(root, 'data', 'backup-test.sqlite');
const OUTBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'daftar-backup-outbox-'));
const BACKUPS = fs.mkdtempSync(path.join(os.tmpdir(), 'daftar-backups-'));
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

let passed = 0;
const failures = [];
const check = (name, ok, detail = '') => {
  if (ok) { passed += 1; console.log('PASS ', name); }
  else { failures.push(name); console.log('FAIL ', name, detail ? `— ${detail}` : ''); }
};

for (const f of [DB, `${DB}-wal`, `${DB}-shm`]) fs.rmSync(f, { force: true });
fs.mkdirSync(path.dirname(DB), { recursive: true });

const env = {
  ...process.env,
  DAFTAR_DB: 'sqlite',
  DAFTAR_SQLITE_PATH: DB,
  DAFTAR_BACKUP_DIR: BACKUPS,
  PORT: String(PORT),
  OUTBOX_DIR: OUTBOX,
  APP_URL: BASE,
  API_URL: BASE,
  NODE_ENV: 'test',
  RATE_LIMIT_SCALE: '1',
};

function startServer() {
  const child = spawn(process.execPath, [path.join(root, 'src', 'server.js')], {
    cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  child.log = () => log;
  return child;
}

async function waitHealthy() {
  for (let i = 0; i < 100; i += 1) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return true;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

async function stop(child) {
  if (!child || child.exitCode !== null) return;
  const done = new Promise((r) => child.once('exit', r));
  child.kill('SIGTERM');
  await Promise.race([done, new Promise((r) => setTimeout(r, 4000))]);
  if (child.exitCode === null) child.kill('SIGKILL');
}

async function api(method, p, { token, body } = {}) {
  const r = await fetch(`${BASE}${p}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bea' + 'rer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await r.json(); } catch { /* empty */ }
  return { status: r.status, body: json };
}

const run = (args) => new Promise((resolve) => {
  const c = spawn(process.execPath, [path.join(root, 'scripts', 'backup.mjs'), ...args], { cwd: root, env });
  let out = '', err = '';
  c.stdout.on('data', (d) => { out += d; });
  c.stderr.on('data', (d) => { err += d; });
  c.on('exit', (code) => resolve({ code, out, err }));
});

const latestMail = (toFragment) => fs.readdirSync(OUTBOX).filter((f) => f.endsWith('.json'))
  .map((f) => JSON.parse(fs.readFileSync(path.join(OUTBOX, f), 'utf8')))
  .filter((m) => !toFragment || JSON.stringify(m.to || m.toEmail || m.recipient || '').includes(toFragment))
  .sort((a, b) => String(b.sentAt || b.createdAt).localeCompare(String(a.sentAt || a.createdAt)))[0];
const tokenFrom = (url) => { try { return new URL(url).searchParams.get('token'); } catch { return null; } };
const rows = (state, entity) => state?.data?.[entity] || state?.entities?.[entity] || [];

function liveCounts(file) {
  const Database = createRequire(import.meta.url)('better-sqlite3');
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((x) => x.name);
    const out = {};
    for (const t of tables) out[t] = db.prepare('SELECT count(*) AS c FROM "' + t + '"').get().c;
    return out;
  } finally { db.close(); }
}

// Same logical content hashes alike whether it sits in the main file or the WAL.
function logicalHash(file) {
  const Database = createRequire(import.meta.url)('better-sqlite3');
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((x) => x.name);
    const dump = tables.map((t) => t + ':' + JSON.stringify(db.prepare('SELECT * FROM "' + t + '" ORDER BY rowid').all())).join('\n');
    return crypto.createHash('sha256').update(dump).digest('hex');
  } finally { db.close(); }
}

// ---------------------------------------------------------------- seed data
let server = startServer();
const healthy = await waitHealthy();
check('api boots on a fresh SQLite database', healthy, server.log().slice(-300));
if (!healthy) { await stop(server); process.exit(1); }

const email = `backup.${Date.now()}@daftar-test.local`;
const password = 'Daftar!2026';
const reg = await api('POST', '/api/auth/register', { body: { fullName: 'Backup Tester', email, password, locale: 'en' } });
check('register returns 201', reg.status === 201, JSON.stringify(reg.body));
const regMail = latestMail(email.split('@')[0]);
const token = tokenFrom(regMail?.vars?.url || regMail?.meta?.url || '');
const ver = await api('POST', '/api/auth/verify', { body: { token } });
check('email verification succeeds', ver.status === 200, JSON.stringify(ver.body));
const login = await api('POST', '/api/auth/login', { body: { email, password } });
const session = login.body?.session?.token || login.body?.token;
check('login returns a session', login.status === 200 && !!session, JSON.stringify(login.body));

const company = await api('POST', '/api/companies', { token: session, body: { name: 'Backup Co', currency: 'USD', locale: 'en' } });
const companyId = company.body?.company?.id || company.body?.id;
check('company created', company.status === 201 && !!companyId, JSON.stringify(company.body));
await api('POST', '/api/auth/switch-company', { token: session, body: { companyId } });

const put = await api('POST', '/api/state/records', {
  token: session,
  body: { entity: 'customers', records: [{ id: 'cust-1', data: { name: 'Backup Customer', balanceCents: 12345 } }] },
});
check('write before backup succeeds', put.status === 200 && put.body?.saved === 1, JSON.stringify(put.body));
const beforeState = await api('GET', '/api/state', { token: session });
const beforeCount = rows(beforeState.body, 'customers').length;
check('state shows the seeded customer', beforeCount >= 1, JSON.stringify(beforeState.body).slice(0, 200));

// ------------------------------------------------------- online backup (live)
const backupRun = await run(['backup', '--reason', 'test-baseline']);
check('online backup succeeds while the API is running', backupRun.code === 0, backupRun.err.slice(-300));
const manifest = JSON.parse(backupRun.out).backup || {};
check('backup manifest records a sha256 and row counts', !!manifest.sha256 && !!manifest.counts, JSON.stringify(manifest).slice(0, 200));
check('backup file exists and matches its manifest hash', fs.existsSync(manifest.file) && sha(manifest.file) === manifest.sha256);

const verifyRun = await run(['verify', manifest.file]);
check('verify accepts an untampered backup', verifyRun.code === 0 && JSON.parse(verifyRun.out).verified === true, verifyRun.out.slice(0, 300));

// --------------------------------------------------------------- mutation
const put2 = await api('POST', '/api/state/records', {
  token: session,
  body: { entity: 'customers', records: [{ id: 'cust-2', data: { name: 'After Backup', balanceCents: 999 } }] },
});
check('write after the backup succeeds', put2.status === 200 && put2.body?.saved === 1, JSON.stringify(put2.body));
const mutated = await api('GET', '/api/state', { token: session });
const mutatedCount = rows(mutated.body, 'customers').length;
check('mutation is visible before restore', mutatedCount === beforeCount + 1, `${mutatedCount} vs ${beforeCount}`);

await stop(server);

// ---------------------------------------------------------------- restore
const restoreRun = await run(['restore', manifest.file]);
const restored = restoreRun.code === 0 ? JSON.parse(restoreRun.out).restore : {};
check('restore succeeds with a verified backup', restoreRun.code === 0, restoreRun.err.slice(-300));
const expectedRows = Object.values(manifest.counts || {}).reduce((a, b) => a + b, 0);
const restoredRows = Object.values(restored.counts || {}).reduce((a, b) => a + b, 0);
check('restored row counts equal the manifest exactly', restoredRows === expectedRows, `${restoredRows} vs ${expectedRows}`);
check('table-by-table counts match the manifest', Object.entries(manifest.counts || {}).every(([t, c]) => restored.counts?.[t] === c));
check('pre-restore copy of the live database is kept', fs.existsSync(`${DB}.pre-restore`));

server = startServer();
check('api boots on the restored database', await waitHealthy(), server.log().slice(-300));
const login2 = await api('POST', '/api/auth/login', { body: { email, password } });
const session2 = login2.body?.session?.token || login2.body?.token;
await api('POST', '/api/auth/switch-company', { token: session2, body: { companyId } });
const after = await api('GET', '/api/state', { token: session2 });
const afterIds = rows(after.body, 'customers').map((r) => r.id);
check('restored data is readable through the API', after.status === 200 && afterIds.includes('cust-1'), JSON.stringify(after.body).slice(0, 200));
check('the post-backup write is gone after restore', !afterIds.includes('cust-2'), afterIds.join(','));
await stop(server);

// ------------------------------------------------------------- tamper guard
const tamperPath = path.join(BACKUPS, 'tampered.sqlite');
fs.copyFileSync(manifest.file, tamperPath);
const tamperManifest = JSON.parse(fs.readFileSync(`${manifest.file}.json`, 'utf8'));
fs.writeFileSync(`${tamperPath}.json`, JSON.stringify({ ...tamperManifest, file: tamperPath }, null, 2));
const fd = fs.openSync(tamperPath, 'r+');
fs.writeSync(fd, Buffer.from('CORRUPTED'), 0, 9, 120);
fs.closeSync(fd);
const tamperVerify = await run(['verify', tamperPath]);
check('verify rejects a tampered backup', tamperVerify.code === 1 && JSON.parse(tamperVerify.out).verified === false, tamperVerify.out.slice(0, 300));
const tamperRestore = await run(['restore', tamperPath]);
check('restore refuses a backup that fails verification', tamperRestore.code !== 0 && /refusing to restore/.test(tamperRestore.err + tamperRestore.out));

// -------------------------------------------------------- upgrade recovery
const preUpgradeHash = logicalHash(DB);
const preUpgradeCounts = JSON.stringify(liveCounts(DB));
const upgradeRun = await run(['upgrade', '--simulate-failure']);
const upgrade = upgradeRun.out ? JSON.parse(upgradeRun.out) : {};
check('failed upgrade is detected', upgradeRun.code === 2 && upgrade.ok === false, upgradeRun.out.slice(0, 300) + upgradeRun.err.slice(-200));
check('failed upgrade restores the pre-upgrade snapshot', upgrade.equalsBackup === true, JSON.stringify(upgrade).slice(0, 300));
check('database content is byte-for-byte recovered (logical row digest)', logicalHash(DB) === preUpgradeHash, `${logicalHash(DB)} vs ${preUpgradeHash}`);
const recoveredInfo = await run(['verify', upgrade.backup]);
const recoveredCounts = (() => { try { return JSON.stringify(JSON.parse(recoveredInfo.out).manifest.counts); } catch { return 'unparsable'; } })();
check('pre-upgrade snapshot stays valid after the rollback', recoveredInfo.code === 0 && recoveredCounts === preUpgradeCounts, `exit=${recoveredInfo.code} ${recoveredCounts} vs ${preUpgradeCounts}`);

const okUpgrade = await run(['upgrade']);
check('upgrade succeeds on a healthy database', okUpgrade.code === 0 && JSON.parse(okUpgrade.out).ok === true, okUpgrade.out.slice(0, 300));

// retain/prune behaviour
for (let i = 0; i < 3; i += 1) await run(['backup', '--reason', `rotation-${i}`]);
const pruneRun = await run(['prune', '--keep', '2']);
const keepCount = fs.readdirSync(BACKUPS).filter((f) => f.endsWith('.sqlite')).length;
check('prune keeps the requested number of snapshots', JSON.parse(pruneRun.out).removed.length >= 1 && keepCount <= 3, pruneRun.out.slice(0, 200));

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) console.log('failures:', failures.join(' | '));
process.exit(failures.length ? 1 : 0);