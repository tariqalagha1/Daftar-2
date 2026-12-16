/**
 * DAFTAR2-PRESSURE-002 — sustained pressure benchmark.
 *
 * 40 concurrent authenticated users · 60 minutes · ~400 ops/min (~24,000 ops)
 * across 5 isolated companies with real financial posting throughout.
 *
 * Every op is paced to its schedule (not closed-loop), so the offered rate is
 * exactly the target even if latency grows. Progress is flushed to a
 * persistent log every 30 s and a checkpoint JSON every 2 min, so a tool
 * session limit never requires restarting a healthy run.
 *
 * Measures: throughput, P50/P95/P99 latency, HTTP errors, transport failures,
 * SQLite busy errors, server CPU/RAM, per-company reconciliation, lost/duplicate
 * postings, stock movement consistency, SQLite integrity + foreign keys.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { AUTH, PT, startServer, stopServer, freePort, api, saveResult, stampNow } from './lib.mjs';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i >= 0 ? process.argv[i + 1] : d; };
const DURATION_S = Number(arg('duration', 3600));
const USERS = Number(arg('users', 40));
const RATE_PER_MIN = Number(arg('rate-per-min', 400));
const COMPANIES = Number(arg('companies', 5));

const requireA = createRequire(path.join(AUTH, 'package.json'));
const Database = requireA('better-sqlite3');

const STAMP = stampNow();
const DIR = path.join(PT, 'db', `bench-${STAMP}`);
const DB = path.join(DIR, 'app.sqlite');
const DATA = path.join(DIR, 'data');
const OUTBOX = path.join(DIR, 'outbox');
const LOGS = path.join(DIR, 'logs');
for (const d of [DIR, DATA, OUTBOX, LOGS]) fs.mkdirSync(d, { recursive: true });
const PROGRESS_LOG = path.join(PT, 'results', `bench-sustained-${STAMP}.log`);
const CHECKPOINT = path.join(PT, 'results', `bench-checkpoint-${STAMP}.json`);

process.env.DAFTAR_DB = 'sqlite';
process.env.DAFTAR_SQLITE_PATH = DB;
process.env.DAFTAR_DATA_DIR = DATA;
process.env.OUTBOX_DIR = OUTBOX;
const { sha256, hashPassword } = await import(pathToFileURL(path.join(AUTH, 'src/util.js')).href);

const logLine = (s) => {
  const line = `${new Date().toISOString()} ${s}`;
  fs.appendFileSync(PROGRESS_LOG, `${line}\n`);
  console.log(line);
};

/* --------------------------- seed 40 users pre-boot --------------------- */
const PASSWORD = 'Bench#2026#Pass';
const users = Array.from({ length: USERS }, (_, i) => ({
  i, id: `bench-u${i + 1}`, email: `bench-u${i + 1}@bench.local`, name: `Bench User ${i + 1}`,
  company: Math.floor(i / (USERS / COMPANIES)),
  seededToken: `bench-seeded-${i + 1}-${STAMP}`,
}));
{
  const dbm = await import(pathToFileURL(path.join(AUTH, 'src/db.js')).href);
  const pw = await hashPassword(PASSWORD);
  const soon = new Date(Date.now() + 2 * 86400000).toISOString();
  for (const u of users) {
    await dbm.query(
      `INSERT INTO app_user (id, full_name, email, email_normalized, email_verified_at, password_hash, locale, status)
       VALUES ($1,$2,$3,$4,$5,$6,'ar','active')`,
      [u.id, u.name, u.email, u.email, new Date().toISOString(), pw]);
    await dbm.query(
      `INSERT INTO auth_session (id, user_id, company_id, token_hash, label, remember, expires_at)
       VALUES ($1,$2,NULL,$3,'bench',1,$4)`,
      [`bs-${u.i}`, u.id, sha256(u.seededToken), soon]);
  }
  await dbm.pool.end();
}

const srv = await startServer({
  dbPath: DB, port: await freePort(), scale: 1000, dataDir: DATA, outbox: OUTBOX,
  logFile: path.join(LOGS, 'server.log'),
});
const BASE = srv.base;
const save = (token, entity, records) => api(BASE, 'POST', '/api/state/records', { token, body: { entity, records } });
const roAll = (sql, ...p) => { const d = new Database(DB, { readonly: true, fileMustExist: true }); d.pragma('query_only=ON'); try { return d.prepare(sql).all(...p); } finally { d.close(); } };
const roOne = (sql, ...p) => { const d = new Database(DB, { readonly: true, fileMustExist: true }); d.pragma('query_only=ON'); try { return d.prepare(sql).get(...p); } finally { d.close(); } };

/* ---------------- companies, memberships, real logins ------------------- */
const companies = [];
const tokenByIdx = new Map();
for (let c = 0; c < COMPANIES; c += 1) {
  const members = users.filter((u) => u.company === c);
  const owner = members[0];
  // owner authenticates with its seeded session to create the company
  const co = await api(BASE, 'POST', '/api/companies', {
    token: owner.seededToken, body: { name: `شركة معيار ${c + 1}`, locale: 'ar', currency: 'SAR' },
  });
  if (co.status !== 201 || !co.json?.company?.id) throw new Error(`company ${c} failed: ${co.status} ${co.text.slice(0, 200)}`);
  const companyId = co.json.company.id;
  for (const u of members.slice(1)) {
    const add = await api(BASE, 'POST', `/api/companies/${companyId}/members`, {
      token: owner.seededToken, body: { email: u.email, role: 'accountant' },
    });
    if (add.status !== 201) throw new Error(`member ${u.email} failed: ${add.status} ${add.text.slice(0, 200)}`);
  }
  for (const u of members) {
    // real login with the user's password → genuine authenticated session
    const lg = await api(BASE, 'POST', '/api/auth/login', { body: { email: u.email, password: PASSWORD } });
    let token = lg.status === 200 ? (lg.json?.token || lg.json?.session?.token) : null;
    if (!token) {
      // fall back to the seeded session for this user (still authenticated)
      token = u.seededToken;
      logLine(`[warn] login for ${u.email} returned ${lg.status}; using seeded session`);
    }
    const sw = await api(BASE, 'POST', '/api/auth/switch-company', { token, body: { companyId } });
    if (sw.status !== 200) throw new Error(`switch ${u.email} failed: ${sw.status} ${sw.text.slice(0, 160)}`);
    tokenByIdx.set(u.i, token);
  }
  // master data + opening stock (100,000 units) through the API
  const tok = tokenByIdx.get(owner.i);
  let r = await save(tok, 'customers', [{ id: 'cust-1', data: { name: `عميل ${companyId} 1`, phone: '0501234567', email: 'c1@bench.local', city: 'الرياض', balance: 0 } }]);
  if (r.status !== 200) throw new Error(`customer seed failed: ${r.status} ${r.text.slice(0, 160)}`);
  r = await save(tok, 'suppliers', [{ id: 'sup-1', data: { name: `مورد ${companyId} 1`, code: 'S-1', phone: '0551234567', email: 's1@bench.local', city: 'جدة', type: 'شركة', balance: 0 } }]);
  if (r.status !== 200) throw new Error(`supplier seed failed: ${r.status} ${r.text.slice(0, 160)}`);
  r = await save(tok, 'products', [{ id: 'prd-1', data: { code: 'P-1', name: `منتج ${companyId} 1`, category: 'عام', price: 100, qty: 100000 } }]);
  if (r.status !== 200) throw new Error(`product seed failed: ${r.status} ${r.text.slice(0, 160)}`);
  companies.push({ c, companyId, members, ownerToken: tok });
  logLine(`[setup] company ${c + 1}/${COMPANIES} ready (${companyId}) with ${members.length} users`);
}

/* ------------------------------ op catalogue ----------------------------- */
const READS = [
  ['get_state', '/api/state', 0.14],
  ['trial_balance', '/api/reports/trial-balance?from=2026-01-01&to=2026-12-31', 0.10],
  ['income_statement', '/api/reports/income-statement?from=2026-01-01&to=2026-12-31', 0.05],
  ['balance_sheet', '/api/reports/balance-sheet?asOf=2026-12-15', 0.05],
  ['ledger', '/api/reports/ledger?from=2026-01-01&to=2026-12-31', 0.05],
  ['ar_aging', '/api/reports/ar-aging?asOf=2026-12-15', 0.04],
  ['ap_aging', '/api/reports/ap-aging?asOf=2026-12-15', 0.03],
  ['stock_on_hand', '/api/reports/stock-on-hand?asOf=2026-12-15', 0.03],
  ['reconcile', '/api/state/reconcile', 0.03],
];
const OPTIONS = [
  ...READS.map(([n, p, w]) => ({ name: n, kind: 'read', path: p, w })),
  { name: 'invoice', kind: 'write', w: 0.30 },
  { name: 'receipt', kind: 'write', w: 0.08 },
  { name: 'purchase', kind: 'write', w: 0.05 },
  { name: 'customer_add', kind: 'write', w: 0.03 },
];
const TOTAL_W = OPTIONS.reduce((a, o) => a + o.w, 0);
const TODAY = '2026-12-15';
const mulberry32 = (a) => () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };

function buildOp(o, u, seq) {
  const companyId = companies[u.company].companyId;
  if (o.kind === 'read') return { method: 'GET', path: o.path, entity: null };
  if (o.name === 'invoice') {
    const id = `bi-${u.i}-${seq}`;
    return { method: 'POST', path: '/api/state/records', entity: 'invoices', recordId: id,
      body: { entity: 'invoices', records: [{ id, data: {
        number: `INV-B${u.i}-${seq}`, date: TODAY, due: '2027-01-15',
        customer: `عميل ${companyId} 1`, customerId: 'cust-1', vat: 15, total: 115,
        lines: [{ productId: 'prd-1', description: `منتج ${companyId} 1`, qty: 1, price: 100, vatRate: 15 }],
      } }] } };
  }
  if (o.name === 'receipt') {
    const id = `br-${u.i}-${seq}`;
    return { method: 'POST', path: '/api/state/records', entity: 'receipts', recordId: id,
      body: { entity: 'receipts', records: [{ id, data: {
        number: `RCP-B${u.i}-${seq}`, date: TODAY, customer: `عميل ${companyId} 1`, customerId: 'cust-1', method: 'بنك', account: '1010', total: 115,
      } }] } };
  }
  if (o.name === 'purchase') {
    const id = `bp-${u.i}-${seq}`;
    return { method: 'POST', path: '/api/state/records', entity: 'purchases', recordId: id,
      body: { entity: 'purchases', records: [{ id, data: {
        number: `PUR-B${u.i}-${seq}`, date: TODAY, due: '2027-01-15', supplier: `مورد ${companyId} 1`, supplierId: 'sup-1', status: 'غير مدفوعة',
        lines: [{ productId: 'prd-1', description: `منتج ${companyId} 1`, qty: 1, price: 50, vatRate: 15 }],
      } }] } };
  }
  const id = `bc-${u.i}-${seq}`;
  return { method: 'POST', path: '/api/state/records', entity: 'customers', recordId: id,
    body: { entity: 'customers', records: [{ id, data: {
      name: `عميل ${u.i} ${seq}`, phone: `05${String(10000000 + (u.i * 100000 + seq)).slice(-8)}`, email: `bc-${u.i}-${seq}@bench.local`, city: 'الرياض', balance: 0,
    } }] } };
}

/* --------------------------------- pacing -------------------------------- */
const opsPerUser = Math.round((RATE_PER_MIN * (DURATION_S / 60)) / USERS); // 600 for 40/60/400
const intervalMs = 60000 / (RATE_PER_MIN / USERS);
const expectedOps = opsPerUser * USERS;
const startAt = Date.now() + 2000;
logLine(`[bench] start users=${USERS} companies=${COMPANIES} duration=${DURATION_S}s rate=${RATE_PER_MIN}/min opsPerUser=${opsPerUser} expectedOps=${expectedOps} intervalMs=${intervalMs.toFixed(1)}`);

const latAll = [];
const statuses = {};
const byOp = {};
const errSamples = [];
const ackedWrites = []; // {entity,id}
const perCompanyWrites = new Map(companies.map((c) => [c.c, { invoice: 0, receipt: 0, purchase: 0, customer: 0, acked: 0 }]));
let total = 0; let ok = 0; let transportFailures = 0; let unexpectedFailures = 0; let businessRefusals = 0; let busyErrors = 0;
let peakInflight = 0; let inflight = 0;
const reqTimeout = 20000;

const sampleMachine = () => {
  try {
    const out = execFileSync('ps', ['-o', '%cpu=,rss=', '-p', String(srv.child.pid)], { encoding: 'utf8' }).trim();
    const parts = out.split(/\s+/).map(Number);
    const dbBytes = fs.existsSync(DB) ? fs.statSync(DB).size + (fs.existsSync(`${DB}-wal`) ? fs.statSync(`${DB}-wal`).size : 0) : 0;
    return { t: Date.now(), cpuPct: parts[0] || 0, rssMB: Math.round((parts[1] || 0) / 1024), dbMB: Math.round(dbBytes / 1048576 * 10) / 10 };
  } catch { return { t: Date.now(), cpuPct: 0, rssMB: 0, dbMB: 0 }; }
};
const machineTimeline = [];
const sampler = setInterval(() => { machineTimeline.push(sampleMachine()); }, 5000);

const percentile = (sorted, p) => { if (!sorted.length) return null; const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1)); return sorted[i]; };

function snapshot() {
  const sorted = latAll.slice().sort((a, b) => a - b);
  return {
    elapsedS: Math.round((Date.now() - startAt) / 1000),
    ops: total, ok, businessRefusals, unexpectedFailures, transportFailures, busyErrors,
    throughputOpsMin: Date.now() > startAt ? Math.round(total / ((Date.now() - startAt) / 1000) * 60 * 10) / 10 : 0,
    statuses: { ...statuses },
    p50: percentile(sorted, 0.50) ?? null, p95: percentile(sorted, 0.95) ?? null, p99: percentile(sorted, 0.99) ?? null,
    peakInflight,
  };
}

function classify(jsonm) {
  const code = jsonm?.error?.code || '';
  if (/BUSY|locked/i.test(code) || /busy/i.test(JSON.stringify(jsonm?.error || ''))) busyErrors += 1;
  return code;
}

async function runUser(u) {
  const rng = mulberry32(0x1234 + u.i * 7919);
  const token = tokenByIdx.get(u.i);
  const w = perCompanyWrites.get(u.company);
  for (let k = 0; k < opsPerUser; k += 1) {
    const due = startAt + k * intervalMs + (u.i * 150);
    const wait = due - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    let r = rng() * TOTAL_W; let chosen = OPTIONS[0];
    for (const o of OPTIONS) { r -= o.w; if (r <= 0) { chosen = o; break; } }
    const seq = k + 1;
    const spec = buildOp(chosen, u, seq);
    inflight += 1; if (inflight > peakInflight) peakInflight = inflight;
    const t0 = performance.now();
    let res;
    try {
      res = await api(BASE, spec.method, spec.path, { token, body: spec.body, timeout: reqTimeout });
    } catch (e) {
      res = { status: 0, ok: false, text: String(e), json: null };
    }
    const ms = performance.now() - t0;
    inflight -= 1;
    total += 1;
    latAll.push(ms);
    statuses[res.status] = (statuses[res.status] || 0) + 1;
    const o = byOp[chosen.name] || (byOp[chosen.name] = { n: 0, ok: 0, statuses: {}, lat: [] });
    o.n += 1; o.statuses[res.status] = (o.statuses[res.status] || 0) + 1; o.lat.push(ms);
    if (res.status === 0) {
      transportFailures += 1;
      if (errSamples.length < 25) errSamples.push({ op: chosen.name, status: 0, body: String(res.text).slice(0, 200), at: new Date().toISOString() });
    } else if (res.status >= 500) {
      unexpectedFailures += 1;
      if (errSamples.length < 25) errSamples.push({ op: chosen.name, status: res.status, body: res.text.slice(0, 200), at: new Date().toISOString() });
    } else if (res.status === 409 || res.status === 422) {
      businessRefusals += 1;
      classify(res.json);
      if (errSamples.length < 25) errSamples.push({ op: chosen.name, status: res.status, body: res.text.slice(0, 200), at: new Date().toISOString() });
    } else if (res.status >= 400) {
      unexpectedFailures += 1;
      if (errSamples.length < 25) errSamples.push({ op: chosen.name, status: res.status, body: res.text.slice(0, 200), at: new Date().toISOString() });
    } else {
      ok += 1; o.ok += 1;
      if (spec.recordId) {
        ackedWrites.push({ entity: spec.entity, id: spec.recordId, c: u.company });
        w[spec.entity === 'invoices' ? 'invoice' : spec.entity === 'receipts' ? 'receipt' : spec.entity === 'purchases' ? 'purchase' : 'customer'] += 1;
        w.acked += 1;
      }
    }
  }
}

const progressTimer = setInterval(() => {
  const s = snapshot();
  logLine(`[progress] elapsed=${s.elapsedS}s ops=${s.ops}/${expectedOps} ok=${s.ok} refusals=${s.businessRefusals} unexpected=${s.unexpectedFailures} transport=${s.transportFailures} busy=${s.busyErrors} rate=${s.throughputOpsMin}/min p50=${s.p50?.toFixed?.(1)} p95=${s.p95?.toFixed?.(1)} p99=${s.p99?.toFixed?.(1)} rss=${machineTimeline.at(-1)?.rssMB}MB cpu=${machineTimeline.at(-1)?.cpuPct}%`);
}, 30000);
const checkpointTimer = setInterval(() => {
  try {
    fs.writeFileSync(CHECKPOINT, JSON.stringify({
      stamp: STAMP, at: new Date().toISOString(), ...snapshot(),
      ackedWrites, perCompanyWrites: Object.fromEntries(perCompanyWrites),
      machine: machineTimeline.slice(-3),
    }));
  } catch { /* ignore */ }
}, 120000);

logLine('[bench] workload starting');
await Promise.all(users.map((u) => runUser(u)));
clearInterval(progressTimer); clearInterval(checkpointTimer); clearInterval(sampler);
const elapsedS = Math.round((Date.now() - startAt) / 1000);
logLine('[bench] workload finished; reconciling');

/* --------------------------- measurements & checks ----------------------- */
const sorted = latAll.slice().sort((a, b) => a - b);
const latencyMs = {
  n: sorted.length, mean: latAll.reduce((a, b) => a + b, 0) / Math.max(1, latAll.length),
  p50: percentile(sorted, 0.5), p90: percentile(sorted, 0.9), p95: percentile(sorted, 0.95), p99: percentile(sorted, 0.99), max: sorted.at(-1) ?? null,
};
const byOpSummary = {};
for (const [n, o] of Object.entries(byOp)) {
  const so = o.lat.slice().sort((a, b) => a - b);
  byOpSummary[n] = { n: o.n, ok: o.ok, statuses: o.statuses, mean: o.lat.reduce((a, b) => a + b, 0) / Math.max(1, o.n), p50: percentile(so, 0.5), p95: percentile(so, 0.95), p99: percentile(so, 0.99) };
}
const machine = {
  samples: machineTimeline.length,
  peakRssMB: Math.max(...machineTimeline.map((x) => x.rssMB), 0),
  avgRssMB: Math.round(machineTimeline.reduce((a, x) => a + x.rssMB, 0) / Math.max(1, machineTimeline.length)),
  peakCpuPct: Math.max(...machineTimeline.map((x) => x.cpuPct), 0),
  avgCpuPct: Math.round(machineTimeline.reduce((a, x) => a + x.cpuPct, 0) / Math.max(1, machineTimeline.length) * 10) / 10,
  rssStartMB: machineTimeline[0]?.rssMB ?? null,
  rssEndMB: machineTimeline.at(-1)?.rssMB ?? null,
  dbStartMB: machineTimeline[0]?.dbMB ?? null,
  dbEndMB: machineTimeline.at(-1)?.dbMB ?? null,
  timeline: machineTimeline.filter((_, i) => i % 6 === 0),
};

/* ---- reconciliation straight from SQLite + per-company trial balance ---- */
const integrity = roOne('PRAGMA integrity_check');
const fkViolations = roAll('PRAGMA foreign_key_check');
const ackedByEntity = {};
for (const a of ackedWrites) { const b = ackedByEntity[a.entity] || (ackedByEntity[a.entity] = { acked: 0, missing: 0, sample: [] }); b.acked += 1; }
const missingAcked = { invoices: 0, receipts: 0, purchases: 0, customers: 0 };
for (const a of ackedWrites) {
  const table = a.entity === 'invoices' ? 'c_invoice' : a.entity === 'receipts' ? 'c_payment' : a.entity === 'purchases' ? 'c_purchase' : null;
  let found;
  if (table) found = roOne(`SELECT COUNT(*) n FROM ${table} WHERE id = ? AND company_id = ?`, a.id, companies[a.c].companyId).n;
  else found = roOne('SELECT COUNT(*) n FROM c_party WHERE id = ? AND company_id = ?', a.id, companies[a.c].companyId).n;
  if (!found) { missingAcked[a.entity] += 1; ackedByEntity[a.entity].missing += 1; if (ackedByEntity[a.entity].sample.length < 3) ackedByEntity[a.entity].sample.push(a.id); }
}
const perCompany = [];
let trialAllBalanced = true;
for (const co of companies) {
  const tb = await api(BASE, 'GET', '/api/reports/trial-balance?from=2026-01-01&to=2026-12-31', { token: co.ownerToken });
  const debit = tb.json?.totals?.debit ?? tb.json?.totalDebit;
  const credit = tb.json?.totals?.credit ?? tb.json?.totalCredit;
  const balanced = tb.status === 200 && debit !== undefined && String(debit) === String(credit);
  if (!balanced) trialAllBalanced = false;
  const dbRow = roOne(
    `SELECT (SELECT COUNT(*) FROM c_invoice WHERE company_id = ?) AS invoices,
            (SELECT COUNT(*) FROM c_invoice_line WHERE company_id = ?) AS invoiceLines,
            (SELECT COUNT(*) FROM c_doc_post WHERE company_id = ? AND kind = 'invoice') AS invoicePosts,
            (SELECT COUNT(*) FROM c_purchase WHERE company_id = ?) AS purchases,
            (SELECT COUNT(*) FROM c_payment WHERE company_id = ?) AS payments,
            (SELECT qty_milli FROM c_product WHERE company_id = ? AND id = 'prd-1') AS stockMilli`,
    co.companyId, co.companyId, co.companyId, co.companyId, co.companyId, co.companyId);
  const ack = perCompanyWrites.get(co.c);
  const expectedStock = (100000 + ack.purchase - ack.invoice) * 1000;
  const reconcileOk = balanced && dbRow.invoices === ack.invoice && dbRow.invoices === dbRow.invoiceLines &&
    dbRow.invoicePosts === ack.invoice && dbRow.purchases === ack.purchase && dbRow.payments === ack.receipt &&
    dbRow.stockMilli === expectedStock;
  perCompany.push({
    c: co.c, companyId: co.companyId, trialBalance: { status: tb.status, debit, credit, balanced },
    acked: ack, db: dbRow, expectedStockMilli: expectedStock, reconcileOk,
  });
}
const serverLogText = fs.readFileSync(path.join(LOGS, 'server.log'), 'utf8');
const sqliteBusyLogHits = (serverLogText.match(/SQLITE_BUSY|database is locked/gi) || []).length;

const summary = {
  config: { users: USERS, companies: COMPANIES, durationS: DURATION_S, ratePerMin: RATE_PER_MIN, expectedOps, opsPerUser, intervalMs },
  elapsedS,
  throughput: { totalOps: total, okOps: ok, businessRefusals, unexpectedFailures, transportFailures,
    achievedOpsPerMin: Math.round(total / Math.max(1, elapsedS) * 60 * 10) / 10,
    achievedOkPerMin: Math.round(ok / Math.max(1, elapsedS) * 60 * 10) / 10 },
  statuses, latencyMs, byOp: byOpSummary,
  sqlite: { integrity: Object.values(integrity || {})[0], foreignKeyViolations: fkViolations.length, busyErrorsFromResponses: busyErrors, busyHitsInServerLog: sqliteBusyLogHits },
  lostAckedWrites: missingAcked, ackedByEntity,
  reconciliation: { trialBalanceBalancedAllCompanies: trialAllBalanced, perCompany },
  machine,
  errorSamples: errSamples,
  peakInflight,
  notes: 'Expected business refusals (409/422) are counted separately from unexpected failures (5xx, transport). Every accepted write is verified present in SQLite after the run; stock and ledger totals are reconciled per company.',
};
const verdict = {
  zeroTransportFailures: transportFailures === 0,
  zeroUnexpectedApplicationErrors: unexpectedFailures === 0,
  zeroSqliteBusyErrors: busyErrors === 0 && sqliteBusyLogHits === 0,
  zeroLostAcknowledgedWrites: Object.values(missingAcked).every((n) => n === 0),
  zeroReconciliationDifferences: trialAllBalanced && perCompany.every((p) => p.reconcileOk),
  sqliteIntegrityOk: summary.sqlite.integrity === 'ok' && fkViolations.length === 0,
  completedAllExpectedOps: total === expectedOps,
};
const pass = Object.values(verdict).every(Boolean);
const out = { scenario: 'bench-sustained', test: 'TEST-007', status: pass ? 'passed' : 'failed', verdict, summary,
  env: { node: process.version, platform: process.platform, arch: process.arch, cpus: (await import('node:os')).cpus().length, totalMemMB: Math.round((await import('node:os')).totalmem() / 1048576) } };

logLine(`[bench] completed ops=${total}/${expectedOps} ok=${ok} refusals=${businessRefusals} unexpected=${unexpectedFailures} transport=${transportFailures} busy=${busyErrors} p50=${latencyMs.p50?.toFixed(1)} p95=${latencyMs.p95?.toFixed(1)} p99=${latencyMs.p99?.toFixed(1)} rssPeak=${machine.peakRssMB}MB cpuPeak=${machine.peakCpuPct}% pass=${pass}`);
for (const [k, v] of Object.entries(verdict)) if (!v) logLine(`[verdict] FAILED: ${k}`);
await stopServer(srv.child, 'SIGTERM');
const file = saveResult('bench-sustained', STAMP, out);
fs.writeFileSync(CHECKPOINT, JSON.stringify({ ...out, resultFile: file, completed: true }));
logLine(`[bench] result ${file}`);
console.log(JSON.stringify({ done: true, pass, verdict, resultFile: file }));
process.exit(pass ? 0 : 1);
