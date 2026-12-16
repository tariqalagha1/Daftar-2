#!/usr/bin/env node
/**
 * DAFTAR2-PRESSURE-TEST-001 — load generator & scenario runner.
 *
 * Scenarios: baseline | ramp | soak | isolation | auth | recovery
 * Every scenario boots its own isolated app-auth server against a freshly
 * created synthetic SQLite database (pressure-test/db/<scenario>/app.sqlite).
 * No real customer data is ever touched. Nothing in the application is mocked.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import {
  api, freePort, startServer, stopServer, sleep, summarize, round, startSampler,
  mulberry32, saveResult, stampNow, PT, AUTH,
} from './lib.mjs';

const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const SCENARIO = arg('scenario', 'baseline');
const STAMP = stampNow();
const TODAY = '2026-12-15';

/* ------------------------------- environment ------------------------------ */
function envSnapshot() {
  let git = null;
  try { git = execFileSync('git', ['-C', path.resolve(PT, '..'), 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); } catch { /* not git */ }
  let gitDirty = null;
  try { gitDirty = execFileSync('git', ['-C', path.resolve(PT, '..'), 'status', '--porcelain'], { encoding: 'utf8' }).trim().length > 0; } catch { /* ignore */ }
  return {
    node: process.version, platform: process.platform, arch: process.arch, os: `${os.type()} ${os.release()}`,
    hostModel: (() => { try { return execFileSync('sysctl', ['-n', 'hw.model'], { encoding: 'utf8' }).trim(); } catch { return null; } })(),
    cpu: os.cpus()[0]?.model, cores: os.cpus().length, memGB: round(os.totalmem() / 1073741824, 1),
    diskFreeGB: (() => { try { return execFileSync('df', ['-g', '/'], { encoding: 'utf8' }).trim().split('\n')[1]?.split(/\s+/)[4]; } catch { return null; } })(),
    gitCommit: git, gitDirty, startedAt: new Date().toISOString(),
  };
}

/* ---------------------------------- setup --------------------------------- */
async function setup({ tenants = 4, scale = 1000, name = SCENARIO }) {
  const dir = path.join(PT, 'db', name);
  fs.rmSync(dir, { recursive: true, force: true });
  const port = await freePort();
  const dbPath = path.join(dir, 'app.sqlite');
  const dataDir = path.join(dir, 'data');
  const outbox = path.join(dir, 'outbox');
  const logFile = path.join(PT, 'logs', `${name}.log`);
  fs.rmSync(logFile, { force: true });
  fs.mkdirSync(dir, { recursive: true });
  // Single-writer ownership: accounts/sessions are seeded by a process that
  // owns the database before the server boots; everything after that goes
  // through the API only (fixture.mjs FIXTURE_PHASE=seed|api).
  const fxEnv = { FIXTURE_DB: dbPath, FIXTURE_DATA: dataDir, FIXTURE_OUTBOX: outbox, FIXTURE_TENANTS: String(tenants) };
  const seedFile = path.join(dir, 'fixture-seed.json');
  const runFx = (phase, extra) => new Promise((resolve) => {
    const c = spawn(process.execPath, ['fixture.mjs'], {
      cwd: PT,
      env: { ...process.env, ...fxEnv, FIXTURE_PHASE: phase, ...extra },
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    c.on('exit', resolve);
  });
  const seedCode = await runFx('seed', { FIXTURE_SEED: seedFile });
  if (seedCode !== 0) throw new Error(`fixture seed process failed code=${seedCode}`);
  const srv = await startServer({ dbPath, port, scale, outbox, logFile, dataDir });
  const fxFile = path.join(dir, 'fixture.json');
  const code = await runFx('api', { FIXTURE_BASE: srv.base, FIXTURE_SEED: seedFile, FIXTURE_OUT: fxFile });
  if (code !== 0) throw new Error(`fixture process failed code=${code}`);
  const fixture = JSON.parse(fs.readFileSync(fxFile, 'utf8'));
  return { srv, dir, port, dbPath, dataDir, outbox, logFile, fixture, base: srv.base };
}

/* ------------------------------- workload op set --------------------------- */
// weights are relative; normalized at startup
const READS = [
  ['get_state', '/api/state', 0.18],
  ['trial_balance', '/api/reports/trial-balance?from=2026-01-01&to=2026-12-31', 0.12],
  ['income_statement', '/api/reports/income-statement?from=2026-01-01&to=2026-12-31', 0.06],
  ['balance_sheet', '/api/reports/balance-sheet?asOf=2026-12-15', 0.06],
  ['ledger', '/api/reports/ledger?from=2026-01-01&to=2026-12-31', 0.08],
  ['ar_aging', '/api/reports/ar-aging?asOf=2026-12-15', 0.05],
  ['ap_aging', '/api/reports/ap-aging?asOf=2026-12-15', 0.04],
  ['stock_on_hand', '/api/reports/stock-on-hand?asOf=2026-12-15', 0.04],
  ['sales_summary', '/api/reports/sales-summary?from=2026-01-01&to=2026-12-31', 0.04],
  ['ledger_status', '/api/reports/ledger/status', 0.04],
  ['reconcile', '/api/state/reconcile', 0.04],
];
const WRITES = [
  ['invoice', 0.16],
  ['receipt', 0.06],
  ['purchase', 0.05],
  ['product_update', 0.03],
  ['customer_add', 0.02],
];
const TOTAL_W = READS.reduce((a, r) => a + r[2], 0) + WRITES.reduce((a, r) => a + r[1], 0);

function pickOp(rng) {
  let r = rng() * TOTAL_W;
  for (const [name, , w] of READS) { r -= w; if (r <= 0) return name; }
  for (const [name, w] of WRITES) { r -= w; if (r <= 0) return name; }
  return 'get_state';
}
const READ_ONLY = new Set(READS.map((r) => r[0]));

function buildOp(op, tenant, tag, seq) {
  const cid = tenant.cid;
  const k = seq;
  if (READ_ONLY.has(op)) {
    const path = READS.find((r) => r[0] === op)[1];
    return { method: 'GET', path };
  }
  if (op === 'invoice') {
    const id = `${tag}-inv-${k}`;
    return {
      method: 'POST', path: '/api/state/records', entity: 'invoices', recordId: id,
      body: { entity: 'invoices', records: [{ id, data: {
        number: `INV-${tag}-${k}`, date: TODAY, due: '2027-01-15',
        customer: `عميل ${cid} 1`, customerId: 'cust-1', vat: 15, total: 1150,
        lines: [{ productId: 'prd-1', description: `منتج ${cid} 1`, qty: 2, price: 500, vatRate: 15 }],
      } }] },
    };
  }
  if (op === 'receipt') {
    const id = `${tag}-rcp-${k}`;
    return {
      method: 'POST', path: '/api/state/records', entity: 'receipts', recordId: id,
      body: { entity: 'receipts', records: [{ id, data: {
        number: `RCP-${tag}-${k}`, date: TODAY, customer: `عميل ${cid} 1`, customerId: 'cust-1', method: 'بنك', account: '1010', total: 115,
      } }] },
    };
  }
  if (op === 'purchase') {
    const id = `${tag}-pur-${k}`;
    return {
      method: 'POST', path: '/api/state/records', entity: 'purchases', recordId: id,
      body: { entity: 'purchases', records: [{ id, data: {
        number: `PUR-${tag}-${k}`, date: TODAY, due: '2027-01-15', supplier: `مورد ${cid} 1`, supplierId: 'sup-1', total: 345, status: 'غير مدفوعة',
      } }] },
    };
  }
  if (op === 'product_update') {
    const id = 'prd-1';
    return {
      method: 'POST', path: '/api/state/records', entity: 'products', recordId: id,
      body: { entity: 'products', records: [{ id, data: { code: 'P-1', name: `منتج ${cid} 1`, category: 'أثاث', price: 100, qty: 50 + (k % 10) } }] },
    };
  }
  // customer_add
  const id = `${tag}-cust-${k}`;
  return {
    method: 'POST', path: '/api/state/records', entity: 'customers', recordId: id,
    body: { entity: 'customers', records: [{ id, data: { name: `عميل ${tag} ${k}`, phone: `050${String(k).padStart(7, '0')}`, email: `${tag}-${k}@loadtest.local`, city: 'الرياض', balance: 0 } }] },
  };
}

/* ------------------------------- load round -------------------------------- */
/**
 * Closed-loop workers: each worker issues one request at a time, token =
 * tenant role. 'readonly' workers only issue read operations (viewer role).
 */
let ROUND_NO = 0;
const RUN_ID = Math.random().toString(36).slice(2, 6);
async function loadRound({ base, tenants, workers, durationMs, timeout = 15000, readonlyEvery = 0, writableTenantOffset = 4, ctx = null, workerTags = null }) {
  const ctl = ctx || { stop: false };
  const t0 = Date.now();
  // Every round gets its own document prefix: a document number must never be
  // reused across warm-up/ramp/soak rounds, or the app correctly answers 409
  // journal_locked and the harness would misreport that as a failure.
  const roundTag = `${RUN_ID}${ROUND_NO++}`;
  const S = {
    total: 0, ok: 0, err: 0, byStatus: {}, byOp: {}, latAll: [], acks: [],
    errorSamples: [], buckets: new Map(), inflight: 0, startedAt: new Date().toISOString(),
  };
  const rec = (op, r, sec) => {
    S.total += 1;
    S.byStatus[r.status] = (S.byStatus[r.status] || 0) + 1;
    const o = S.byOp[op] || (S.byOp[op] = { n: 0, err: 0, statuses: {}, lat: [] });
    o.n += 1; o.statuses[r.status] = (o.statuses[r.status] || 0) + 1; o.lat.push(r.ms);
    S.latAll.push(r.ms);
    if (!r.ok) {
      S.err += 1; o.err += 1;
      if (S.errorSamples.length < 20) S.errorSamples.push({ op, status: r.status, body: r.text.slice(0, 220) });
    } else S.ok += 1;
    let b = S.buckets.get(sec);
    if (!b) { b = { n: 0, err: 0, lat: [] }; S.buckets.set(sec, b); }
    b.n += 1; b.lat.push(r.ms); if (!r.ok) b.err += 1;
  };
  const runWorker = async (w) => {
    const tenant = tenants[w % tenants.length];
    const isReadonly = readonlyEvery > 0 && w >= tenants.length * writableTenantOffset; // beyond write pool => viewer
    const tag = workerTags ? workerTags(w, tenant) : `w${w}-${roundTag}`;
    const role = isReadonly ? 'viewer' : 'accountant';
    const token = tenant.users[role].token;
    const rng = mulberry32(0x9e3779b9 ^ (w * 2654435761 % 4294967296));
    let seq = 0;
    while (!ctl.stop && Date.now() < t0 + durationMs) {
      let op = pickOp(rng);
      if (isReadonly && !READ_ONLY.has(op)) op = 'get_state';
      seq += 1;
      const spec = buildOp(op, tenant, tag, seq);
      const sec = Math.floor((Date.now() - t0) / 1000);
      S.inflight += 1;
      const r = await api(base, spec.method, spec.path, { token, body: spec.body, timeout });
      S.inflight -= 1;
      rec(op, r, sec);
      if (r.ok && spec.recordId) S.acks.push({ tenant: tenant.idx, entity: spec.entity, id: spec.recordId, op });
    }
  };
  const workerPromises = [];
  for (let w = 0; w < workers; w += 1) workerPromises.push(runWorker(w));
  await Promise.all(workerPromises);
  const elapsedMs = Date.now() - t0;
  return { S, elapsedMs, durationMs, workers, inflightAtEnd: S.inflight };
}

function summarizeRound(round_ /* loadRound output */, machine = null) {
  const { S, elapsedMs, workers } = round_;
  const secs = Math.max(0.001, elapsedMs / 1000);
  const byOp = {};
  for (const [k, v] of Object.entries(S.byOp)) byOp[k] = { n: v.n, err: v.err, statuses: v.statuses, ...summarize(v.lat) };
  const perSec = [...S.buckets.entries()].sort((a, b) => a[0] - b[0]).map(([sec, b]) => ({ sec, n: b.n, err: b.err, p95: summarize(b.lat).p95 }));
  return {
    workers, elapsedMs, requests: S.total, ok: S.ok, errors: S.err,
    errorRatePct: round((S.err / Math.max(1, S.total)) * 100, 3),
    throughputRps: round(S.ok / secs, 2),
    statuses: S.byStatus,
    latencyMs: summarize(S.latAll),
    byOp, perSec,
    errorSamples: S.errorSamples,
    machine: machine ? { peakRssMB: machine.peakRssMB, peakCpuPct: machine.peakCpuPct, last: machine.last } : null,
  };
}

/* --------------------------- accounting verification ---------------------- */
async function verifyTenant(base, t) {
  const token = t.users.accountant.token;
  const tb = await api(base, 'GET', '/api/reports/trial-balance?from=2026-01-01&to=2026-12-31', { token });
  const tm = tb.json?.totals || {};
  const ls = await api(base, 'GET', '/api/reports/ledger/status', { token });
  const rc = await api(base, 'GET', '/api/state/reconcile', { token });
  const status = ls.json || {};
  const counts = status.counts || {};
  const docsUnposted = Object.entries(counts).reduce((a, [k, v]) => {
    // documents strictly greater than posted is unposted; payments/receipts might be non-doc entities — keep raw counts too
    return a + Math.max(0, (v.documents || 0) - (v.posted || 0) * (v.documents === undefined ? 0 : 1));
  }, 0);
  return {
    idx: t.idx,
    trialBalance: {
      status: tb.status, debit: tm.debit, credit: tm.credit, rows: tb.json?.rows?.length ?? null,
      balanced: String(tm.debit) === String(tm.credit) && tb.status === 200,
    },
    ledgerStatus: {
      status: ls.status, counts, postedEntries: status.postedEntries ?? null,
      ledgerBalanced: status.ledgerBalanced ?? null, ledgerNet: status.ledgerNet ?? null,
      allDocumentsPosted: Object.values(counts).every((v) => (v.documents ?? 0) === (v.posted ?? 0)),
      raw: status,
    },
    stateReconcile: { status: rc.status, body: rc.json },
  };
}

function verdicts(verifications) {
  const allTb = verifications.every((v) => v.trialBalance.balanced);
  const allLedger = verifications.every((v) => v.ledgerStatus.ledgerBalanced === true);
  const allPosted = verifications.every((v) => v.ledgerStatus.allDocumentsPosted === true);
  const totalDocs = verifications.reduce((a, v) => a + Object.values(v.ledgerStatus.counts || {}).reduce((x, y) => x + (y.documents || 0), 0), 0);
  const totalPosted = verifications.reduce((a, v) => a + Object.values(v.ledgerStatus.counts || {}).reduce((x, y) => x + (y.posted || 0), 0), 0);
  const totalEntries = verifications.reduce((a, v) => a + (v.ledgerStatus.postedEntries || 0), 0);
  return {
    trialBalanceBalancedAllTenants: allTb,
    ledgerBalancedAllTenants: allLedger,
    allDocumentsPosted: allPosted,
    totals: { documents: totalDocs, posted: totalPosted, postedEntries: totalEntries },
    emptyLedger: totalEntries === 0,
  };
}

/* ------------------------------ DB integrity ------------------------------- */
function dbChecks(dbPath, extraQueries = []) {
  const require = createRequire(path.join(AUTH, 'package.json'));
  const Database = require('better-sqlite3');
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const integrity = db.pragma('integrity_check', { simple: true });
    const fk = db.pragma('foreign_key_check');
    const out = { integrity, foreignKeyViolations: fk.length };
    for (const [k, q] of extraQueries) out[k] = q(db);
    return out;
  } finally {
    db.close();
  }
}
function sqlJson(db, sql, params = []) {
  try { return db.prepare(sql).get(...params); } catch (e) { return { error: String(e.message || e) }; }
}

/* ------------------------------- integrity block ---------------------------- */
async function integrityBlock(ctx) {
  const verifications = [];
  for (const t of ctx.fixture.tenants) verifications.push(await verifyTenant(ctx.base, t));
  const dbCheck = dbChecks(ctx.dbPath);
  return { db: dbCheck, verdicts: verdicts(verifications), tenants: verifications };
}

/* ================================= SCENARIOS =============================== */
async function scenarioBaseline() {
  const ctx = await setup({ tenants: 4 });
  const env = envSnapshot();
  const machine = startSampler(ctx.srv.child.pid, ctx.dbPath, 1000);
  // 1) single virtual user, mixed workload, 20s
  const round_ = await loadRound({ base: ctx.base, tenants: ctx.fixture.tenants, workers: 1, durationMs: 20000 });
  const mixed = summarizeRound(round_, machine.stop());

  // 2) sequential per-operation timing (one request at a time, 15 iterations)
  const sequential = {};
  const token = ctx.fixture.tenants[0].users.accountant.token;
  const rng = mulberry32(12345);
  const opNames = [...READS.map((r) => r[0]), 'invoice', 'receipt', 'purchase'];
  for (const op of opNames) {
    const lat = [];
    let statuses = {};
    for (let i = 0; i < 15; i += 1) {
      const spec = buildOp(op, ctx.fixture.tenants[0], `seq-${op}`, i + 1);
      const r = await api(ctx.base, spec.method, spec.path, { token, body: spec.body });
      lat.push(r.ms); statuses[r.status] = (statuses[r.status] || 0) + 1;
    }
    sequential[op] = { statuses, ...summarize(lat) };
  }

  const integrity = await integrityBlock(ctx);
  const out = {
    scenario: 'baseline', test: 'TEST-001', status: 'completed', env,
    mixedSingleUser: mixed, sequential, integrity,
  };
  await stopServer(ctx.srv.child);
  const file = saveResult('baseline', STAMP, out);
  return { file, out };
}

async function scenarioRamp() {
  const stepMs = Number(arg('step-ms', 12000));
  const warmMs = Number(arg('warm-ms', 3000));
  const steps = String(arg('steps', '1,2,4,8,16,32,64,128')).split(',').map(Number);
  const ctx = await setup({ tenants: 8 });
  const env = envSnapshot();
  const results = [];
  for (const w of steps) {
    await loadRound({ base: ctx.base, tenants: ctx.fixture.tenants, workers: w, durationMs: warmMs, timeout: 15000 });
    const sampler = startSampler(ctx.srv.child.pid, ctx.dbPath, 1000);
    const round_ = await loadRound({ base: ctx.base, tenants: ctx.fixture.tenants, workers: w, durationMs: stepMs, timeout: 15000 });
    const machine = sampler.stop();
    const s = summarizeRound(round_, machine);
    let grade = 'ok';
    if (s.errorRatePct > 1 || s.latencyMs.p95 > 2000 || Object.keys(s.statuses).some((c) => c === '0' || Number(c) >= 500)) grade = 'failed';
    else if (s.errorRatePct > 0 || s.latencyMs.p95 > 500) grade = 'degraded';
    results.push({ workers: w, grade, ...s });
    console.log(`[ramp] workers=${w} rps=${s.throughputRps} ok=${s.ok} err=${s.errors} err%=${s.errorRatePct} p50=${s.latencyMs.p50} p95=${s.latencyMs.p95} p99=${s.latencyMs.p99} cpu=${machine.peakCpuPct}% rss=${machine.peakRssMB}MB grade=${grade}`);
  }
  const integrity = await integrityBlock(ctx);
  // capacity classification
  const okSteps = results.filter((r) => r.grade === 'ok');
  const failedSteps = results.filter((r) => r.grade === 'failed');
  const maxRps = Math.max(...results.map((r) => r.throughputRps));
  const summary = {
    maxSustainableWorkers: okSteps.length ? Math.max(...okSteps.map((r) => r.workers)) : 0,
    maxSustainableRps: okSteps.length ? Math.max(...okSteps.map((r) => r.throughputRps)) : 0,
    firstDegradedWorkers: results.find((r) => r.grade === 'degraded')?.workers ?? null,
    firstFailingWorkers: failedSteps.length ? Math.min(...failedSteps.map((r) => r.workers)) : null,
    peakMeasuredRps: maxRps,
    criteria: 'ok = 0 errors AND p95 <= 500ms; degraded = <=1% errors OR p95 <= 2000ms; failed = >1% errors OR p95 > 2000ms OR any 5xx/timeout',
    stepMs, warmMs,
  };
  const out = { scenario: 'ramp', test: 'TEST-002', status: 'completed', env, summary, steps: results, integrity };
  await stopServer(ctx.srv.child);
  const file = saveResult('ramp', STAMP, out);
  return { file, out };
}

async function scenarioSoak() {
  const workers = Number(arg('workers', 16));
  const durationS = Number(arg('duration', 360));
  const ctx = await setup({ tenants: 8 });
  const env = envSnapshot();
  const sampler = startSampler(ctx.srv.child.pid, ctx.dbPath, 1000);
  const round_ = await loadRound({ base: ctx.base, tenants: ctx.fixture.tenants, workers, durationMs: durationS * 1000, timeout: 20000 });
  const machine = sampler.stop();
  const s = summarizeRound(round_, machine);
  // 30s buckets for latency drift
  const bucketMs = 30000;
  const bucketCount = Math.ceil(durationS * 1000 / bucketMs);
  const buckets = [];
  for (let i = 0; i < bucketCount; i += 1) {
    const from = i * 30, to = (i + 1) * 30;
    const lat = [];
    for (const [sec, b] of round_.S.buckets) if (sec >= from && sec < to) lat.push(...b.lat);
    const st = summarize(lat);
    buckets.push({ fromSec: from, toSec: to, ...st });
  }
  const rssTimeline = machine.timeline;
  const firstHalf = buckets.slice(0, Math.floor(buckets.length / 2));
  const lastHalf = buckets.slice(Math.floor(buckets.length / 2));
  const avgP95 = (arr) => (arr.length ? round(arr.reduce((a, b) => a + (b.p95 || 0), 0) / arr.length) : null);
  const drift = {
    p95FirstHalfAvg: avgP95(firstHalf), p95LastHalfAvg: avgP95(lastHalf),
    rssStartMB: rssTimeline[0]?.rssMB ?? null, rssEndMB: rssTimeline[rssTimeline.length - 1]?.rssMB ?? null,
    peakRssMB: machine.peakRssMB, dbStartMB: rssTimeline[0]?.dbMB ?? null, dbEndMB: rssTimeline[rssTimeline.length - 1]?.dbMB ?? null,
  };
  const integrity = await integrityBlock(ctx);
  const out = {
    scenario: 'soak', test: 'TEST-003', status: 'completed', env, workers, durationS,
    summary: s, buckets30s: buckets, drift, integrity,
    rssTimeline: rssTimeline.filter((_, i) => i % 10 === 0),
  };
  await stopServer(ctx.srv.child);
  const file = saveResult('soak', STAMP, out);
  return { file, out };
}

async function scenarioIsolation() {
  const workersPerTenant = Number(arg('workers-per-tenant', 4));
  const durationS = Number(arg('duration', 30));
  const ctx = await setup({ tenants: 6 });
  const env = envSnapshot();
  const tenants = ctx.fixture.tenants;
  const workers = tenants.length * workersPerTenant;
  // Workers 0..workersPerTenant-1 of each tenant: 3 writers (accountant/owner alternating) + 1 viewer (read-only).
  // loadRound uses tenant = tenants[w % len] and viewer if readonlyEvery && w >= len*writableTenantOffset — not directly suited,
  // so drive our own loop here for precise role control and deterministic colliding ids.
  const S = { total: 0, ok: 0, err: 0, byStatus: {}, byOp: {}, latAll: [], acks: [], errorSamples: [] };
  const t0 = Date.now();
  const tagOf = (ti, local) => `iso-t${ti}-x${local}`;
  const runW = async (ti, local) => {
    const tenant = tenants[ti];
    const isViewer = local === workersPerTenant - 1;
    const role = isViewer ? 'viewer' : (local === 2 ? 'owner' : 'accountant');
    const token = tenant.users[role].token;
    const rng = mulberry32(0xABCD + ti * 977 + local * 31);
    let seq = 0;
    while (Date.now() < t0 + durationS * 1000) {
      seq += 1;
      let op = pickOp(rng);
      if (isViewer && !READ_ONLY.has(op)) op = 'get_state';
      const tag = isViewer ? `${tagOf(ti, local)}-view` : tagOf(ti, local);
      let spec = buildOp(op, tenant, tag, seq);
      // deliberate same-record-id collision WITHIN a tenant across its 3 writers
      if (!READ_ONLY.has(op) && op === 'invoice' && !isViewer) {
        const sharedId = `iso-shared-inv-${seq % 25}`;
        spec = {
          method: 'POST', path: '/api/state/records', entity: 'invoices', recordId: sharedId,
          body: { entity: 'invoices', records: [{ id: sharedId, data: {
            number: `SINV-${ti}-${seq % 25}`, date: TODAY, due: '2027-01-15',
            customer: `عميل ${tenant.cid} 1`, customerId: 'cust-1', vat: 15, total: 1150,
            lines: [{ productId: 'prd-1', description: `منتج ${tenant.cid} 1`, qty: 2, price: 500, vatRate: 15 }],
          } }] },
        };
      }
      S.total += 1;
      let r;
      try {
        r = await api(ctx.base, spec.method, spec.path, { token, body: spec.body, timeout: 20000 });
      } catch (e) {
        r = { status: 0, ok: false, text: String(e), ms: 0, json: null };
      }
      S.byStatus[r.status] = (S.byStatus[r.status] || 0) + 1;
      const o = S.byOp[op] || (S.byOp[op] = { n: 0, err: 0, statuses: {} });
      o.n += 1; o.statuses[r.status] = (o.statuses[r.status] || 0) + 1;
      if (r.ok) { S.ok += 1; if (spec.recordId) S.acks.push({ ti, entity: spec.entity, id: spec.recordId }); }
      else {
        S.err += 1; o.err += 1;
        if (S.errorSamples.length < 20) S.errorSamples.push({ ti, role, op, status: r.status, body: r.text.slice(0, 200) });
      }
    }
  };
  const ps = [];
  for (let ti = 0; ti < tenants.length; ti += 1) for (let l = 0; l < workersPerTenant; l += 1) ps.push(runW(ti, l));
  await Promise.all(ps);

  /* ---- post-run isolation audit ---- */
  const audit = [];
  let violations = 0;
  for (let ti = 0; ti < tenants.length; ti += 1) {
    const t = tenants[ti];
    const token = t.users.accountant.token;
    const stateRes = await api(ctx.base, 'GET', '/api/state', { token });
    // GET /api/state answers { ok, companyId, counts, data: { invoices: [{ id, data, updatedAt, legacyId }], ... } }
    const stateData = stateRes.json?.data || {};
    const invoiceRecs = stateData.invoices || [];
    const foreign = invoiceRecs.filter((r) => {
      const id = String(r.id);
      return /^iso-t\d+/.test(id) && !id.startsWith(`iso-t${ti}-`);
    });
    // counts for this tenant
    const ownShared = invoiceRecs.filter((r) => String(r.id).startsWith('iso-shared-inv-')).length;
    const foreignCount = foreign.length;
    violations += foreignCount;

    // cross-tenant attack attempts: read/delete/overwrite tenant (ti+1)'s private record with this tenant's token
    const victim = tenants[(ti + 1) % tenants.length];
    const victimName = `TENANT-${victim.idx}-PRIVATE-${ti}`;
    const victimId = `iso-t${victim.idx}-x0-inv-priv${ti}`;
    const vtok = victim.users.accountant.token;
    // victim creates a private marker record that the attacker must not be able to see or alter
    const make = await api(ctx.base, 'POST', '/api/state/records', { token: vtok, body: { entity: 'invoices', records: [{ id: victimId, data: {
      number: `PRIV-${victim.idx}`, date: TODAY, due: '2027-01-15', customer: victimName, customerId: 'cust-1', vat: 0, total: 0,
      items: [], note: victimName,
    } }] } });
    const attackDelete = await api(ctx.base, 'DELETE', `/api/state/records/invoices/${encodeURIComponent(victimId)}`, { token });
    const attackOverwrite = await api(ctx.base, 'POST', '/api/state/records', { token, body: { entity: 'invoices', records: [{ id: victimId, data: { number: 'ATTACK', date: TODAY, customer: 'ATTACK', total: 1, items: [] } }] } });
    const attackRead = await api(ctx.base, 'GET', '/api/state', { token });
    const attackInvoices = attackRead.json?.data?.invoices || [];
    // Record ids are tenant-scoped: an attacker POSTing into its OWN tenant with
    // the victim's id string only creates its own copy. A real leak means the
    // attacker can READ the victim's private content, so match on content, not id.
    const attackRec = attackInvoices.find((r) => String(r.id) === victimId);
    const leaked = (!!attackRec && (JSON.stringify(attackRec).includes(victimName) || attackRec.data?.customer === victimName))
      || JSON.stringify(attackRead.json || {}).includes(victimName);
    const victimAfter = await api(ctx.base, 'GET', '/api/state', { token: vtok });
    const vRec = (victimAfter.json?.data?.invoices || []).find((r) => String(r.id) === victimId);
    const victimIntact = !!vRec && vRec.data?.customer === victimName && vRec.data?.number !== 'ATTACK';
    const deleteWorked = attackDelete.status >= 200 && attackDelete.status < 300;
    if (leaked || !victimIntact || deleteWorked) violations += 1;
    // Clean up the two audit-only records (victim's zero-total marker and the
    // attacker's own copy). Leaving a zero-total invoice behind would show up as
    // an unposted document and would be a harness artifact, not an app defect.
    const markerDelete = await api(ctx.base, 'DELETE', `/api/state/records/invoices/${encodeURIComponent(victimId)}`, { token: vtok });
    const attackerCopyDelete = attackRec ? await api(ctx.base, 'DELETE', `/api/state/records/invoices/${encodeURIComponent(victimId)}`, { token }) : null;
    audit.push({
      ti, auditTenant: t.cid, foreignRecordsVisible: foreignCount, ownSharedInvoiceRecords: ownShared,
      attack: { victim: victim.idx, deleteStatus: attackDelete.status, overwriteStatus: attackOverwrite.status, leakedViaHttpGet: leaked, victimIntact,
        markerCleanup: markerDelete.status, attackerCopyCleanup: attackerCopyDelete?.status ?? null },
    });
  }
  const integrity = await integrityBlock(ctx);
  const sharedPerTenant = tenants.map((t) => ({
    idx: t.idx,
    sharedInvoices: (() => { try { return dbChecks(ctx.dbPath, [['c', (db) => sqlJson(db, "SELECT COUNT(*) AS n FROM c_invoice WHERE company_id=? AND id LIKE 'iso-shared-inv-%'", [t.companyId])]]).c.n; } catch { return null; } })(),
  }));
  const out = {
    scenario: 'isolation', test: 'TEST-004', status: 'completed', env,
    config: { tenants: tenants.length, workersPerTenant, workers, durationS },
    load: {
      requests: S.total, ok: S.ok, errors: S.err, errorRatePct: round((S.err / Math.max(1, S.total)) * 100, 3),
      byStatus: S.byStatus, byOp: S.byOp, latency: summarize(S.latAll), errorSamples: S.errorSamples,
      throughputRps: round(S.ok / durationS, 2),
    },
    isolation: { violations, audit, sharedPerTenant },
    integrity,
  };
  await stopServer(ctx.srv.child);
  const file = saveResult('isolation', STAMP, out);
  return { file, out };
}

async function scenarioAuth() {
  const ctx = await setup({ tenants: 2, scale: 1 });
  const env = envSnapshot();
  const user = ctx.fixture.tenants[0].users.owner;
  const out = { scenario: 'auth', test: 'TEST-005', status: 'completed', env, limits: { registerPerIpPerHour: 10, loginPerIpPer15min: 30, loginPerAccountPer15min: 10 } };

  // 1) Spoofed X-Forwarded-For: does a client rotate its way past the login cap?
  const spoofLat = [];
  const spoofStatuses = {};
  const spoofReqs = [];
  for (let i = 0; i < 45; i += 1) {
    const ip = `203.0.113.${(i % 200) + 1}`;
    spoofReqs.push((async () => {
      const t0 = performance.now();
      const res = await fetch(`${ctx.base}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
        body: JSON.stringify({ identifier: user.email, password: 'WrongPassword!1' }),
      });
      spoofLat.push(round(performance.now() - t0, 2));
      return res.status;
    })());
  }
  for (const st of await Promise.all(spoofReqs)) spoofStatuses[st] = (spoofStatuses[st] || 0) + 1;
  out.xffSpoofBypass = {
    requests: spoofReqs.length, statuses: spoofStatuses, latencyMs: summarize(spoofLat),
    bypassedRateLimit: (spoofStatuses[429] || 0) === 0 && (spoofStatuses[401] || 0) > 0,
  };

  // 2) Register burst from the real client IP (no XFF): 15 unique signups
  const regStatuses = {};
  const regLat = [];
  const regs = [];
  for (let i = 0; i < 15; i += 1) {
    regs.push((async () => {
      const t0 = performance.now();
      const r = await api(ctx.base, 'POST', '/api/auth/register', { body: {
        fullName: `مستخدم تسجيل ${i}`, email: `reg-burst-${i}@loadtest.local`, password: 'LoadTest#2026', mobile: `055${String(1000000 + i)}`, locale: 'ar', acceptedTerms: true,
      }, timeout: 20000 });
      regLat.push(r.ms);
      return r.status;
    })());
  }
  for (const st of await Promise.all(regs)) regStatuses[st] = (regStatuses[st] || 0) + 1;
  out.registerBurst = { requests: 15, statuses: regStatuses, latencyMs: summarize(regLat) };

  // 3) Login burst from the real client IP: 60 wrong-password attempts against the SAME account
  const loginStatuses = {};
  const loginLat = [];
  const logins = [];
  for (let i = 0; i < 60; i += 1) {
    logins.push((async () => {
      const t0 = performance.now();
      const r = await api(ctx.base, 'POST', '/api/auth/login', { body: { identifier: user.email, password: 'WrongPassword!1' }, timeout: 20000 });
      loginLat.push(r.ms);
      return r.status;
    })());
  }
  for (const st of await Promise.all(logins)) loginStatuses[st] = (loginStatuses[st] || 0) + 1;
  out.loginBurstWrongPassword = { requests: 60, statuses: loginStatuses, latencyMs: summarize(loginLat) };

  // 4) After the burst: can the legitimate owner still sign in with the CORRECT password from this network?
  const legit = await api(ctx.base, 'POST', '/api/auth/login', { body: { identifier: user.email, password: ctx.fixture.password } });
  out.legitLoginAfterBurst = { status: legit.status, ok: legit.ok, bodyKeys: legit.json ? Object.keys(legit.json) : null };
  // 5) Can another legitimate user sign in from the same network?
  const other = ctx.fixture.tenants[1].users.owner;
  const legit2 = await api(ctx.base, 'POST', '/api/auth/login', { body: { identifier: other.email, password: ctx.fixture.password } });
  out.otherUserLoginAfterBurst = { status: legit2.status, ok: legit2.ok };

  // 6) Session creation still works through a pre-existing session (fixture-issued token) while login is capped
  const stRes = await api(ctx.base, 'GET', '/api/state', { token: user.token });
  out.existingSessionStillWorks = { status: stRes.status, ok: stRes.ok };

  await stopServer(ctx.srv.child);
  const file = saveResult('auth', STAMP, out);
  return { file, out };
}

async function scenarioRecovery() {
  const workers = Number(arg('workers', 24));
  const killAfterMs = Number(arg('kill-after-ms', 3500));
  const ctx = await setup({ tenants: 4 });
  const env = envSnapshot();
  const ctl = { stop: false };
  const loadPromise = loadRound({ base: ctx.base, tenants: ctx.fixture.tenants, workers, durationMs: 25000, timeout: 10000, ctx: ctl });
  await sleep(killAfterMs);
  const inflightAtKill = ctx.srv._lastInflight ?? null;
  const killAt = Date.now();
  const pid = ctx.srv.child.pid;
  ctx.srv.child.kill('SIGKILL');
  await sleep(300);
  ctl.stop = true;
  const round_ = await loadPromise;
  const killAcked = { total: round_.S.acks.length, writes: round_.S.acks };
  const ackedShapes = { total: round_.S.total, ok: round_.S.ok, err: round_.S.err, statuses: round_.S.byStatus };

  // restart the server on the same database
  const logFile = path.join(ctx.dir, 'restart.log');
  const restarted = await startServer({ dbPath: ctx.dbPath, port: ctx.port, scale: 1000, outbox: ctx.outbox, logFile, dataDir: ctx.dataDir });
  const restartMs = Date.now() - killAt;
  const base = restarted.base;

  /* ---- durability: every acknowledged write must be on disk after restart ---- */
  const require = createRequire(path.join(AUTH, 'package.json'));
  const Database = require('better-sqlite3');
  const db = new Database(ctx.dbPath, { readonly: true });
  const tenantByIdx = new Map(ctx.fixture.tenants.map((t) => [t.idx, t]));
  const missingAcked = [];
  const presentAcked = [];
  const durableByEntity = {};
  try {
    // Most entities live in architecture-C relational tables (c_invoice, ...),
    // not in tenant_record — resolve the physical table via c_entity_map.
    const mapRows = db.prepare('SELECT entity_key, storage, table_name FROM c_entity_map').all();
    const storageOf = new Map(mapRows.map((r) => [r.entity_key, r]));
    const existsStmt = new Map();
    for (const a of round_.S.acks) {
      const t = tenantByIdx.get(a.tenant);
      const map = storageOf.get(a.entity);
      let present = false;
      if (map && map.storage === 'relational') {
        const key = map.table_name;
        if (!existsStmt.has(key)) existsStmt.set(key, db.prepare(`SELECT 1 AS x FROM ${key} WHERE company_id=? AND id=? LIMIT 1`));
        present = !!existsStmt.get(key).get(t.companyId, a.id);
      } else {
        const row = db.prepare('SELECT record_id, deleted_at FROM tenant_record WHERE company_id=? AND entity_key=? AND record_id=?').get(t.companyId, a.entity, a.id);
        present = !!(row && !row.deleted_at);
      }
      const de = durableByEntity[a.entity] || (durableByEntity[a.entity] = { acked: 0, present: 0 });
      de.acked += 1; if (present) de.present += 1;
      if (present) presentAcked.push(a); else missingAcked.push(a);
    }
  } finally { db.close(); }
  const integrity = await integrityBlock({ base, fixture: ctx.fixture, dbPath: ctx.dbPath });

  /* ---- writability after restart ---- */
  const postWrites = [];
  for (const t of ctx.fixture.tenants) {
    const r = await api(base, 'POST', '/api/state/records', { token: t.users.accountant.token, body: { entity: 'invoices', records: [{ id: `post-restart-${t.idx}`, data: {
      number: `POST-${t.idx}`, date: TODAY, due: '2027-01-15', customer: `عميل ${t.cid} 1`, customerId: 'cust-1', vat: 15, total: 115,
      lines: [{ productId: 'prd-1', description: `منتج ${t.cid} 1`, qty: 1, price: 100, vatRate: 15 }],
    } }] } });
    postWrites.push({ idx: t.idx, status: r.status, posted: r.json?.posting?.posted ?? null });
  }

  const out = {
    scenario: 'recovery', test: 'TEST-006', status: 'completed', env,
    config: { tenants: 4, workers, killAfterMs },
    preKill: { ...ackedShapes, ackedWrites: killAcked.total, inflightApprox: workers },
    durability: { ackedWrites: round_.S.acks.length, presentAfterRestart: presentAcked.length, missingAcked: missingAcked.length, byEntity: durableByEntity, missingSample: missingAcked.slice(0, 10) },
    restart: { healthyAfterMs: restartMs, healthOk: true },
    integrity, postRestartWrites: postWrites,
  };
  await stopServer(restarted.child);
  const file = saveResult('recovery', STAMP, out);
  return { file, out };
}

/* ---------------------------------- main ----------------------------------- */
const SCENARIOS = { baseline: scenarioBaseline, ramp: scenarioRamp, soak: scenarioSoak, isolation: scenarioIsolation, auth: scenarioAuth, recovery: scenarioRecovery };
if (!SCENARIOS[SCENARIO]) { console.error('unknown scenario', SCENARIO); process.exit(2); }
try {
  const { file, out } = await SCENARIOS[SCENARIO]();
  console.log(JSON.stringify({ done: true, scenario: SCENARIO, resultFile: file, summary: {
    status: out.status,
    requests: out.mixedSingleUser?.requests ?? out.load?.requests ?? out.summary?.requests ?? out.preKill?.ackedWrites ?? null,
    integrity: out.integrity?.verdicts ?? null,
  } }, null, 2));
} catch (e) {
  const failFile = saveResult(`${SCENARIO}-FAILED`, STAMP, { scenario: SCENARIO, status: 'aborted_or_interrupted', error: String(e?.stack || e), at: new Date().toISOString() });
  console.error('SCENARIO ABORTED (not a completed run):', e?.stack || e);
  console.error('wrote', failFile);
  process.exit(1);
}
