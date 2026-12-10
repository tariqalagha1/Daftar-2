/**
 * Phase I — performance and reliability measurement for the Daftar 2 backend.
 *
 *   node bench/perf.mjs [--invoices 1500] [--read-iterations 60] [--soak-requests 2000]
 *
 * Boots a real server on a throwaway SQLite database, seeds it through the public
 * HTTP API (so every row passes validation, exactly like a customer import), then
 * measures three things separately:
 *
 *   1. latency   — sequential p50/p95/p99/max per route, no concurrency
 *   2. throughput — fixed worker pool hammering a read mix
 *   3. reliability — a soak with a data-integrity check at the end and RSS growth
 *
 * Numbers are written to bench/results/perf-<stamp>.json so the report quotes real
 * output rather than a remembered figure. The server is killed on the way out.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const { freePort, acquireLock } = await import('../test/_ports.mjs');

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? Number(process.argv[i + 1]) : dflt;
};
const INVOICES = arg('invoices', 1500);
const READ_ITER = arg('read-iterations', 60);
const SOAK = arg('soak-requests', 2000);
const WORKERS = arg('workers', 8);

const PORT = await freePort(Number(process.env.TEST_PORT || 8841));
acquireLock('perf');
const BASE = `http://127.0.0.1:${PORT}`;
const SQLITE = path.join(root, 'data', 'perf.sqlite');
const OUTBOX = path.join(root, 'data', 'outbox-perf');
fs.rmSync(SQLITE, { force: true });
fs.rmSync(`${SQLITE}-wal`, { force: true });
fs.rmSync(`${SQLITE}-shm`, { force: true });
fs.rmSync(OUTBOX, { recursive: true, force: true });

let failures = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? ` — ${detail}` : ''}`);
  return ok;
};

async function api(method, url, { token, body, raw = false } = {}) {
  const headers = { ...(body ? { 'content-type': 'application/json' } : {}) };
  if (token) headers.authorization = `Bearer ${token}`;
  const t0 = process.hrtime.bigint();
  // Undici reuses sockets, and this harness sits idle for seconds while the seed
  // and import run; the server's keep-alive then closes a pooled socket and the
  // next fetch dies with ECONNRESET. Retry an idempotent request once on a fresh
  // connection before treating it as a real failure.
  let res;
  try {
    res = await fetch(BASE + url, {
      method, headers, body: body ? JSON.stringify(body) : undefined, redirect: 'manual',
    });
  } catch (err) {
    const retryable = method === 'GET' && (err?.cause?.code === 'ECONNRESET' || err?.cause?.code === 'UND_ERR_SOCKET');
    if (!retryable) throw err;
    res = await fetch(BASE + url, {
      method, headers: { ...headers, connection: 'close' }, redirect: 'manual',
    });
  }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  if (raw) return { status: res.status, ms, res };
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, ms, json, text };
}

const child = spawn(process.execPath, [path.join(root, 'src', 'server.js')], {
  cwd: root,
  env: {
    ...process.env, PORT: String(PORT), DAFTAR_DB: 'sqlite', DAFTAR_SQLITE_PATH: SQLITE,
    OUTBOX_DIR: OUTBOX, APP_URL: BASE, API_URL: BASE, NODE_ENV: 'test',
    RATE_LIMIT_SCALE: '200', DAFTAR_BACKUP_SCHEDULER: '0',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
const log = [];
child.stdout.on('data', (d) => log.push(`out ${d}`));
child.stderr.on('data', (d) => log.push(`err ${d}`));
child.on('exit', (code, sig) => { if (code !== null) log.push(`exit code=${code} signal=${sig}\n`); });
child.on('error', (e) => log.push(`spawn error ${e.message}\n`));
const kill = () => { try { child.kill('SIGKILL'); } catch { /* gone */ } };
process.on('exit', kill);
process.on('SIGINT', () => { kill(); process.exit(130); });

const rssMb = () => {
  try {
    return Number(execSync(`ps -o rss= -p ${child.pid}`, { encoding: 'utf8' }).trim()) / 1024;
  } catch { return NaN; }
};

const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];

async function waitHealthy() {
  for (let i = 0; i < 120; i += 1) {
    try {
      const r = await fetch(`${BASE}/api/health`).catch(() => null);
      if (r && r.ok) return true;
    } catch { /* booting */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

function latestMailToken(email) {
  try {
    const dir = fs.readdirSync(OUTBOX);
    for (const f of dir) {
      const body = fs.readFileSync(path.join(OUTBOX, f), 'utf8');
      if (!body.includes(email)) continue;
      const m = /(?:\?|&)token=([A-Za-z0-9_-]{10,})/.exec(body);
      if (m) return m[1];
    }
  } catch { /* outbox not written yet */ }
  return null;
}

const results = { startedAt: new Date().toISOString(), host: process.env.HOSTNAME || 'local',
  node: process.version, seed: { invoices: INVOICES, customers: 400 }, phases: {} };

try {
  if (!(await waitHealthy())) throw new Error(`server did not become healthy: ${log.slice(-5).join('')}`);

  // ---------------------------------------------------------------- identity
  const email = `perf.${Date.now()}@daftar-test.local`;
  const password = 'Daftar!2026';
  const reg = await api('POST', '/api/auth/register', { body: { fullName: 'Perf Owner', email, password, locale: 'ar' } });
  check('register', reg.status === 200 || reg.status === 201, `${reg.status} ${reg.text?.slice(0, 160)}`);
  let vt = null;
  for (let i = 0; i < 60 && !vt; i += 1) { vt = latestMailToken(email); if (!vt) await new Promise((r) => setTimeout(r, 100)); }
  check('verification token delivered', Boolean(vt));
  await api('POST', '/api/auth/verify', { body: { token: vt } });
  const login = await api('POST', '/api/auth/login', { body: { email, password } });
  const token = login.json?.token;
  check('login', login.status === 200 && Boolean(token), `${login.status}`);
  const co = await api('POST', '/api/companies', { token, body: { name: 'شركة الأداء', locale: 'ar', currency: 'SAR' } });
  const companyId = co.json?.company?.id || co.json?.id || co.json?.companyId;
  check('company created', Boolean(companyId), `${co.status} ${co.text?.slice(0, 160)}`);

  // ------------------------------------------------------------------- seed
  const invoices = [];
  for (let i = 0; i < INVOICES; i += 1) {
    const n = i + 1;
    const total = (100 + (n % 900)).toFixed(2);
    invoices.push({
      id: `inv-${n}`,
      data: {
        number: `INV-${String(n).padStart(5, '0')}`, date: `2026-${String((n % 12) + 1).padStart(2, '0')}-15`,
        customer: `عميل رقم ${n % 400}`, total, status: n % 5 === 0 ? 'معتمدة' : 'مسودة',
        lines: [{ description: 'بند', quantity: 1, unitPrice: total, total }],
      },
    });
  }
  const customers = Array.from({ length: 400 }, (_, i) => ({
    id: `cus-${i + 1}`,
    data: { name: `عميل رقم ${i}`, phone: `5550000${i}`, balanceCents: (i + 1) * 100, city: 'الرياض' },
  }));
  const seedT0 = Date.now();
  const imp = await api('POST', '/api/state/import', { token, body: { companyId, merge: true, data: { customers, invoices } } });
  const seedMs = Date.now() - seedT0;
  const savedInvoices = imp.json?.entities?.invoices ?? null;
  const savedCustomers = imp.json?.entities?.customers ?? null;
  check('seed imported every row', imp.status === 200 && savedInvoices === INVOICES && savedCustomers === 400,
    `${imp.status} invoices=${savedInvoices} customers=${savedCustomers} ${imp.text?.slice(0, 200)}`);
  results.phases.seed = {
    ms: seedMs, rows: INVOICES + 400, rowsPerSecond: Math.round(((INVOICES + 400) / seedMs) * 1000),
    invoices: savedInvoices, customers: savedCustomers, quarantined: imp.json?.quarantined?.length ?? 0,
  };

  // ---------------------------------------------------------------- latency
  const reads = [
    ['state', () => api('GET', '/api/state', { token })],
    ['reports-index', () => api('GET', '/api/reports', { token })],
    ['vat-return', () => api('GET', '/api/reports/vat/return', { token })],
    ['trial-balance-csv', () => api('GET', '/api/reports/trial-balance.csv', { token })],
    ['reconcile', () => api('GET', '/api/state/reconcile', { token })],
    ['export', () => api('GET', '/api/state/export', { token })],
  ];
  const writes = [['record-write', (i) => api('POST', '/api/state/records', {
    token,
    body: { entity: 'invoices', records: [{ id: `w-${i}`, data: { number: `W-${i}`, date: '2026-03-01', customer: 'عميل كتابة', total: '50.00', status: 'مسودة' } }] },
  })]];
  const latency = {};
  for (const [name, fn] of [...reads, ...writes]) {
    const samples = [];
    for (let i = 0; i < 5; i += 1) await fn(i);            // warm-up, not measured
    for (let i = 0; i < READ_ITER; i += 1) {
      const r = await fn(i);
      if (r.status >= 400) { check(`${name} stays 2xx`, false, `status ${r.status} ${(r.text || '').slice(0, 300)}`); break; }
      samples.push(r.ms);
    }
    samples.sort((a, b) => a - b);
    latency[name] = {
      n: samples.length, p50: +pct(samples, 50).toFixed(1), p95: +pct(samples, 95).toFixed(1),
      p99: +pct(samples, 99).toFixed(1), max: +samples[samples.length - 1].toFixed(1),
    };
  }
  results.phases.latency = { iterationsPerRoute: READ_ITER, ms: latency };

  // ------------------------------------------------------------- throughput
  const mix = [() => api('GET', '/api/state', { token }), () => api('GET', '/api/reports', { token }),
    () => api('GET', '/api/reports/vat/return', { token }), () => api('GET', '/api/state/reconcile', { token })];
  const perWorker = Math.max(10, Math.floor(600 / WORKERS));
  const t0 = Date.now();
  const burst = await Promise.all(Array.from({ length: WORKERS }, async (_, w) => {
    const out = [];
    for (let i = 0; i < perWorker; i += 1) out.push(await mix[(w + i) % mix.length]());
    return out;
  }));
  const burstMs = Date.now() - t0;
  const flat = burst.flat();
  const bad = flat.filter((r) => r.status !== 200);
  check(`${WORKERS} concurrent readers, all 2xx`, bad.length === 0, bad.slice(0, 3).map((r) => r.status).join(','));
  const lat = flat.map((r) => r.ms).sort((a, b) => a - b);
  results.phases.throughput = {
    workers: WORKERS, requests: flat.length, wallMs: burstMs,
    requestsPerSecond: +((flat.length / burstMs) * 1000).toFixed(1),
    p50: +pct(lat, 50).toFixed(1), p95: +pct(lat, 95).toFixed(1), errors: bad.length,
  };

  // ------------------------------------------------------------ reliability
  // Reads and the write probe run between seeding and here, so take the expected
  // count from the live database instead of assuming the seed size.
  const preSoak = await api('GET', '/api/state', { token });
  const expectedInvoices = Array.isArray(preSoak.json?.data?.invoices) ? preSoak.json.data.invoices.length : null;
  const rssStart = rssMb();
  const soakT0 = Date.now();
  let soakErrors = 0;
  let soakMax = 0;
  const rounds = Math.ceil(SOAK / 100);
  for (let r = 0; r < rounds; r += 1) {
    const batch = await Promise.all(Array.from({ length: 100 }, (_, i) => mix[(r + i) % mix.length]()));
    for (const res of batch) { if (res.status !== 200) soakErrors += 1; soakMax = Math.max(soakMax, res.ms); }
  }
  const soakMs = Date.now() - soakT0;
  const rssEnd = rssMb();
  const state = await api('GET', '/api/state', { token });
  const invoicesAfter = Array.isArray(state.json?.data?.invoices) ? state.json.data.invoices.length : null;
  const ids = new Set((state.json?.data?.invoices || []).map((x) => x.id));
  const recon = await api('GET', '/api/state/reconcile', { token });
  const balanced = recon.json?.balanced ?? recon.json?.ok ?? null;
  check('soak returned no 5xx', soakErrors === 0, `${soakErrors} failures`);
  check('no record lost or duplicated by reads',
    invoicesAfter === expectedInvoices && ids.size === invoicesAfter && invoicesAfter >= INVOICES,
    `count=${invoicesAfter} expected=${expectedInvoices} unique=${ids.size}`);
  check('ledger still reconciles', balanced !== false, JSON.stringify(recon.json).slice(0, 160));
  check('resident memory growth under 100 MB', !(rssEnd - rssStart > 100), `${rssStart.toFixed(0)} -> ${rssEnd.toFixed(0)} MB`);
  results.phases.reliability = {
    requests: rounds * 100, wallMs: soakMs, errors: soakErrors,
    requestsPerSecond: +(((rounds * 100) / soakMs) * 1000).toFixed(1), slowestMs: +soakMax.toFixed(1),
    rssStartMb: +rssStart.toFixed(0), rssEndMb: +rssEnd.toFixed(0),
    invoicesAfter, uniqueIds: ids.size, ledgerBalanced: balanced,
  };

  results.ok = failures === 0;
  results.finishedAt = new Date().toISOString();
  const dir = path.join(here, 'results');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `perf-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(file, `${JSON.stringify(results, null, 2)}\n`);

  const row = (label, o) => console.log(`  ${label.padEnd(20)} p50 ${String(o.p50).padStart(6)}  p95 ${String(o.p95).padStart(7)}  p99 ${String(o.p99).padStart(7)}  max ${String(o.max).padStart(7)} ms`);
  console.log('\n--- latency (sequential) ---');
  for (const [k, v] of Object.entries(latency)) row(k, v);
  const t = results.phases.throughput;
  console.log(`\n--- concurrency: ${t.workers} workers, ${t.requests} requests, ${t.requestsPerSecond} req/s, p95 ${t.p95} ms ---`);
  const rl = results.phases.reliability;
  console.log(`--- soak: ${rl.requests} requests in ${rl.wallMs} ms (${rl.requestsPerSecond} req/s), ${rl.errors} errors, RSS ${rl.rssStartMb} -> ${rl.rssEndMb} MB ---`);
  console.log(`--- seed: ${results.phases.seed.rows} rows in ${results.phases.seed.ms} ms (${results.phases.seed.rowsPerSecond} rows/s) ---`);
  console.log(`\n${failures === 0 ? 'PERF: PASS' : `PERF: FAIL (${failures})`} -> ${path.relative(root, file)}`);
} catch (err) {
  console.error(`PERF: ERROR — ${err.message}${err.cause ? ` (cause: ${err.cause.code || err.cause.message})` : ''}`);
  if (log.length) console.error(log.slice(-8).join(''));
  process.exitCode = 1;
} finally {
  kill();
  process.exit(process.exitCode || (failures ? 1 : 0));
}
