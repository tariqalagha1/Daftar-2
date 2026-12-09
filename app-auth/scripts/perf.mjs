/**
 * Performance harness: same workload against the SQLite engine (Architecture C)
 * and the PostgreSQL engine, so the packaged app can be compared with the
 * protected original baseline on identical operations.
 *
 *   node scripts/perf.mjs sqlite  --db /tmp/perf.sqlite
 *   node scripts/perf.mjs postgres --url postgresql://localhost:5433/daftar2
 *
 * Prints a JSON summary and writes it to PERF_OUT (default /tmp/perf-<engine>.json).
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const engine = (process.argv[2] || 'sqlite').toLowerCase();
const PORT = Number(process.env.PERF_PORT || (engine === 'sqlite' ? 8801 : 8802));
const BASE = `http://127.0.0.1:${PORT}`;
const OUTBOX = path.join(root, 'data', `outbox-perf-${engine}`);
const DB = process.env.PERF_DB || `/tmp/d2/perf-${engine}.sqlite`;
const URL_ARG = process.env.PERF_URL || 'postgresql://localhost:5433/daftar2';

function quantiles(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const at = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return { n: s.length, p50: +at(0.5).toFixed(2), p95: +at(0.95).toFixed(2), max: +s[s.length - 1].toFixed(2), mean: +(s.reduce((a, b) => a + b, 0) / s.length).toFixed(2) };
}

async function api(method, url, { token, body } = {}) {
  const res = await fetch(BASE + url, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, json, text };
}

async function waitForHealth(ms = 30000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try { const r = await fetch(`${BASE}/api/health`); if (r.ok) return await r.json(); } catch { /* booting */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('server did not become healthy');
}

function latestMail(fragment) {
  if (!fs.existsSync(OUTBOX)) return null;
  const files = fs.readdirSync(OUTBOX).filter((f) => f.endsWith('.json')).sort();
  for (let i = files.length - 1; i >= 0; i -= 1) {
    const meta = JSON.parse(fs.readFileSync(path.join(OUTBOX, files[i]), 'utf8'));
    if (String(meta.to || '').includes(fragment)) return meta;
  }
  return null;
}

const env = { ...process.env, PORT: String(PORT), OUTBOX_DIR: OUTBOX, APP_URL: BASE, API_URL: BASE, NODE_ENV: 'test', RATE_LIMIT_SCALE: '1000', DAFTAR_DB: engine };
if (engine === 'sqlite') env.DAFTAR_SQLITE_PATH = DB; else env.DATABASE_URL = URL_ARG;

const SRVLOG = `/tmp/d2/perf-${engine}-server.log`;
fs.writeFileSync(SRVLOG, '');
const child = spawn(process.execPath, [path.join(root, 'src', 'server.js')], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
child.stdout.on('data', (b) => fs.appendFileSync(SRVLOG, b));
child.stderr.on('data', (b) => fs.appendFileSync(SRVLOG, b));
child.stdout.on('data', () => {});
child.stderr.on('data', () => {});

try {
  fs.rmSync(OUTBOX, { recursive: true, force: true });
  await waitForHealth();

  const email = `perf.${engine}.${Date.now()}@daftar-test.local`;
  const password = 'Daftar!2026';
  await api('POST', '/api/auth/register', { body: { fullName: 'Perf Runner', email, password, locale: 'en' } });
  const mail = latestMail(email.split('@')[0]);
  const verifyToken = new URL(mail?.vars?.url || mail?.meta?.url || '').searchParams.get('token');
  await api('POST', '/api/auth/verify', { body: { token: verifyToken } });
  const login = await api('POST', '/api/auth/login', { body: { email, password } });
  const token = login.json?.token;
  if (!token) throw new Error(`login failed: ${login.status} ${login.text.slice(0, 200)}`);

  const company = await api('POST', '/api/companies', { token, body: { name: 'Perf Co', locale: 'en', currency: 'SAR' } });
  const companyId = company.json?.company?.id || company.json?.id;
  if (!companyId) throw new Error(`company create failed: ${company.status} ${company.text.slice(0, 200)}`);
  await api('POST', '/api/auth/switch-company', { token, body: { companyId } });

  const results = { engine, port: PORT, db: engine === 'sqlite' ? DB : URL_ARG, measuredAt: new Date().toISOString() };

  // 1. Bulk write: 500 invoices in batches of 50.
  const invoiceWrites = [];
  const invoiceTotals = [];
  for (let b = 0; b < 10; b += 1) {
    const records = Array.from({ length: 50 }, (_, i) => {
      const n = b * 50 + i;
      return { id: `perf-inv-${n}`, data: { number: `P-${n}`, customer: 'Perf Customer', date: '2026-01-01', total: 115 * (n + 1), status: 'posted' } };
    });
    const t0 = performance.now();
    const r = await api('POST', '/api/state/records', { token, body: { entity: 'invoices', records } });
    invoiceWrites.push(performance.now() - t0);
    if (r.status >= 300) throw new Error(`invoice batch failed ${r.status} ${r.text.slice(0, 200)}`);
    invoiceTotals.push(r.status);
  }
  results.write500Invoices = { batches: quantiles(invoiceWrites), perRecordMs: +(invoiceWrites.reduce((a, b) => a + b, 0) / 500).toFixed(3) };

  // 2. Full snapshot reads.
  const reads = [];
  for (let i = 0; i < 30; i += 1) {
    const t0 = performance.now();
    const r = await api('GET', '/api/state', { token });
    reads.push(performance.now() - t0);
    if (r.status !== 200) throw new Error(`state read failed ${r.status}`);
  }
  const last = await api('GET', '/api/state', { token });
  results.readSnapshot30 = { ...quantiles(reads), records: Object.values(last.json?.state || last.json || {}).reduce((a, v) => a + (Array.isArray(v) ? v.length : 0), 0) };

  // 3. Single-record upserts.
  const single = [];
  for (let i = 0; i < 100; i += 1) {
    const t0 = performance.now();
    const r = await api('POST', '/api/state/records', { token, body: { entity: 'invoices', records: [{ id: `perf-single-${i}`, data: { number: `S-${i}`, total: 1000 + i } }] } });
    single.push(performance.now() - t0);
    if (r.status >= 300) throw new Error(`single upsert failed ${r.status}`);
  }
  results.upsert100 = quantiles(single);

  // 4. Journal posting: 100 balanced two-line entries.
  const journal = [];
  for (let i = 0; i < 100; i += 1) {
    const t0 = performance.now();
    const r = await api('POST', '/api/state/records', {
      token,
      body: {
        entity: 'Journal-Entry-Lines',
        records: [
          { id: `jv-${i}-d`, data: { number: `JV-${i}`, account: '1100', debit: 250, credit: 0, status: 'posted' } },
          { id: `jv-${i}-c`, data: { number: `JV-${i}`, account: '4100', debit: 0, credit: 250, status: 'posted' } },
        ],
      },
    });
    journal.push(performance.now() - t0);
    if (r.status >= 300) throw new Error(`journal post failed ${r.status} ${r.text.slice(0, 200)}`);
  }
  results.post100Journals = quantiles(journal);

  // 5. Health probe latency.
  const health = [];
  for (let i = 0; i < 20; i += 1) {
    const t0 = performance.now();
    await fetch(`${BASE}/api/health`);
    health.push(performance.now() - t0);
  }
  results.health20 = quantiles(health);

  const out = process.env.PERF_OUT || `/tmp/d2/perf-${engine}.json`;
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results, null, 2));
  console.log(`written ${out}`);
} finally {
  child.kill('SIGTERM');
  setTimeout(() => process.exit(0), 500).unref();
}
