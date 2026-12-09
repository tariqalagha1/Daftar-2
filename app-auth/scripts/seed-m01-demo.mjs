#!/usr/bin/env node
/**
 * Seed a deterministic demo dataset into the ACTIVE company of a running
 * Daftar 2 backend, then print the headline figures the UI must show.
 *
 *   node scripts/seed-m01-demo.mjs <baseUrl> <email> <password>
 *
 * Figures (VAT 15%, cash basis off):
 *   purchase 10 x 100  -> inventory 1,000 / payable 1,150
 *   sale      4 x 250  -> revenue 1,000 / receivable 1,150 / vat due 150-150 = 0
 *   receipt 500, supplier payment 300
 *   trial balance: 1200=1000-. , see below
 * The script only uses public HTTP endpoints — no direct DB writes.
 */
const [BASE, EMAIL, PASS] = process.argv.slice(2);
if (!BASE || !EMAIL || !PASS) {
  console.error('usage: seed-m01-demo.mjs <baseUrl> <email> <password>');
  process.exit(2);
}

let token = '';
const api = async (method, url, body) => {
  const res = await fetch(BASE + url, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* csv */ }
  return { status: res.status, json, text };
};

const login = await api('POST', '/api/auth/login', { email: EMAIL, password: PASS });
if (!login.json?.token) {
  console.error('login failed', login.status, login.text.slice(0, 300));
  process.exit(1);
}
token = login.json.token;
console.log(`logged in as ${login.json.user?.email} (company ${login.json.activeCompanyId})`);

const S = 'm01';
const ids = { cus: `cus-${S}`, sup: `sup-${S}`, prd: `prd-${S}`, prd2: `prd2-${S}` };
const save = (entity, records) => api('POST', '/api/state/records', { entity, records });

await save('customers', [{ id: ids.cus, data: { name: 'عميل M01', code: 'CUS-M01', phone: '0500000001', balance: 0 } }]);
await save('suppliers', [{ id: ids.sup, data: { name: 'مورد M01', code: 'SUP-M01', phone: '0500000002', balance: 0 } }]);
await save('products', [
  { id: ids.prd, data: { code: 'P-M01', name: 'صندوق M01', category: 'تغليف', price: 250, cost: 100, qty: 0 } },
  { id: ids.prd2, data: { code: 'P-M02', name: 'كرتون M01', category: 'تغليف', price: 120, cost: 60, qty: 0 } },
]);

const pur = await save('purchases', [{
  id: `pur-${S}`, data: {
    number: 'PUR-M01', date: '2026-12-02', due: '2027-01-02',
    supplier: 'مورد M01', supplierId: ids.sup, status: 'غير مدفوعة',
    lines: [{ productId: ids.prd, description: 'صندوق', qty: 10, price: 100, vatRate: 15 }],
  },
}]);

const sale = await save('invoices', [{
  id: `inv-${S}`, data: {
    number: 'INV-M01', date: '2026-12-05', due: '2027-01-05',
    customer: 'عميل M01', customerId: ids.cus, status: 'غير مدفوعة',
    lines: [{ productId: ids.prd, description: 'صندوق', qty: 4, price: 250, vatRate: 15 }],
  },
}, {
  id: `inv2-${S}`, data: {
    number: 'INV-M02', date: '2026-11-20', due: '2026-12-20',
    customer: 'عميل M01', customerId: ids.cus, status: 'غير مدفوعة',
    lines: [{ productId: ids.prd2, description: 'كرتون', qty: 5, price: 120, vatRate: 15 }],
  },
}]);

const rec = await save('receipts', [{
  id: `rec-${S}`, data: { number: 'REC-M01', date: '2026-12-08', amount: 500, invoiceId: `inv-${S}`, customer: 'عميل M01', customerId: ids.cus, method: 'cash' },
}, {
  id: `pay-${S}`, data: { number: 'PAY-M01', date: '2026-12-09', amount: 300, supplier: 'مورد M01', partyId: ids.sup, method: 'bank' },
}]);

console.log('posting:', JSON.stringify({ pur: pur.json?.posting, sale: sale.json?.posting, rec: rec.json?.posting }));

const rangeQ = '?from=2026-01-01&to=2026-12-31';
const R = (n, q = '') => api('GET', `/api/reports/${n}${q}`);
const tb = await R('trial-balance', rangeQ);
const bs = await R('balance-sheet', rangeQ);
const is = await R('income-statement', rangeQ);
const vat = await R('vat-return', rangeQ);
const ar = await R('ar-aging', '?asOf=2026-12-10');
const ap = await R('ap-aging', '?asOf=2026-12-10');
const st = await R('customer-statement', `?party=${ids.cus}`);
const soh = await R('stock-on-hand');
const ss = await R('sales-summary', rangeQ);
const led = await R('ledger', `?account=1100${rangeQ.replace('?', '&')}`);

const money = (v) => (v === undefined || v === null ? null : Math.round(Number(v) * 100) / 100);
const summary = {
  'trial-balance': { rows: tb.json?.rows?.length, debit: money(tb.json?.totals?.debit), credit: money(tb.json?.totals?.credit), balanced: tb.json?.balanced },
  'balance-sheet': { assets: money(bs.json?.assets?.total), liabilities: money(bs.json?.liabilities?.total), equity: money(bs.json?.equity?.total), balanced: bs.json?.balanced },
  'income-statement': { revenue: money(is.json?.revenue?.total), expenses: money(is.json?.expenses?.total), netProfit: money(is.json?.netProfit) },
  'vat-return': { netVatDue: money(vat.json?.netVatDue), salesDocs: vat.json?.sales?.documents, purchaseDocs: vat.json?.purchases?.documents },
  'ar-aging': { open: money(ar.json?.totals?.total), rows: ar.json?.rows?.length },
  'ap-aging': { open: money(ap.json?.documents ? ap.json?.totals?.total : ap.json?.totals?.total) },
  'customer-statement': { closing: money(st.json?.closingBalance), rows: st.json?.rows?.length },
  'stock-on-hand': { value: money(soh.json?.totals?.value), rows: soh.json?.rows?.length },
  'sales-summary': { gross: money(ss.json?.totals?.gross), documents: ss.json?.totals?.documents },
  ledger: { debit: money(led.json?.totals?.debit), credit: money(led.json?.totals?.credit), difference: money(led.json?.totals?.difference) },
};
console.log(JSON.stringify(summary, null, 2));
