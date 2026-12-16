/**
 * M01-03 acceptance suite: snapshot creation, verification, download, restore,
 * retention/scheduling and tenant-scoped permissions.
 *
 *   node test/m01_03.mjs
 *
 * Boots a real server on a throwaway SQLite database and drives the HTTP API the
 * way the Data tab does. The scheduler is exercised in-process against the same
 * data directory, so "is it due?" is tested without waiting on a timer.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const { freePort, acquireLock } = await import('./_ports.mjs');
const PORT = await freePort(Number(process.env.TEST_PORT || 8797));
acquireLock('m01-03');
const BASE = `http://127.0.0.1:${PORT}`;
const OUTBOX = path.join(root, 'data', 'outbox-m01-03');
const SQLITE = path.join(root, 'data', 'm01-03.sqlite');
const DATA_DIR = path.dirname(SQLITE);
let BACKUP_DIR = null; // read from GET /backups: DAFTAR_BACKUP_DIR can move it

let pass = 0;
let fail = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log(`PASS  ${name}`); } else {
    fail += 1; failures.push(name); console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

try {
  const envFile = path.join(root, '.env');
  if (fs.existsSync(envFile)) {
    for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (!m || process.env[m[1]] !== undefined) continue;
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
} catch { /* defaults still apply */ }

async function api(method, url, { token, body, raw = false } = {}) {
  const headers = { ...(body ? { 'content-type': 'application/json' } : {}) };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(BASE + url, {
    method, headers, body: body ? JSON.stringify(body) : undefined, redirect: 'manual',
  });
  if (raw) return res;
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* html / binary */ }
  return { status: res.status, json, text };
}

function latestMail(toFragment) {
  if (!fs.existsSync(OUTBOX)) return null;
  const files = fs.readdirSync(OUTBOX)
    .filter((f) => f.endsWith('.json'))
    .map((f) => ({ f, m: JSON.parse(fs.readFileSync(path.join(OUTBOX, f), 'utf8')) }))
    .filter(({ m }) => String(m.to || '').includes(toFragment))
    .map(({ f }) => f)
    .sort();
  if (!files.length) return null;
  const last = files[files.length - 1];
  const meta = JSON.parse(fs.readFileSync(path.join(OUTBOX, last), 'utf8'));
  const htmlPath = path.join(OUTBOX, last.replace(/\.json$/, '.html'));
  const html = fs.existsSync(htmlPath) ? fs.readFileSync(htmlPath, 'utf8') : '';
  return { ...meta, html, file: last };
}

async function waitForListen(ms = 40000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (serverLog.some((line) => line.includes(`listening on http://127.0.0.1:${PORT}`))) return true;
    if (serverLog.some((line) => /EADDRINUSE/.test(line))) throw new Error(`port ${PORT} already in use — stale server not stopped`);
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode} before listening`);
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server never logged its listen line');
}

async function waitForHealth(ms = 40000) {
  await waitForListen(ms);
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return await r.json();
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('server did not become healthy');
}

async function registerVerifyLogin(email, fullName, password) {
  const reg = await api('POST', '/api/auth/register', { body: { fullName, email, password, locale: 'ar' } });
  check(`register ${email}`, reg.status === 200 || reg.status === 201, `${reg.status} ${reg.text.slice(0, 200)}`);
  let token = null;
  for (let i = 0; i < 60 && !token; i += 1) {
    const mail = latestMail(email);
    const m = mail && /(?:\?|&)token=([A-Za-z0-9_-]{10,})/.exec(mail.html);
    if (m) token = m[1];
    else await new Promise((r) => setTimeout(r, 100));
  }
  check(`verification mail for ${email}`, Boolean(token));
  if (!token) return null;
  const ver = await api('POST', '/api/auth/verify', { body: { token } });
  check(`verify ${email}`, ver.status === 200, `${ver.status} ${ver.text.slice(0, 120)}`);
  const login = await api('POST', '/api/auth/login', { body: { email, password } });
  check(`login ${email}`, login.status === 200 && Boolean(login.json?.token), `${login.status}`);
  return login.json?.token || null;
}

const password = 'Daftar!2026';
const stamp = Date.now();
const emailOwner = `m0103.owner.${stamp}@daftar-test.local`;
const emailAdmin = `m0103.admin.${stamp}@daftar-test.local`;
const emailViewer = `m0103.viewer.${stamp}@daftar-test.local`;
const emailStranger = `m0103.stranger.${stamp}@daftar-test.local`;

let child = spawn(process.execPath, [path.join(root, 'src', 'server.js')], {
  cwd: root,
  env: {
    ...process.env, PORT: String(PORT), DAFTAR_DB: 'sqlite', DAFTAR_SQLITE_PATH: SQLITE,
    OUTBOX_DIR: OUTBOX, APP_URL: BASE, API_URL: BASE, NODE_ENV: 'test', RATE_LIMIT_SCALE: '10',
    DAFTAR_BACKUP_SCHEDULER: '0',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
const serverLog = [];
const attachLog = (c) => { c.stdout.on('data', (d) => serverLog.push(`out ${d}`)); c.stderr.on('data', (d) => serverLog.push(`err ${d}`)); };
attachLog(child);

/** Stop the owning server and wait until it has really exited (released DB ownership). */
async function stopServer() {
  child.kill('SIGTERM');
  await new Promise((r) => { if (child.exitCode !== null) r(); else child.once('exit', r); });
}

/** Boot the server again on the same database and wait for health. */
async function startServer() {
  child = spawn(process.execPath, [path.join(root, 'src', 'server.js')], {
    cwd: root,
    env: {
      ...process.env, PORT: String(PORT), DAFTAR_DB: 'sqlite', DAFTAR_SQLITE_PATH: SQLITE,
      OUTBOX_DIR: OUTBOX, APP_URL: BASE, API_URL: BASE, NODE_ENV: 'test', RATE_LIMIT_SCALE: '10',
      DAFTAR_BACKUP_SCHEDULER: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  attachLog(child);
  return waitForHealth();
}

const stateCount = async (token) => {
  const r = await api('GET', '/api/state', { token });
  return { status: r.status, counts: r.json?.counts || {} };
};

let exitCode = 0;
try {
  fs.rmSync(OUTBOX, { recursive: true, force: true });
  fs.rmSync(path.join(DATA_DIR, 'backups'), { recursive: true, force: true });
  fs.rmSync(path.join(root, 'backups'), { recursive: true, force: true });
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(SQLITE + suffix, { force: true });
  const health = await waitForHealth();
  check('server boots and reports healthy', health.ok === true && health.db === 'ok', JSON.stringify(health));

  /* ---- accounts ------------------------------------------------------- */
  const tokenOwner = await registerVerifyLogin(emailOwner, 'Owner M0103', password);
  const created = await api('POST', '/api/companies', { token: tokenOwner, body: { name: 'شركة M0103', locale: 'ar', currency: 'SAR' } });
  const companyA = created.json?.company?.id || created.json?.id || created.json?.companyId;
  check('owner creates a company', (created.status === 200 || created.status === 201) && Boolean(companyA), `${created.status} ${created.text.slice(0, 200)}`);

  /* ---- a record that predates the snapshot ---------------------------- */
  const seed = await api('POST', '/api/state/records', {
    token: tokenOwner,
    body: { entity: 'product-category', records: [{ id: 'cat-before-snapshot', data: { id: 'cat-before-snapshot', name: 'قبل النسخة' } }] },
  });
  check('seed record before the snapshot', seed.status === 200 || seed.status === 201, `${seed.status} ${seed.text.slice(0, 200)}`);
  const before = await stateCount(tokenOwner);
  check('state readable before snapshot', before.status === 200 && before.counts['product-category'] === 1, JSON.stringify(before.counts).slice(0, 200));

  /* ---- overview ------------------------------------------------------- */
  const overview = await api('GET', `/api/companies/${companyA}/backups`, { token: tokenOwner });
  check('owner reads the snapshot list', overview.status === 200 && Array.isArray(overview.json?.backups), `${overview.status} ${overview.text.slice(0, 200)}`);
  check('snapshots are declared installation-wide', overview.json?.scope === 'installation', JSON.stringify(overview.json?.scope));
  check('owner permissions are complete', overview.json?.permissions?.create === true
    && overview.json?.permissions?.restore === true && overview.json?.permissions?.delete === true, JSON.stringify(overview.json?.permissions));
  BACKUP_DIR = overview.json?.directory || path.join(root, 'backups');
  check('backup directory is reported as an absolute path', typeof overview.json?.directory === 'string' && path.isAbsolute(BACKUP_DIR), String(overview.json?.directory));

  /* ---- create --------------------------------------------------------- */
  const make = await api('POST', `/api/companies/${companyA}/backups`, { token: tokenOwner, body: {} });
  const snapName = make.json?.name;
  check('owner creates a snapshot', make.status === 201 && Boolean(snapName), `${make.status} ${make.text.slice(0, 300)}`);
  check('snapshot carries a sha256 and a size', typeof make.json?.sha256 === 'string' && make.json.sha256.length === 64 && make.json?.bytes > 0,
    JSON.stringify({ sha: make.json?.sha256, bytes: make.json?.bytes }));
  const snapPath = path.join(BACKUP_DIR || path.join(root, 'backups'), snapName || 'missing.db');
  check('snapshot file and manifest are on disk', Boolean(snapName) && fs.existsSync(snapPath) && fs.existsSync(`${snapPath}.json`), snapPath);

  const list2 = await api('GET', `/api/companies/${companyA}/backups`, { token: tokenOwner });
  const mine = (list2.json?.backups || []).find((b) => b.name === snapName);
  check('new snapshot is listed as healthy', Boolean(mine) && mine.healthy === true && mine.error == null, JSON.stringify(mine));

  /* ---- verify / download --------------------------------------------- */
  const ver = await api('POST', `/api/companies/${companyA}/backups/verify`, { token: tokenOwner, body: { name: snapName } });
  check('verify reports the snapshot intact', ver.status === 200 && ver.json?.ok === true, `${ver.status} ${ver.text.slice(0, 300)}`);
  const dl = await api('GET', `/api/companies/${companyA}/backups/${encodeURIComponent(snapName)}/download`, { token: tokenOwner, raw: true });
  const bytes = dl.ok ? Buffer.from(await dl.arrayBuffer()) : Buffer.alloc(0);
  check('download returns a real SQLite file', dl.status === 200 && bytes.subarray(0, 16).toString('latin1').startsWith('SQLite format 3'), `${dl.status} ${bytes.length} bytes`);
  const evil = await api('POST', `/api/companies/${companyA}/backups/verify`, { token: tokenOwner, body: { name: '../../etc/passwd' } });
  check('path traversal in a snapshot name is refused', evil.status === 400 || evil.status === 404, `${evil.status} ${evil.text.slice(0, 120)}`);

  /* ---- a record that postdates the snapshot --------------------------- */
  const after = await api('POST', '/api/state/records', {
    token: tokenOwner,
    body: { entity: 'product-category', records: [{ id: 'cat-after-snapshot', data: { id: 'cat-after-snapshot', name: 'بعد النسخة' } }] },
  });
  check('seed record after the snapshot', after.status === 200 || after.status === 201, `${after.status} ${after.text.slice(0, 200)}`);
  const midState = await stateCount(tokenOwner);
  check('both records exist before the restore', midState.counts['product-category'] === 2, JSON.stringify(midState.counts).slice(0, 200));

  /* ---- members: admin, viewer, stranger ------------------------------ */
  const invAdmin = await api('POST', `/api/companies/${companyA}/members`, { token: tokenOwner, body: { email: emailAdmin, role: 'admin', fullName: 'Admin M0103' } });
  check('owner invites an admin', invAdmin.status === 200 || invAdmin.status === 201, `${invAdmin.status} ${invAdmin.text.slice(0, 200)}`);
  const tokenAdmin = await registerVerifyLogin(emailAdmin, 'Admin M0103', password);

  const invViewer = await api('POST', `/api/companies/${companyA}/members`, { token: tokenOwner, body: { email: emailViewer, role: 'viewer', fullName: 'Viewer M0103' } });
  check('owner invites a viewer', invViewer.status === 200 || invViewer.status === 201, `${invViewer.status} ${invViewer.text.slice(0, 200)}`);
  const tokenViewer = await registerVerifyLogin(emailViewer, 'Viewer M0103', password);

  const adminView = await api('GET', `/api/companies/${companyA}/backups`, { token: tokenAdmin });
  check('admin may read snapshots', adminView.status === 200, `${adminView.status}`);
  check('admin may create but not restore or delete', adminView.json?.permissions?.create === true
    && adminView.json?.permissions?.restore === false && adminView.json?.permissions?.delete === false, JSON.stringify(adminView.json?.permissions));
  const adminMake = await api('POST', `/api/companies/${companyA}/backups`, { token: tokenAdmin, body: {} });
  check('admin snapshot request succeeds', adminMake.status === 201, `${adminMake.status} ${adminMake.text.slice(0, 200)}`);
  const adminRestore = await api('POST', `/api/companies/${companyA}/backups/restore`, { token: tokenAdmin, body: { name: snapName, password, confirm: 'RESTORE' } });
  check('admin cannot restore', adminRestore.status === 403, `${adminRestore.status}`);
  const adminDelete = await api('DELETE', `/api/companies/${companyA}/backups/${encodeURIComponent(snapName)}`, { token: tokenAdmin });
  check('admin cannot delete', adminDelete.status === 403, `${adminDelete.status}`);
  const adminSchedule = await api('PUT', `/api/companies/${companyA}/backups/schedule`, { token: tokenAdmin, body: { enabled: true, interval_hours: 1, keep: 3 } });
  check('admin cannot change the schedule', adminSchedule.status === 403, `${adminSchedule.status}`);

  const viewerView = await api('GET', `/api/companies/${companyA}/backups`, { token: tokenViewer });
  check('viewer cannot read snapshots', viewerView.status === 403, `${viewerView.status}`);
  const viewerMake = await api('POST', `/api/companies/${companyA}/backups`, { token: tokenViewer, body: {} });
  check('viewer cannot create snapshots', viewerMake.status === 403, `${viewerMake.status}`);

  const tokenStranger = await registerVerifyLogin(emailStranger, 'Stranger M0103', password);
  const strangerList = await api('GET', `/api/companies/${companyA}/backups`, { token: tokenStranger });
  check('stranger sees not_a_member, not the file list', strangerList.status === 403 && strangerList.json?.error?.code === 'not_a_member',
    `${strangerList.status} ${strangerList.text.slice(0, 160)}`);
  const strangerDownload = await api('GET', `/api/companies/${companyA}/backups/${encodeURIComponent(snapName)}/download`, { token: tokenStranger, raw: true });
  check('stranger cannot download a snapshot', strangerDownload.status === 403, `${strangerDownload.status}`);

  /* ---- restore guards ------------------------------------------------ */
  const noConfirm = await api('POST', `/api/companies/${companyA}/backups/restore`, { token: tokenOwner, body: { name: snapName, password } });
  check('restore without RESTORE confirmation is refused', noConfirm.status === 400 && noConfirm.json?.error?.code === 'confirm_required', `${noConfirm.status} ${noConfirm.text.slice(0, 160)}`);
  const wrongPw = await api('POST', `/api/companies/${companyA}/backups/restore`, { token: tokenOwner, body: { name: snapName, password: 'not-my-password', confirm: 'RESTORE' } });
  check('restore with the wrong password is refused', wrongPw.status === 403 && wrongPw.json?.error?.code === 'reauth_required', `${wrongPw.status} ${wrongPw.text.slice(0, 160)}`);
  const crossTenant = await api('POST', `/api/companies/${companyA}/backups/restore`, { token: tokenStranger, body: { name: snapName, password, confirm: 'RESTORE' } });
  check('stranger cannot restore', crossTenant.status === 403, `${crossTenant.status}`);

  /* ---- restore ------------------------------------------------------- */
  const restored = await api('POST', `/api/companies/${companyA}/backups/restore`, { token: tokenOwner, body: { name: snapName, password, confirm: 'RESTORE' } });
  check('owner restores the snapshot', restored.status === 200 && restored.json?.ok === true, `${restored.status} ${restored.text.slice(0, 300)}`);
  check('restore reports its source and its safety snapshot', restored.json?.restoredFrom === snapName && Boolean(restored.json?.safetySnapshot),
    JSON.stringify({ from: restored.json?.restoredFrom, safety: restored.json?.safetySnapshot }));

  // The restore replaced the database, so the pre-restore session may be gone.
  let tokenAfter = tokenOwner;
  let afterState = await stateCount(tokenAfter);
  if (afterState.status === 401) {
    const relog = await api('POST', '/api/auth/login', { body: { email: emailOwner, password } });
    tokenAfter = relog.json?.token || null;
    check('owner can sign in against the restored database', relog.status === 200 && Boolean(tokenAfter), `${relog.status}`);
    afterState = await stateCount(tokenAfter);
  }
  check('restored data matches the snapshot', afterState.counts['product-category'] === 1, JSON.stringify(afterState.counts).slice(0, 200));
  const afterList = await api('GET', `/api/companies/${companyA}/backups`, { token: tokenAfter });
  check('the safety snapshot taken by the restore is listed',
    (afterList.json?.backups || []).some((b) => b.name === restored.json?.safetySnapshot), afterList.text.slice(0, 300));

  /* ---- delete -------------------------------------------------------- */
  const live = await api('DELETE', `/api/companies/${companyA}/backups/${encodeURIComponent(path.basename(SQLITE))}`, { token: tokenAfter });
  // The name guard rejects anything outside the daftar-*.sqlite pattern before the
  // live-file guard can fire; either refusal keeps the running database intact.
  check('deleting the live database is refused',
    live.status === 400 && ['live_database', 'invalid_name'].includes(live.json?.error?.code),
    `${live.status} name=${path.basename(SQLITE)} ${live.text.slice(0, 140)}`);
  check('the live database survived that attempt', fs.existsSync(SQLITE), SQLITE);

  const trav = await api('GET',
    `/api/companies/${companyA}/backups/${encodeURIComponent('../data/' + path.basename(SQLITE))}/download`,
    { token: tokenOwner });
  check('a path-traversal snapshot name is refused',
    trav.status === 400 && ['invalid_name', 'backup_not_found'].includes(trav.json?.error?.code)
      && !/SQLite format 3/.test(trav.text || ''),
    `${trav.status} ${(trav.text || '').slice(0, 120)}`);
  const del = await api('DELETE', `/api/companies/${companyA}/backups/${encodeURIComponent(snapName)}`, { token: tokenAfter });
  check('owner deletes a snapshot', del.status === 200 && del.json?.ok === true, `${del.status} ${del.text.slice(0, 160)}`);
  check('deleted snapshot files are gone', !fs.existsSync(snapPath) && !fs.existsSync(`${snapPath}.json`), snapPath);
  const gone = await api('POST', `/api/companies/${companyA}/backups/verify`, { token: tokenAfter, body: { name: snapName } });
  check('a deleted snapshot can no longer be verified', gone.status === 404 || gone.status === 400, `${gone.status}`);

  /* ---- schedule validation ------------------------------------------ */
  const badSched = await api('PUT', `/api/companies/${companyA}/backups/schedule`, { token: tokenOwner, body: { enabled: true, interval_hours: 0, keep: 3 } });
  check('invalid interval is rejected', badSched.status === 400 && badSched.json?.error?.code === 'invalid_schedule', `${badSched.status} ${badSched.text.slice(0, 160)}`);
  const badKeep = await api('PUT', `/api/companies/${companyA}/backups/schedule`, { token: tokenOwner, body: { enabled: true, interval_hours: 6, keep: 0 } });
  check('invalid retention is rejected', badKeep.status === 400, `${badKeep.status}`);
  const goodSched = await api('PUT', `/api/companies/${companyA}/backups/schedule`, { token: tokenOwner, body: { enabled: true, interval_hours: 1, keep: 5 } });
  check('owner saves a schedule', goodSched.status === 200 && goodSched.json?.schedule?.enabled === 1
    && goodSched.json?.schedule?.interval_hours === 1 && goodSched.json?.schedule?.keep === 5, `${goodSched.status} ${goodSched.text.slice(0, 240)}`);
  const schedState = await api('GET', `/api/companies/${companyA}/backups/schedule/state`, { token: tokenOwner });
  check('schedule is readable on its own endpoint', schedState.status === 200 && schedState.json?.schedule?.interval_hours === 1, `${schedState.status}`);

  /* ---- the scheduler really fires, in-process ------------------------ */
  // Single-writer ownership: the scheduler is a maintenance routine that opens
  // the database file itself, so it may only run while no other process owns the
  // database. In the desktop build it is armed inside the API server process;
  // here the owning server is stopped, the routine runs, then the server boots
  // again on the same file.
  process.env.DAFTAR_DB = 'sqlite';
  process.env.DAFTAR_SQLITE_PATH = SQLITE;
  await stopServer();
  const schedModule = await import(`${root}/src/backupSchedule.js`);
  const due1 = await schedModule.runDueSchedules();
  check('a due schedule produces exactly one snapshot', Boolean(due1?.manifest?.file) && due1.stamped.length === 1,
    JSON.stringify({ file: due1?.manifest?.file, stamped: due1?.stamped?.length }));
  const due2 = await schedModule.runDueSchedules();
  check('an already-run schedule is not run again', due2 === null, JSON.stringify(due2?.manifest?.file));
  // Release the test process's own handles before the server owns the file again.
  const dbModule = await import(`${root}/src/db.js`);
  await dbModule.pool.end();
  await startServer();
  const schedAfter = await api('GET', `/api/companies/${companyA}/backups/schedule/state`, { token: tokenOwner });
  check('last run is stamped and visible', Boolean(schedAfter.json?.schedule?.last_run), JSON.stringify(schedAfter.json?.schedule));

  /* ---- audit trail --------------------------------------------------- */
  const auditRows = await api('GET', `/api/companies/${companyA}/admin/audit?action=backup`, { token: tokenAfter });
  const actions = new Set((auditRows.json?.entries || auditRows.json?.rows || []).map((r) => r.action));
  check('backup actions reached the audit log', auditRows.status === 200
    && ['backup.create', 'backup.verify', 'backup.download', 'backup.restore.start', 'backup.restore.done', 'backup.delete', 'backup.schedule']
      .every((a) => actions.has(a)), [...actions].sort().join(','));

  void tokenViewer;
} catch (err) {
  exitCode = 1;
  console.log(`FAIL  suite crashed — ${err?.stack || err}`);
} finally {
  child.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 400));
  if (child.exitCode === null) child.kill('SIGKILL');
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) {
    console.log(`failed: ${failures.join(' | ')}`);
    console.log(serverLog.join('').slice(-3000));
  }
  if (fail || exitCode) process.exitCode = 1;
}
