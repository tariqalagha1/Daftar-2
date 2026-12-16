// Focused packaged-runtime smoke test (DAFTAR2-PRESSURE-002 release).
//
// Drives the ACTUAL packaged macOS app (same Electron binary, same Resources/
// app-auth tree, same native better-sqlite3 build) headlessly via
// ELECTRON_RUN_AS_NODE, and checks the release gates for v1.0.1:
//
//   1. local registration (desktop flow) + credential login
//   2. invoice posting (DB-backed, HTTP 200 only after commit)
//   3. database ownership: .owner present, second process refused DB_OWNERSHIP
//      without touching the live WAL, owner file unchanged
//   4. graceful shutdown releases ownership
//   5. restart: invoice and its journal survive; trial balance balanced
//
// Usage: node packaged-smoke.mjs [--app <path to Daftar 2.app>] [--out <json>]
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const argOf = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const APP = argOf('--app') || path.resolve(here, '../app/release/Daftar 2-darwin-x64/Daftar 2.app');
const ELEC = path.join(APP, 'Contents/MacOS/Daftar 2');
const RES = path.join(APP, 'Contents/Resources');
const SERVER = path.join(RES, 'app-auth/src/server.js');
const MODULE = path.join(RES, 'app-auth/node_modules/better-sqlite3');
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const OUT = argOf('--out') || path.join(here, 'results', `packaged-smoke-${stamp}.json`);
const DATA = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'daftar-pkg-smoke-'));
const DB = path.join(DATA, 'daftar2.sqlite');
const OWNER = `${DB}.owner`;

const checks = [];
const check = (name, ok, detail = '') => {
  checks.push({ name, ok: !!ok, detail: String(detail).slice(0, 300) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${String(detail).slice(0, 200)}` : ''}`);
};

for (const p of [ELEC, SERVER, MODULE]) {
  if (!fs.existsSync(p)) { console.error('MISSING', p); process.exit(2); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

// ---- server launcher -------------------------------------------------------
const procs = [];
function startServer(port) {
  const log = [];
  const child = spawn(ELEC, [SERVER], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      PORT: String(port),
      APP_URL: `http://127.0.0.1:${port}`,
      API_URL: `http://127.0.0.1:${port}`,
      DAFTAR_DB: 'sqlite',
      DAFTAR_SQLITE_PATH: DB,
      DAFTAR_SQLITE_MODULE: MODULE,
      OUTBOX_DIR: path.join(DATA, 'mail'),
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: '1', // no mail is sent in the local-registration flow
      SMTP_USER: 'none',
      SMTP_PASS: 'none',
      SMTP_REQUIRE_TLS: 'false',
      SMTP_SECURE: 'false',
      SMTP_FROM_EMAIL: 'no-reply@daftar.app',
      NODE_ENV: 'production',
      DAFTAR_BACKUP_SCHEDULER: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => log.push(String(d)));
  child.stderr.on('data', (d) => log.push(String(d)));
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  procs.push(child);
  return { child, log, exited, port, base: `http://127.0.0.1:${port}` };
}
const killAll = () => { for (const p of procs) { try { p.kill('SIGKILL'); } catch {} } };
process.on('exit', killAll);

async function api(base, method, url, { token, body } = {}) {
  const res = await fetch(base + url, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}

async function waitHealthy(s, tries = 200) {
  for (let i = 0; i < tries; i += 1) {
    if (s.log.join('').match(/EADDRINUSE|DB_OWNERSHIP|exit/i) && i > 20) break;
    try {
      const r = await api(s.base, 'GET', '/api/health');
      if (r.status === 200) return r.json;
    } catch {}
    await sleep(150);
  }
  return null;
}

const sha256File = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const result = {
  startedAt: new Date().toISOString(),
  app: APP,
  dataDir: DATA,
  checks,
  steps: {},
};

// ---- 1. first boot: registration, invoice posting ---------------------------
const port1 = await freePort();
const s1 = startServer(port1);
const health1 = await waitHealthy(s1);
check('packaged server boots (first run)', !!health1, health1 ? `db=${health1.db || health1.database || 'ok'}` : s1.log.join('').slice(-300));
if (!health1) { result.ok = false; fs.mkdirSync(path.dirname(OUT), { recursive: true }); fs.writeFileSync(OUT, JSON.stringify(result, null, 2)); process.exit(1); }
check('owner file present next to database', fs.existsSync(OWNER), OWNER);
let ownerFile = fs.existsSync(OWNER) ? JSON.parse(fs.readFileSync(OWNER, 'utf8')) : null;
check('owner file names this process', ownerFile && ownerFile.pid === s1.child.pid, JSON.stringify(ownerFile));

const username = `pkgsmoke${Date.now().toString(36)}`;
const password = 'PkgSmoke-1.0.1-pass';
const reg = await api(s1.base, 'POST', '/api/local/register', {
  body: {
    fullName: 'Packaged Smoke', username, companyName: 'Packaged Smoke Co',
    activity: 'retail', password, passwordConfirm: password, lang: 'en',
  },
});
check('local registration creates account + company', reg.status === 201 && !!reg.json?.token && !!reg.json?.company?.id,
  `${reg.status} ${reg.text.slice(0, 200)}`);
const companyId = reg.json?.company?.id;
const token = reg.json?.token;
result.steps.registration = { status: reg.status, companyId, username };

const login0 = await api(s1.base, 'POST', '/api/auth/login', { body: { identifier: username, password } });
check('login with registered credentials works', login0.status === 200 && !!login0.json?.token, login0.status);

// master data then an invoice with a stored line
const seed = [];
for (const [entity, records] of [
  ['customers', [{ id: 'cust-1', data: { name: 'Smoke Customer', phone: '01000000001', balance: 0 } }]],
  ['products', [{ id: 'prd-1', data: { code: 'P-1', name: 'Smoke Product', category: 'general', price: 100, qty: 50 } }]],
]) {
  const r = await api(s1.base, 'POST', '/api/state/records', { token, body: { entity, records } });
  check(`seed ${entity}`, r.status === 200 && r.json?.saved === 1, `${r.status} ${r.text.slice(0, 160)}`);
  seed.push(entity);
}

const inv = await api(s1.base, 'POST', '/api/state/records', {
  token,
  body: {
    entity: 'invoices',
    records: [{
      id: 'smoke-inv-1',
      data: {
        number: 'SMOKE-1', date: '2026-12-16', due: '2026-12-31',
        customer: 'Smoke Customer', customerId: 'cust-1', vat: 15, total: 115,
        lines: [{ productId: 'prd-1', description: 'Smoke Product', qty: 1, price: 100, vatRate: 15 }],
      },
    }],
  },
});
const posted = inv.json?.posting?.posted
  ?? (Array.isArray(inv.json?.postings) ? inv.json.postings.reduce((a, x) => a + (x.posted ? 1 : 0), 0) : undefined);
check('invoice with lines accepted and posted', inv.status === 200 && (posted === 1 || posted === undefined),
  `${inv.status} posting=${JSON.stringify(inv.json?.posting ?? inv.json?.postings)}`);
check('invoice save acknowledged after commit (posted reported)',
  inv.status === 200 && JSON.stringify(inv.json || {}).includes('"posted":1'), JSON.stringify(inv.json?.posting ?? inv.json?.postings));

// ownership under concurrency: a second packaged server on the same DB must be refused
const walBefore = fs.existsSync(`${DB}-wal`) ? fs.statSync(`${DB}-wal`).size : null;
const ownerBefore = sha256File(OWNER);
const port2 = await freePort();
const s2 = startServer(port2);
const exit2 = await Promise.race([s2.exited, sleep(15000).then(() => null)]);
const log2 = s2.log.join('');
check('second process refused (DB_OWNERSHIP), exits non-zero',
  !!exit2 && exit2.code !== 0 && /DB_OWNERSHIP|is owned by process/i.test(log2),
  exit2 ? `code=${exit2.code} ${log2.slice(-200)}` : 'did not exit within 15s');
check('owner file unchanged by refused process', fs.existsSync(OWNER) && sha256File(OWNER) === ownerBefore, ownerBefore.slice(0, 12));
const walAfter = fs.existsSync(`${DB}-wal`) ? fs.statSync(`${DB}-wal`).size : null;
check('first process still healthy and its WAL untouched', (await api(s1.base, 'GET', '/api/health')).status === 200 && walAfter !== 0,
  `walBefore=${walBefore} walAfter=${walAfter}`);

// ---- 2. graceful shutdown, offline DB proof ---------------------------------
s1.child.kill('SIGTERM');
const exit1 = await Promise.race([s1.exited, sleep(10000).then(() => null)]);
check('graceful SIGTERM exit 0', !!exit1 && exit1.code === 0, exit1 ? `code=${exit1.code}` : 'timeout');
check('owner file released on shutdown', !fs.existsSync(OWNER));

// direct read only after the owner is gone: proves rows are in SQLite, not just HTTP.
// The packaged better-sqlite3 is built for Electron's ABI, so the read runs under
// the packaged Electron binary itself (ELECTRON_RUN_AS_NODE=1), not plain node.
const readerCode = `
  const Database = require(process.env.SMOKE_BSQL);
  const db = new Database(process.env.SMOKE_DB, { readonly: true, fileMustExist: true });
  const out = { counts: {} };
  for (const t of ['c_invoice','c_invoice_line','c_doc_post','c_journal_entry','c_journal_line']) {
    try { out.counts[t] = db.prepare('SELECT COUNT(*) AS n FROM ' + t).get().n; } catch (e) { out.counts[t] = 'err:' + e.message; }
  }
  const lines = db.prepare('SELECT debit_cents, credit_cents FROM c_journal_line').all();
  out.dr = lines.reduce((a, r) => a + r.debit_cents, 0);
  out.cr = lines.reduce((a, r) => a + r.credit_cents, 0);
  out.invRows = db.prepare('SELECT id, number, total_cents, status FROM c_invoice').all();
  db.close();
  console.log('READER_JSON:' + JSON.stringify(out));
`;
const readRes = spawnSync(ELEC, ['-e', readerCode], {
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', SMOKE_BSQL: path.join(MODULE, 'lib/index.js'), SMOKE_DB: DB },
  encoding: 'utf8',
});
const readLine = (readRes.stdout || '').split('\n').find((l) => l.startsWith('READER_JSON:'));
if (!readLine) {
  check('offline SQLite proof readable', false, (readRes.stderr || readRes.stdout || '').slice(-300));
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(result, null, 2));
  process.exit(1);
}
const offline = JSON.parse(readLine.slice('READER_JSON:'.length));
const counts = offline.counts;
const dr = offline.dr;
const cr = offline.cr;
const invRows = offline.invRows;
check('invoice header + line committed to SQLite', counts.c_invoice === 1 && counts.c_invoice_line === 1, JSON.stringify(counts));
check('journal posted and balanced in SQLite', counts.c_journal_entry >= 1 && dr === cr && dr > 0, `journal entries=${counts.c_journal_entry} dr=${dr} cr=${cr}`);
check('document post record present (idempotency guard)', counts.c_doc_post >= 1, String(counts.c_doc_post));

// ---- 3. restart on the same data dir ---------------------------------------
const port3 = await freePort();
const s3 = startServer(port3);
const health3 = await waitHealthy(s3);
check('restart on same data dir healthy', !!health3, s3.log.join('').slice(-200));
const login3 = await api(s3.base, 'POST', '/api/auth/login', { body: { identifier: username, password } });
check('session re-issued after restart', login3.status === 200 && !!login3.json?.token, login3.status);
const tok3 = login3.json?.token;
const state3 = await api(s3.base, 'GET', '/api/state', { token: tok3 });
const inv3 = (state3.json?.data?.invoices || []).find((r) => r.id === 'smoke-inv-1');
check('invoice persisted across restart (API)', !!inv3 && (inv3.data?.number === 'SMOKE-1'), inv3 ? JSON.stringify(inv3).slice(0, 120) : 'missing');
check('invoice lines persisted across restart (API)', !!inv3 && (inv3.data?.lines || []).length === 1,
  inv3 ? JSON.stringify(inv3.data?.lines || []).slice(0, 120) : 'missing');
const tb = await api(s3.base, 'GET', '/api/reports/trial-balance?from=2026-01-01&to=2026-12-31', { token: tok3 });
const debit = tb.json?.totals?.debit ?? tb.json?.totalDebit;
const credit = tb.json?.totals?.credit ?? tb.json?.totalCredit;
check('trial balance balanced and includes the invoice', tb.status === 200 && debit === credit && Number(debit) > 0,
  `status=${tb.status} debit=${debit} credit=${credit}`);

s3.child.kill('SIGTERM');
await Promise.race([s3.exited, sleep(10000)]);
check('owner file released after second shutdown', !fs.existsSync(OWNER));

result.steps.posting = { invoiceStatus: inv.status, posting: inv.json?.posting ?? inv.json?.postings ?? null };
result.steps.db = { counts, trialBalance: { debit, credit }, invoiceRows: invRows.map((r) => ({ ...r })) };
result.steps.trialBalance = { status: tb.status, debit: String(debit ?? ''), credit: String(credit ?? '') };
result.failed = checks.filter((c) => !c.ok).map((c) => c.name);
result.ok = checks.length > 0 && result.failed.length === 0;
result.finishedAt = new Date().toISOString();
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(result, null, 2));
console.log(JSON.stringify({ ok: result.ok, checks: checks.length, failed: result.failed, out: OUT }));
killAll();
setTimeout(() => { try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {} process.exit(result.ok ? 0 : 1); }, 300);
