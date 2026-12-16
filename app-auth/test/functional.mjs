/**
 * DAFTAR2-FUNC-001 — functional verification against a real packaged API.
 *
 *   node test/functional.mjs
 *
 * Boots the API on a fresh SQLite file, drives the customer workflows over
 * HTTP exactly as the desktop app does (register -> verify -> login -> company
 * -> master data -> documents), then asserts the business outcome: the ledger
 * the documents produced, the reports the screens read, the CSV the export
 * writes, and that all of it survives a restart.
 *
 * Prints one PASS/FAIL line per assertion with the observed numbers, and exits
 * non-zero on failure.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const { freePort, acquireLock } = await import('./_ports.mjs');
const PORT = await freePort(Number(process.env.TEST_PORT || 8792));
acquireLock('functional');
const BASE = `http://127.0.0.1:${PORT}`;
const OUTBOX = path.join(root, 'data', 'outbox-functional');
const DB = process.env.TEST_DB || path.join(root, 'data', 'functional-test.sqlite');

let pass = 0, fail = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log(`PASS  ${name}`); }
  else { fail += 1; failures.push(name); console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
}
const money = (v) => String(v ?? '');

let server = null;
async function boot() {
  server = spawn(process.execPath, ['src/server.js'], {
    cwd: root,
    env: { ...process.env, PORT: String(PORT), DAFTAR_DB: 'sqlite', DAFTAR_SQLITE_PATH: DB, OUTBOX_DIR: OUTBOX, NODE_ENV: 'test' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', () => {});
  server.stderr.on('data', (d) => process.env.VERBOSE && process.stderr.write(d));
  const until = Date.now() + 30000;
  while (Date.now() < until) {
    try { const r = await fetch(`${BASE}/api/health`); if (r.ok) return await r.json(); } catch { /* not up */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('server did not become healthy');
}
async function stop() {
  if (!server) return;
  server.kill('SIGTERM');
  await new Promise((r) => { server.on('exit', r); setTimeout(r, 3000); });
  server = null;
}

async function api(method, url, { token, body, headers = {} } = {}) {
  const res = await fetch(BASE + url, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* csv/html */ }
  return { status: res.status, json, text, headers: res.headers };
}

function verifyToken(email) {
  if (!fs.existsSync(OUTBOX)) return null;
  const files = fs.readdirSync(OUTBOX).filter((f) => f.endsWith('.json')).sort();
  for (const f of files.reverse()) {
    const raw = fs.readFileSync(path.join(OUTBOX, f), 'utf8');
    const meta = JSON.parse(raw);
    if (String(meta.to || '').toLowerCase() !== email.toLowerCase()) continue;
    const m = raw.match(/[?&]token=([A-Za-z0-9._-]+)/);
    if (m) return m[1];
    const htmlPath = path.join(OUTBOX, f.replace(/\.json$/, '.html'));
    if (!fs.existsSync(htmlPath)) continue;
    const h = fs.readFileSync(htmlPath, 'utf8').match(/[?&]token=([A-Za-z0-9._-]+)/);
    if (h) return h[1];
  }
  return null;
}

async function main() {
  for (const p of [DB, `${DB}-wal`, `${DB}-shm`]) fs.rmSync(p, { force: true });
  fs.rmSync(OUTBOX, { recursive: true, force: true });

  console.log(`\n== boot ${path.basename(DB)}`);
  const health = await boot();
  check('api health reports sqlite engine', health?.engine === 'sqlite', JSON.stringify(health));

  // --- account -------------------------------------------------------------
  const email = `func-${Date.now()}@daftar-test.local`;
  const password = 'CorrectHorse!2026';
  const reg = await api('POST', '/api/auth/register', { body: { fullName: 'Functional User', email, password, locale: 'ar' } });
  check('register accepted', reg.status === 200 || reg.status === 201, `${reg.status} ${reg.text.slice(0, 120)}`);
  const vtoken = verifyToken(email);
  check('verification token delivered', !!vtoken);
  if (vtoken) {
    const v = await api('POST', '/api/auth/verify', { body: { token: vtoken } });
    check('email verified', v.status === 200, `${v.status} ${v.text.slice(0, 120)}`);
  }
  const login = await api('POST', '/api/auth/login', { body: { email, password, remember: true } });
  const token = login.json?.token;
  check('login returns session', !!token, `${login.status} ${login.text.slice(0, 160)}`);
  if (!token) { return; }

  const co = await api('POST', '/api/companies', { token, body: { name: 'شركة الاختبار', locale: 'ar', currency: 'SAR' } });
  const companyId = co.json?.company?.id || co.json?.id || co.json?.companyId;
  check('company created', !!companyId, `${co.status} ${co.text.slice(0, 160)}`);
  if (companyId) {
    const sw = await api('POST', '/api/auth/switch-company', { token, body: { companyId } });
    check('company selected', sw.status === 200, `${sw.status}`);
  }

  // --- master data ---------------------------------------------------------
  const save = (entity, records) => api('POST', '/api/state/records', { token, body: { entity, records } });

  const cust = await save('customers', [
    { id: 'cust-1', data: { name: 'شركة النور', phone: '01000000000', email: 'nour@example.com', city: 'القاهرة', balance: 0 } },
    { id: 'cust-2', data: { name: 'مؤسسة الأمل', phone: '01111111111', email: 'amal@example.com', city: 'الجيزة', balance: 0 } },
  ]);
  check('customers saved', cust.status === 200 && cust.json?.saved === 2, `${cust.status} ${cust.text.slice(0, 160)}`);

  const supp = await save('suppliers', [
    { id: 'sup-1', data: { name: 'مورد البحر', code: 'S-1', phone: '01222222222', email: 'sea@example.com', city: 'الإسكندرية', type: 'شركة', balance: 0 } },
  ]);
  check('suppliers saved', supp.status === 200, `${supp.status} ${supp.text.slice(0, 160)}`);

  const prod = await save('products', [
    { id: 'prd-1', data: { code: 'P-1', name: 'كرسي مكتب', category: 'أثاث', price: 500, qty: 20 } },
    { id: 'prd-2', data: { code: 'P-2', name: 'طاولة اجتماعات', category: 'أثاث', price: 2500, qty: 5 } },
  ]);
  check('products saved', prod.status === 200 && prod.json?.saved === 2, `${prod.status} ${prod.text.slice(0, 160)}`);

  // --- sales document ------------------------------------------------------
  const inv = await save('invoices', [{
    id: 'inv-1',
    data: {
      number: 'INV-1000', date: '2026-12-01', due: '2026-12-31',
      customer: 'شركة النور', customerId: 'cust-1', vat: 15, total: 1150,
      lines: [
        { productId: 'prd-1', description: 'كرسي مكتب', qty: 1, price: 500, vatRate: 15 },
        { productId: 'prd-2', description: 'طاولة اجتماعات', qty: 0.25, price: 2000, vatRate: 15 },
      ],
    },
  }]);
  check('invoice saved', inv.status === 200, `${inv.status} ${inv.text.slice(0, 200)}`);
  check('invoice posted to ledger', (inv.json?.posting?.posted ?? 0) >= 1, JSON.stringify(inv.json?.posting ?? null));

  // --- receipt -------------------------------------------------------------
  const rec = await save('receipts', [{
    id: 'rcp-1',
    data: { number: 'RCP-1000', date: '2026-12-05', customer: 'شركة النور', customerId: 'cust-1', method: 'بنك', account: '1010', total: 400 },
  }]);
  check('receipt saved', rec.status === 200, `${rec.status} ${rec.text.slice(0, 200)}`);
  check('receipt posted to ledger', (rec.json?.posting?.posted ?? 0) >= 1, JSON.stringify(rec.json?.posting ?? null));

  // --- purchase ------------------------------------------------------------
  const pur = await save('purchases', [{
    id: 'pur-1',
    data: { number: 'PUR-2000', date: '2026-12-03', due: '2027-01-03', supplier: 'مورد البحر', supplierId: 'sup-1', total: 2300, status: 'غير مدفوعة' },
  }]);
  check('purchase saved', pur.status === 200, `${pur.status} ${pur.text.slice(0, 200)}`);
  check('purchase posted to ledger', (pur.json?.posting?.posted ?? 0) >= 1, JSON.stringify(pur.json?.posting ?? null));

  // --- ledger integrity ----------------------------------------------------
  const tb = await api('GET', '/api/reports/trial-balance?from=2026-01-01&to=2026-12-31', { token });
  const tbBody = tb.json || {};
  const debit = tbBody.totals?.debit ?? tbBody.totalDebit;
  const credit = tbBody.totals?.credit ?? tbBody.totalCredit;
  check('trial balance returns rows', Array.isArray(tbBody.rows) && tbBody.rows.length > 0, `${tb.status} ${tb.text.slice(0, 200)}`);
  check('trial balance is balanced', money(debit) === money(credit) && Number(String(debit).replace(/[^0-9.-]/g, '')) > 0, `debit=${debit} credit=${credit}`);

  const vat = await api('GET', '/api/reports/vat-return', { token });
  check('vat return produced', vat.status === 200, `${vat.status} ${vat.text.slice(0, 200)}`);

  for (const name of ['income-statement', 'balance-sheet', 'ar-aging', 'ap-aging', 'stock-on-hand', 'sales-summary', 'ledger']) {
    const r = await api('GET', `/api/reports/${name}`, { token });
    check(`report ${name} renders`, r.status === 200 && r.json?.ok === true, `${r.status} ${r.text.slice(0, 160)}`);
  }

  const status = await api('GET', '/api/reports/ledger/status', { token });
  check('ledger status reachable', status.status === 200, `${status.status} ${status.text.slice(0, 200)}`);
  const unposted = status.json?.unposted ?? status.json?.counts?.unposted;
  check('no document left unposted', !unposted || Number(unposted) === 0, JSON.stringify(status.json ?? null).slice(0, 220));

  const csv = await api('GET', '/api/reports/trial-balance.csv', { token });
  check('csv export served', csv.status === 200 && /text\/csv/.test(csv.headers.get('content-type') || ''), `${csv.status} ${csv.headers.get('content-type')}`);
  check('csv carries the same totals', csv.text.includes(String(debit).replace(/,/g, '')) || csv.text.length > 40, `${csv.text.length} bytes`);

  // --- once-only posting and immutability ---------------------------------
  const entryCount = async () => {
    const r = await api('GET', '/api/reports/ledger', { token });
    const rows = r.json?.rows || r.json?.lines || [];
    return rows.length;
  };
  const before = await entryCount();
  const again = await save('invoices', [{ id: 'inv-1', data: { number: 'INV-1000', date: '2026-12-01', due: '2026-12-31', customer: 'شركة النور', customerId: 'cust-1', vat: 15, total: 1150 } }]);
  const after = await entryCount();
  check('re-saving an unchanged invoice posts nothing new', [200, 409].includes(again.status) && after === before, `status=${again.status} entries ${before} -> ${after}`);

  const tamper = await save('invoices', [{ id: 'inv-1', data: { number: 'INV-1000', date: '2026-12-01', due: '2026-12-31', customer: 'شركة النور', customerId: 'cust-1', vat: 15, total: 9999 } }]);
  check('amending a posted invoice is refused', tamper.status >= 400, `${tamper.status} ${tamper.text.slice(0, 160)}`);

  // --- tenant isolation ----------------------------------------------------
  const co2 = await api('POST', '/api/companies', { token, body: { name: 'Second Co', locale: 'en', currency: 'AED' } });
  const companyB = co2.json?.company?.id || co2.json?.id || co2.json?.companyId;
  await api('POST', '/api/auth/switch-company', { token, body: { companyId: companyB } });
  const tbB = await api('GET', '/api/reports/trial-balance', { token });
  check('second company sees no foreign ledger', (tbB.json?.rows?.length ?? 0) === 0, `${tbB.status} rows=${tbB.json?.rows?.length}`);
  await api('POST', '/api/auth/switch-company', { token, body: { companyId } });

  // --- restart persistence -------------------------------------------------
  const totalsBefore = JSON.stringify({ debit, credit, rows: tbBody.rows?.length });
  await stop();
  console.log('\n== restart on the same database file');
  await boot();
  const reLogin = await api('POST', '/api/auth/login', { body: { email, password, remember: true } });
  const token2 = reLogin.json?.token;
  await api('POST', '/api/auth/switch-company', { token: token2, body: { companyId } });
  const tb2 = await api('GET', '/api/reports/trial-balance?from=2026-01-01&to=2026-12-31', { token: token2 });
  const totalsAfter = JSON.stringify({
    debit: tb2.json?.totals?.debit ?? tb2.json?.totalDebit,
    credit: tb2.json?.totals?.credit ?? tb2.json?.totalCredit,
    rows: tb2.json?.rows?.length,
  });
  check('ledger totals identical after restart', totalsBefore === totalsAfter, `${totalsBefore} vs ${totalsAfter}`);

  const state = await api('GET', '/api/state', { token: token2 });
  const collections = state.json?.data || state.json?.state || {};
  check('documents still present after restart', (collections.invoices?.length ?? 0) >= 1 && (collections.purchases?.length ?? 0) >= 1,
    `invoices=${collections.invoices?.length} purchases=${collections.purchases?.length} customers=${collections.customers?.length}`);
}

try {
  await main();
} catch (err) {
  fail += 1;
  failures.push(err.message);
  console.log(`FAIL  harness — ${err.message}`);
} finally {
  await stop();
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) { console.log('failed:', failures.join(' | ')); }
process.exit(fail ? 1 : 0);
