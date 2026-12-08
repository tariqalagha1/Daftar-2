#!/usr/bin/env node
/**
 * Verify the reports module inside a *running* packaged Daftar 2 build.
 *
 * Unlike test/reports-reconcile.mjs (which boots a dev server on a throwaway
 * SQLite file), this script talks to the backend the shipped app itself
 * started, with the session token the shipped window holds. It proves the
 * bundled copy of src/reports.js — not the working tree — returns the right
 * figures.
 *
 *   node scripts/verify-packaged-reports.mjs <baseUrl> <token>
 *
 * It seeds a fresh company named after the build so it cannot collide with the
 * user's own data, then asserts the same fixed figures the dev-side suite uses.
 */
const [BASE, TOKEN] = process.argv.slice(2);
if (!BASE || !TOKEN) {
  console.error('usage: verify-packaged-reports.mjs <baseUrl> <token>');
  process.exit(2);
}

const SUFFIX = `pkg-${Date.now().toString(36)}`;
let checks = 0;
let failures = 0;
const check = (name, ok, detail = '') => {
  checks += 1;
  if (ok) { console.log(`  ok   ${name}`); return; }
  failures += 1;
  console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
};
const cents = (v) => Math.round(Number(v ?? 0) * 100);
const same = (a, b) => cents(a) === cents(b);

async function api(method, url, body) {
  const res = await fetch(BASE + url, {
    method,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* csv */ }
  return { status: res.status, json, text };
}

const co = await api('POST', '/api/companies', { name: `تحقق الحزمة ${SUFFIX}` });
const companyId = co.json?.company?.id ?? co.json?.id;
check('company created in the packaged app', !!companyId, `${co.status} ${co.text.slice(0, 160)}`);
const sw = await api('POST', '/api/auth/switch-company', { companyId });
check('switched to the verification company', sw.status === 200, `${sw.status} ${sw.text.slice(0, 160)}`);

const save = (entity, records) => api('POST', '/api/state/records', { entity, records });
const supId = `sup-${SUFFIX}`;
const cusId = `cus-${SUFFIX}`;
const prdId = `prd-${SUFFIX}`;

await save('suppliers', [{ id: supId, data: { name: `مورد ${SUFFIX}`, code: `SUP-${SUFFIX}`, balance: 0 } }]);
await save('customers', [{ id: cusId, data: { name: `عميل ${SUFFIX}`, phone: '0500000000', balance: 0 } }]);
await save('products', [{ id: prdId, data: { code: `P-${SUFFIX}`, name: `صندوق ${SUFFIX}`, category: 'تغليف', price: 250, qty: 0 } }]);

const pur = await save('purchases', [{
  id: `pur-${SUFFIX}`,
  data: {
    number: `PUR-${SUFFIX}`, date: '2026-12-02', due: '2027-01-02',
    supplier: `مورد ${SUFFIX}`, supplierId: supId, status: 'غير مدفوعة',
    lines: [{ productId: prdId, description: 'صندوق', qty: 10, price: 100, vatRate: 15 }],
  },
}]);
check('purchase posted in the packaged app', pur.status === 200 && (pur.json?.posting?.posted ?? 0) >= 1,
  `${pur.status} ${pur.text.slice(0, 200)}`);

const sale = await save('invoices', [{
  id: `inv-${SUFFIX}`,
  data: {
    number: `INV-${SUFFIX}`, date: '2026-12-05', due: '2027-01-05',
    customer: `عميل ${SUFFIX}`, customerId: cusId, status: 'غير مدفوعة',
    lines: [{ productId: prdId, description: 'صندوق', qty: 4, price: 250, vatRate: 15 }],
  },
}]);
check('sale posted in the packaged app', sale.status === 200 && (sale.json?.posting?.posted ?? 0) >= 1,
  `${sale.status} ${sale.text.slice(0, 200)}`);

const rec = await save('receipts', [{
  id: `rec-${SUFFIX}`,
  data: { number: `REC-${SUFFIX}`, date: '2026-12-08', amount: 500, invoiceId: `inv-${SUFFIX}`, customer: `عميل ${SUFFIX}`, customerId: cusId, method: 'cash' },
}]);
check('receipt posted in the packaged app', rec.status === 200 && (rec.json?.posting?.posted ?? 0) >= 1,
  `${rec.status} ${rec.text.slice(0, 200)}`);

const pay = await save('receipts', [{
  id: `pay-${SUFFIX}`,
  data: { number: `PAY-${SUFFIX}`, date: '2026-12-09', amount: 300, supplier: `مورد ${SUFFIX}`, partyId: supId, method: 'bank' },
}]);
check('supplier payment posted in the packaged app', pay.status === 200, `${pay.status} ${pay.text.slice(0, 200)}`);

const R = (name, q = '') => api('GET', `/api/reports/${name}${q}`);
const rangeQ = '?from=2026-01-01&to=2026-12-31';
const tb = await R('trial-balance', rangeQ);
const lines = tb.json?.rows || [];
const bal = (code) => {
  const r = lines.find((x) => String(x.code ?? '').startsWith(String(code)));
  return r ? (cents(r.debit) - cents(r.credit)) / 100 : null;
};
const dump = JSON.stringify(lines.map((r) => [r.code, r.debit, r.credit]));
check('trial balance returned rows', lines.length > 0, `${tb.status} ${tb.text.slice(0, 200)}`);
check('trial balance balances', tb.json?.balanced === true, `diff=${tb.json?.totals?.difference}`);
check('inventory 600.00', same(bal('1200'), 600), dump);
check('receivables 650.00', same(bal('1100'), 650), dump);
check('cash 500.00', same(bal('1000'), 500), dump);
check('payables -850.00', same(bal('2000'), -850), dump);

const bs = await R('balance-sheet', rangeQ);
check('balance sheet balances', bs.json?.balanced === true, bs.text.slice(0, 200));
check('assets = 1,600.00', same(bs.json?.assets?.total, 1600), bs.text.slice(0, 200));
check('liabilities = 1,000.00', same(bs.json?.liabilities?.total, 1000), bs.text.slice(0, 200));

const is = await R('income-statement', rangeQ);
check('net profit = 600.00', same(is.json?.netProfit, 600), is.text.slice(0, 200));

const vat = await R('vat-return', rangeQ);
check('VAT net due = 0.00', same(vat.json?.netVatDue, 0), vat.text.slice(0, 300));
check('VAT counts one sales document', vat.json?.sales?.documents === 1, `got ${vat.json?.sales?.documents}`);

const ar = await R('ar-aging', '?asOf=2026-12-10');
check('AR open = 650.00', same(ar.json?.totals?.total, 650), ar.text.slice(0, 300));

const st = await R('customer-statement', `?party=${cusId}`);
check('customer statement closes at 650.00', same(st.json?.closingBalance, 650), `${st.status} ${st.text.slice(0, 300)}`);

const csv = await api('GET', `/api/reports/trial-balance.csv${rangeQ}`);
check('CSV export served', csv.status === 200 && csv.text.split('\n').length > 2, `${csv.status} ${csv.text.slice(0, 120)}`);

console.log(`\n${checks - failures}/${checks} checks passed against the packaged backend`);
console.log(failures === 0 ? 'packaged report verification PASSED' : 'packaged report verification FAILED');
process.exit(failures === 0 ? 0 : 1);
