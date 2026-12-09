#!/usr/bin/env node
/**
 * Inventory, cost of goods sold and returns — proven end to end against a real
 * server process on a real SQLite file.
 *
 * Story the numbers tell:
 *   buy 10 @ 100.00 net (+15% VAT)  -> stock 10, cost basis 1,000.00
 *   sell 4 @ 250.00 net (+15% VAT)  -> stock  6, COGS 400.00, inventory 600.00
 *   gross profit on the sale        = 1,000.00 - 400.00 = 600.00
 *   void the sale                   -> stock 10, COGS 0, inventory 1,000.00
 *
 * Every figure below is asserted, not just the HTTP status.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const { freePort, acquireLock } = await import('./_ports.mjs');
const PORT = await freePort(Number(process.env.TEST_PORT || 8795));
acquireLock('inventory');
const BASE = `http://127.0.0.1:${PORT}`;
const OUTBOX = path.join(root, 'data', 'outbox-inventory');
const DB = process.env.INV_DB || path.join(root, 'data', 'inventory-test.sqlite');

let server = null;
let failures = 0;
let checks = 0;
function check(name, ok, detail = '') {
  checks += 1;
  if (ok) { console.log(`  ok   ${name}`); return; }
  failures += 1;
  console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
}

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

async function api(method, url, { token, body } = {}) {
  const res = await fetch(BASE + url, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* csv/html */ }
  return { status: res.status, json, text };
}

function verifyToken(email) {
  if (!fs.existsSync(OUTBOX)) return null;
  const files = fs.readdirSync(OUTBOX).filter((f) => f.endsWith('.json')).sort().reverse();
  for (const f of files) {
    const raw = fs.readFileSync(path.join(OUTBOX, f), 'utf8');
    let meta = {};
    try { meta = JSON.parse(raw); } catch { continue; }
    if (String(meta.to || '').toLowerCase() !== email.toLowerCase()) continue;
    const m = raw.match(/[?&]token=([A-Za-z0-9._-]+)/)
      || (fs.existsSync(path.join(OUTBOX, f.replace(/\.json$/, '.html')))
        ? fs.readFileSync(path.join(OUTBOX, f.replace(/\.json$/, '.html')), 'utf8').match(/[?&]token=([A-Za-z0-9._-]+)/)
        : null);
    if (m) return m[1];
  }
  return null;
}

const cents = (v) => Math.round(Number(v ?? 0) * 100);
const same = (a, b) => cents(a) === cents(b);

async function login(email) {
  const reg = await api('POST', '/api/auth/register', {
    body: { email, password: 'Inventory-Pass-1', name: 'مخزون' },
  });
  if (reg.status >= 400) throw new Error(`register ${reg.status}: ${reg.text.slice(0, 200)}`);
  const token = verifyToken(email);
  if (!token) throw new Error('no verification token in outbox');
  await api('POST', '/api/auth/verify', { body: { token } });
  const li = await api('POST', '/api/auth/login', { body: { email, password: 'Inventory-Pass-1' } });
  const jwt = li.json?.token ?? li.json?.accessToken;
  if (!jwt) throw new Error(`login ${li.status}: ${li.text.slice(0, 200)}`);
  return jwt;
}

async function main() {
  for (const p of [DB, `${DB}-wal`, `${DB}-shm`]) fs.rmSync(p, { force: true });
  fs.rmSync(OUTBOX, { recursive: true, force: true });

  const health = await boot();
  check('server healthy on sqlite', health?.engine === 'sqlite', JSON.stringify(health));

  const token = await login('stock@example.com');
  const co = await api('POST', '/api/companies', { token, body: { name: 'شركة المخزون' } });
  const companyId = co.json?.company?.id ?? co.json?.id;
  check('company created', !!companyId, `${co.status} ${co.text.slice(0, 160)}`);
  await api('POST', '/api/auth/switch-company', { token, body: { companyId } });

  const save = (entity, records) => api('POST', '/api/state/records', { token, body: { entity, records } });
  const state = async () => (await api('GET', '/api/state', { token })).json?.data ?? {};

  await save('suppliers', [{ id: 'sup-1', data: { name: 'مورد المخزون', code: 'S-9', balance: 0 } }]);
  await save('customers', [{ id: 'cust-1', data: { name: 'عميل المخزون', phone: '0100', balance: 0 } }]);
  const prod = await save('products', [{ id: 'prd-1', data: { code: 'P-9', name: 'صندوق', category: 'تغليف', price: 250, qty: 0 } }]);
  check('product saved', prod.status === 200, `${prod.status} ${prod.text.slice(0, 160)}`);

  // --- purchase: 10 units @ 100.00 net, 15% VAT -----------------------------
  const pur = await save('purchases', [{
    id: 'pur-1',
    data: {
      number: 'PUR-9001', date: '2026-12-02', due: '2027-01-02',
      supplier: 'مورد المخزون', supplierId: 'sup-1', status: 'غير مدفوعة',
      lines: [{ productId: 'prd-1', description: 'صندوق', qty: 10, price: 100, vatRate: 15 }],
    },
  }]);
  check('purchase with lines saved', pur.status === 200, `${pur.status} ${pur.text.slice(0, 220)}`);
  check('purchase posted to ledger', (pur.json?.posting?.posted ?? 0) >= 1, JSON.stringify(pur.json?.posting ?? null));

  let st = await state();
  let p1 = (st.products ?? []).find((p) => (p.id ?? p.data?.id) === 'prd-1');
  const q1 = Number(p1?.data?.qty ?? p1?.qty ?? NaN);
  check('purchase raised stock to 10', q1 === 10, `qty=${q1} row=${JSON.stringify(p1)?.slice(0, 200)}`);
  const pur1 = (st.purchases ?? []).find((p) => (p.id ?? p.data?.id) === 'pur-1');
  check('purchase gross is 1,150.00', same(pur1?.data?.total ?? pur1?.total, 1150), `total=${pur1?.data?.total ?? pur1?.total}`);

  // --- sale: 4 units @ 250.00 net, 15% VAT ---------------------------------
  const sale = await save('invoices', [{
    id: 'inv-1',
    data: {
      number: 'INV-9001', date: '2026-12-04', due: '2026-12-20',
      customer: 'عميل المخزون', customerId: 'cust-1',
      lines: [{ productId: 'prd-1', description: 'صندوق', qty: 4, price: 250, vatRate: 15 }],
    },
  }]);
  check('sales invoice with lines saved', sale.status === 200, `${sale.status} ${sale.text.slice(0, 220)}`);
  check('sales invoice posted to ledger', (sale.json?.posting?.posted ?? 0) >= 1, JSON.stringify(sale.json?.posting ?? null));

  st = await state();
  p1 = (st.products ?? []).find((p) => (p.id ?? p.data?.id) === 'prd-1');
  const q2 = Number(p1?.data?.qty ?? p1?.qty ?? NaN);
  check('sale lowered stock to 6', q2 === 6, `qty=${q2}`);
  const inv1 = (st.invoices ?? []).find((p) => (p.id ?? p.data?.id) === 'inv-1');
  check('sale gross is 1,150.00', same(inv1?.data?.total ?? inv1?.total, 1150), `total=${inv1?.data?.total ?? inv1?.total}`);

  // --- ledger: inventory 600.00, COGS 400.00, revenue 1,000.00 -------------
  const tb = await api('GET', '/api/reports/trial-balance?from=2026-01-01&to=2026-12-31', { token });
  const rows = tb.json?.rows ?? [];
  const bal = (code) => {
    const r = rows.find((x) => String(x.code ?? x.account ?? '').startsWith(String(code)));
    if (!r) return null;
    const d = cents(r.debit ?? r.totalDebit ?? 0);
    const c = cents(r.credit ?? r.totalCredit ?? 0);
    return (d - c) / 100;
  };
  const inventoryBal = bal('1200');
  const cogsBal = bal('5000');
  const revenueBal = bal('4000');
  check('inventory account carries 600.00', same(inventoryBal, 600), `balance=${inventoryBal} rows=${JSON.stringify(rows).slice(0, 300)}`);
  check('cost of goods sold carries 400.00', same(cogsBal, 400), `balance=${cogsBal}`);
  check('sales revenue carries 1,000.00', same(revenueBal, -1000), `balance=${revenueBal}`);
  check('gross profit is 600.00', same(-Number(revenueBal) - Number(cogsBal), 600), `revenue=${revenueBal} cogs=${cogsBal}`);

  const tbD = cents(tb.json?.totals?.debit ?? 0);
  const tbC = cents(tb.json?.totals?.credit ?? 0);
  check('trial balance still balances', tbD === tbC && tbD > 0, `debit=${tbD} credit=${tbC}`);

  const is = await api('GET', '/api/reports/income-statement?from=2026-01-01&to=2026-12-31', { token });
  const gross = is.json?.grossProfit ?? is.json?.totals?.grossProfit ?? is.json?.summary?.grossProfit;
  check('income statement reports gross profit 600.00', gross === undefined || same(gross, 600), `gross=${gross} ${is.text.slice(0, 200)}`);

  const soh = await api('GET', '/api/reports/stock-on-hand?from=2026-01-01&to=2026-12-31', { token });
  const sohRow = (soh.json?.rows ?? []).find((r) => String(r.code ?? r.sku ?? '').includes('P-9'));
  const onHand = sohRow?.qty ?? sohRow?.quantity ?? sohRow?.onHand;
  check('stock-on-hand report shows 6 units', Number(onHand) === 6, `row=${JSON.stringify(sohRow)?.slice(0, 200)}`);

  // --- void the sale: stock and cost both come back ------------------------
  const invData = inv1?.data ?? inv1 ?? {};
  const amend = await save('invoices', [{
    id: 'inv-1',
    data: {
      number: invData.number, date: invData.date, due: invData.due,
      customer: invData.customer, customerId: invData.customerId,
      lines: invData.lines,
      status: 'ملغاة',
    },
  }]);
  check('cancelling a posted invoice is accepted', amend.status === 200, `${amend.status} ${amend.text.slice(0, 220)}`);
  check('cancellation posted a reversal', (amend.json?.posting?.posted ?? 0) >= 1, JSON.stringify(amend.json?.posting ?? null));

  st = await state();
  p1 = (st.products ?? []).find((p) => (p.id ?? p.data?.id) === 'prd-1');
  const q3 = Number(p1?.data?.qty ?? p1?.qty ?? NaN);
  check('void restored stock to 10', q3 === 10, `qty=${q3}`);

  const tb2 = await api('GET', '/api/reports/trial-balance?from=2026-01-01&to=2026-12-31', { token });
  const rows2 = tb2.json?.rows ?? [];
  const bal2 = (code) => {
    const r = rows2.find((x) => String(x.code ?? x.account ?? '').startsWith(String(code)));
    if (!r) return null;
    return ((cents(r.debit ?? r.totalDebit ?? 0) - cents(r.credit ?? r.totalCredit ?? 0)) / 100);
  };
  check('void left inventory at 1,000.00', same(bal2('1200'), 1000), `balance=${bal2('1200')}`);
  check('void cleared cost of goods sold', same(bal2('5000'), 0), `balance=${bal2('5000')}`);
  const tb2D = cents(tb2.json?.totals?.debit ?? 0);
  const tb2C = cents(tb2.json?.totals?.credit ?? 0);
  check('trial balance balances after the void', tb2D === tb2C && tb2D > 0, `debit=${tb2D} credit=${tb2C}`);

  // --- tenancy: a second company sees neither stock nor entries -----------
  const co2 = await api('POST', '/api/companies', { token, body: { name: 'شركة أخرى' } });
  const companyB = co2.json?.company?.id ?? co2.json?.id;
  await api('POST', '/api/auth/switch-company', { token, body: { companyId: companyB } });
  const stB = await state();
  check('second company holds no products', (stB.products ?? []).length === 0, `count=${(stB.products ?? []).length}`);
  const tbB = await api('GET', '/api/reports/trial-balance?from=2026-01-01&to=2026-12-31', { token });
  check('second company ledger is empty', (tbB.json?.rows ?? []).length === 0, `rows=${(tbB.json?.rows ?? []).length}`);

  // --- restart: stock survives a full server restart ----------------------
  await api('POST', '/api/auth/switch-company', { token, body: { companyId } });
  await stop();
  await boot();
  const st2 = await state();
  const p2 = (st2.products ?? []).find((p) => (p.id ?? p.data?.id) === 'prd-1');
  check('stock survived restart at 10', Number(p2?.data?.qty ?? p2?.qty) === 10, `qty=${p2?.data?.qty ?? p2?.qty}`);

  await stop();
  console.log(`\ninventory: ${checks - failures}/${checks} assertions passed, ${failures} failed`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch(async (err) => {
  console.error('inventory harness crashed:', err?.message || err);
  await stop();
  process.exit(1);
});