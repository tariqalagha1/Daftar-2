#!/usr/bin/env node
/**
 * Report reconciliation — DAFTAR2-FUNC-001.
 *
 * One company, one product, one supplier, one customer, and a deliberately
 * dirty month: a posted purchase, a posted sale, a DRAFT invoice and a
 * CANCELLED invoice that must never reach a report, a receipt against the
 * sale, and a partial supplier payment.
 *
 * Story the numbers tell (all net unless stated, VAT 15%):
 *   buy  10 @ 100.00              -> inventory 1,000  input VAT 150  AP 1,150
 *   sell  4 @ 250.00              -> revenue 1,000  output VAT 150  AR 1,150
 *                                    COGS 400, inventory 600
 *   receipt 500 from the customer -> AR 650, cash +500
 *   pay     300 to the supplier   -> AP 850, cash -300
 *
 *   assets = 600 inventory + 200 cash + 650 AR + 150 input VAT = 1,600
 *   liabilities = 850 AP + 150 output VAT = 1,000 ; equity = 600 profit
 *
 * Every assertion below is an exact integer-cent comparison against a figure
 * the scenario fixes in advance — no report may grade its own homework.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const { freePort, acquireLock } = await import('./_ports.mjs');
const PORT = await freePort(Number(process.env.TEST_PORT || 8796));
acquireLock('reports-reconcile');
const BASE = `http://127.0.0.1:${PORT}`;
const OUTBOX = path.join(root, 'data', 'outbox-reports');
const DB = process.env.REP_DB || path.join(root, 'data', 'reports-test.sqlite');
const FROM = '2026-01-01';
const TO = '2026-12-31';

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
    body: { email, password: 'Reports-Pass-1', name: 'تقارير' },
  });
  if (reg.status >= 400) throw new Error(`register ${reg.status}: ${reg.text.slice(0, 200)}`);
  const token = verifyToken(email);
  if (!token) throw new Error('no verification token in outbox');
  await api('POST', '/api/auth/verify', { body: { token } });
  const li = await api('POST', '/api/auth/login', { body: { email, password: 'Reports-Pass-1' } });
  const jwt = li.json?.token ?? li.json?.accessToken;
  if (!jwt) throw new Error(`login ${li.status}: ${li.text.slice(0, 200)}`);
  return jwt;
}

async function main() {
  for (const p of [DB, `${DB}-wal`, `${DB}-shm`]) fs.rmSync(p, { force: true });
  fs.rmSync(OUTBOX, { recursive: true, force: true });

  const health = await boot();
  check('server healthy on sqlite', health?.engine === 'sqlite', JSON.stringify(health));

  const token = await login('reports@example.com');
  const co = await api('POST', '/api/companies', { token, body: { name: 'شركة التقارير' } });
  const companyId = co.json?.company?.id ?? co.json?.id;
  check('company created', !!companyId, `${co.status} ${co.text.slice(0, 160)}`);
  await api('POST', '/api/auth/switch-company', { token, body: { companyId } });

  const save = (entity, records) => api('POST', '/api/state/records', { token, body: { entity, records } });

  const sup = await save('suppliers', [{ id: 'sup-1', data: { name: 'مورد التقارير', code: 'SUP-R', balance: 0 } }]);
  const cus = await save('customers', [{ id: 'cust-1', data: { name: 'عميل التقارير', phone: '0500000000', balance: 0 } }]);
  const prd = await save('products', [{ id: 'prd-1', data: { code: 'P-R', name: 'صندوق', category: 'تغليف', price: 250, qty: 0 } }]);
  check('master data saved', sup.status === 200 && cus.status === 200 && prd.status === 200,
    `supplier ${sup.status} ${sup.text.slice(0, 120)} | customer ${cus.status} ${cus.text.slice(0, 200)} | product ${prd.status} ${prd.text.slice(0, 120)}`);

  // --- posted purchase: 10 @ 100.00, VAT 15% -------------------------------
  const pur = await save('purchases', [{
    id: 'pur-1',
    data: {
      number: 'PUR-R001', date: '2026-12-02', due: '2027-01-02',
      supplier: 'مورد التقارير', supplierId: 'sup-1', status: 'غير مدفوعة',
      lines: [{ productId: 'prd-1', description: 'صندوق', qty: 10, price: 100, vatRate: 15 }],
    },
  }]);
  check('purchase posted', pur.status === 200 && (pur.json?.posting?.posted ?? 0) >= 1, `${pur.status} ${pur.text.slice(0, 200)}`);

  // --- posted sale: 4 @ 250.00, VAT 15% ------------------------------------
  const sale = await save('invoices', [{
    id: 'inv-1',
    data: {
      number: 'INV-R001', date: '2026-12-04', due: '2026-12-20',
      customer: 'عميل التقارير', customerId: 'cust-1',
      lines: [{ productId: 'prd-1', description: 'صندوق', qty: 4, price: 250, vatRate: 15 }],
    },
  }]);
  check('sale posted', sale.status === 200 && (sale.json?.posting?.posted ?? 0) >= 1, `${sale.status} ${sale.text.slice(0, 200)}`);

  // --- a DRAFT and a CANCELLED invoice, header-only so stock is untouched --
  const draft = await save('invoices', [{
    id: 'inv-draft',
    data: { number: 'INV-R002', date: '2026-12-05', due: '2026-12-21', customer: 'عميل التقارير', customerId: 'cust-1', status: 'مسودة', total: 575, vatRate: 15 },
  }]);
  const voided = await save('invoices', [{
    id: 'inv-void',
    data: { number: 'INV-R003', date: '2026-12-06', due: '2026-12-22', customer: 'عميل التقارير', customerId: 'cust-1', status: 'ملغاة', total: 575, vatRate: 15 },
  }]);
  check('draft invoice saved but not posted', draft.status === 200 && (draft.json?.posting?.posted ?? 0) === 0, `${draft.status} ${JSON.stringify(draft.json?.posting ?? null)}`);
  check('cancelled invoice saved but not posted', voided.status === 200 && (voided.json?.posting?.posted ?? 0) === 0, `${voided.status} ${JSON.stringify(voided.json?.posting ?? null)}`);

  // --- receipt 500 from the customer, payment 300 to the supplier ----------
  const rec = await save('receipts', [{
    id: 'rec-1',
    data: { number: 'REC-R001', date: '2026-12-08', amount: 500, invoiceId: 'inv-1', customer: 'عميل التقارير', customerId: 'cust-1', method: 'cash' },
  }]);
  const pay = await save('receipts', [{
    id: 'rec-2',
    data: { number: 'REC-R002', date: '2026-12-09', amount: 300, supplier: 'مورد التقارير', partyId: 'sup-1', method: 'bank' },
  }]);
  check('receipt saved', rec.status === 200, `${rec.status} ${rec.text.slice(0, 200)}`);
  check('supplier payment saved', pay.status === 200, `${pay.status} ${pay.text.slice(0, 200)}`);

  const report = (name, q = '') => api('GET', `/api/reports/${name}${q}`, { token });
  const rangeQ = `?from=${FROM}&to=${TO}`;

  // --- trial balance: one ledger, both sides equal -------------------------
  const tb = await report('trial-balance', rangeQ);
  check('trial balance is live', tb.status === 200, `${tb.status} ${tb.text.slice(0, 200)}`);
  const tbRows = tb.json?.rows ?? [];
  const row = (code) => tbRows.find((r) => String(r.code ?? '').startsWith(String(code)));
  const bal = (code) => { const r = row(code); return r ? (cents(r.debit) - cents(r.credit)) / 100 : null; };
  check('trial balance balances', tb.json?.balanced === true && cents(tb.json?.totals?.difference) === 0,
    `diff=${tb.json?.totals?.difference}`);
  check('inventory account = 600.00', same(bal('1200'), 600), `got ${bal('1200')}`);
  check('receivables account = 650.00', same(bal('1100'), 650), `got ${bal('1100')}`);
  check('payables account = -850.00', same(bal('2000'), -850), `got ${bal('2000')}`);
  check('input VAT account = 150.00', same(bal('1300'), 150), `got ${bal('1300')}`);
  check('output VAT account = -150.00', same(bal('2100'), -150), `got ${bal('2100')}`);
  check('cash account = 500.00 (customer receipt)', same(bal('1000'), 500), `got ${bal('1000')}`);
  check('bank account = -300.00 (supplier payment)', same(bal('1010'), -300), `got ${bal('1010')}`);
  check('revenue account = -1000.00 (draft and void excluded)', same(bal('4000'), -1000), `got ${bal('4000')}`);
  check('cost of goods sold = 400.00', same(bal('5000'), 400), `got ${bal('5000')}`);

  // --- income statement ----------------------------------------------------
  const is = await report('income-statement', rangeQ);
  check('income statement revenue total = 1,000.00', same(is.json?.revenue?.total, 1000), `got ${is.json?.revenue?.total}`);
  check('income statement expenses total = 400.00', same(is.json?.expenses?.total, 400), `got ${is.json?.expenses?.total}`);
  check('net profit = 600.00', same(is.json?.netProfit, 600), `got ${is.json?.netProfit}`);

  // --- balance sheet: A = L + E -------------------------------------------
  const bs = await report('balance-sheet', rangeQ);
  check('balance sheet balances', bs.json?.balanced === true && cents(bs.json?.difference) === 0,
    `diff=${bs.json?.difference} assets=${bs.json?.assets?.total} l+e=${bs.json?.liabilitiesAndEquity}`);
  check('assets = 1,600.00', same(bs.json?.assets?.total, 1600), `got ${bs.json?.assets?.total}`);
  check('liabilities = 1,000.00', same(bs.json?.liabilities?.total, 1000), `got ${bs.json?.liabilities?.total}`);
  check('equity incl. profit = 600.00', same(bs.json?.equity?.total, 600), `got ${bs.json?.equity?.total}`);

  // --- VAT return: ledger and documents agree ------------------------------
  const vat = await report('vat-return', rangeQ);
  check('VAT sales taxable = 1,000.00', same(vat.json?.sales?.taxableAmount, 1000), `got ${vat.json?.sales?.taxableAmount}`);
  check('VAT sales tax = 150.00', same(vat.json?.sales?.vat, 150), `got ${vat.json?.sales?.vat}`);
  check('VAT sales document count = 1 (draft/void excluded)', vat.json?.sales?.documents === 1, `got ${vat.json?.sales?.documents}`);
  check('VAT purchases taxable = 1,000.00', same(vat.json?.purchases?.taxableAmount, 1000), `got ${vat.json?.purchases?.taxableAmount}`);
  check('VAT purchases tax = 150.00', same(vat.json?.purchases?.vat, 150), `got ${vat.json?.purchases?.vat}`);
  check('VAT net due = 0.00', same(vat.json?.netVatDue, 0), `got ${vat.json?.netVatDue}`);

  // --- ageing --------------------------------------------------------------
  const ar = await report('ar-aging', '?asOf=2026-12-10');
  check('AR open = 650.00 after the 500 receipt', same(ar.json?.totals?.total, 650), `got ${ar.json?.totals?.total}`);
  check('AR is all current at 2026-12-10', same(ar.json?.totals?.current, 650), `got ${ar.json?.totals?.current}`);
  check('AR ages exactly one customer', (ar.json?.rows ?? []).length === 1, `rows=${(ar.json?.rows ?? []).length}`);

  const ap = await report('ap-aging', '?asOf=2026-12-10');
  const apRow = (ap.json?.rows ?? []).find((r) => String(r.supplier) === 'sup-1');
  check('AP open = 850.00 after the 300 payment', same(apRow?.open, 850), `row=${JSON.stringify(apRow)}`);
  check('AP shows 1,150 invoiced and 300 paid', same(apRow?.invoiced, 1150) && same(apRow?.paid, 300), `row=${JSON.stringify(apRow)}`);

  // --- stock ---------------------------------------------------------------
  const soh = await report('stock-on-hand');
  const sohRow = (soh.json?.rows ?? []).find((r) => String(r.code ?? '') === 'P-R');
  check('stock on hand = 6 units', Number(sohRow?.qty) === 6, `row=${JSON.stringify(sohRow)}`);
  check('stock sells for 1,500.00', same(sohRow?.value, 1500), `got ${sohRow?.value}`);
  check('stock cost basis = 600.00', same(sohRow?.costValue, 600), `got ${sohRow?.costValue}`);
  check('no product is out of stock', (soh.json?.outOfStock ?? []).length === 0, JSON.stringify(soh.json?.outOfStock));

  // --- sales summary -------------------------------------------------------
  const ss = await report('sales-summary', rangeQ);
  check('sales summary gross = 1,150.00', same(ss.json?.totals?.gross, 1150), `got ${ss.json?.totals?.gross}`);
  check('sales summary counts one document', ss.json?.totals?.documents === 1, `got ${ss.json?.totals?.documents}`);
  const prodRow = (ss.json?.byProduct ?? []).find((r) => r.product === 'صندوق');
  check('sales summary sells 4 units of the product', Number(prodRow?.qty) === 4 && same(prodRow?.net, 1000), `row=${JSON.stringify(prodRow)}`);

  // --- customer statement and ledger detail --------------------------------
  const stmt = await report('customer-statement', '?party=cust-1');
  check('customer statement closes at 650.00', same(stmt.json?.closingBalance, 650),
    `${stmt.status} ${stmt.text.slice(0, 300)}`);

  const led = await report('ledger', rangeQ);
  check('ledger detail is balanced', led.json?.balanced === true && cents(led.json?.totals?.difference) === 0,
    `diff=${led.json?.totals?.difference}`);
  const ledRows = led.json?.rows ?? [];
  check('ledger carries all six postings', ledRows.length === 12, `lines=${ledRows.length}`);
  const unreached = ledRows.filter((r) => !r.account || r.account === '(unassigned)');
  check('every ledger line names its account', unreached.length === 0, JSON.stringify(unreached.slice(0, 3)));
  const pnlLines = ledRows.filter((r) => /INV-R00[23]/.test(String(r.description ?? '')));
  check('no draft or cancelled document reached the ledger', pnlLines.length === 0, JSON.stringify(pnlLines.slice(0, 3)));

  await stop();
  console.log(`\n${checks - failures}/${checks} checks passed`);
  if (failures) { console.log(`${failures} FAILED`); process.exit(1); }
  console.log('report reconciliation PASSED');
}

main().catch(async (e) => {
  console.error(e);
  await stop();
  process.exit(1);
});
