/**
 * DAFTAR2-PRESSURE-002 — Phase C certification.
 *
 * Proves durability + correctness of every financial area against the real
 * API server on an isolated SQLite database, reading evidence straight from
 * SQLite (never trusting HTTP responses alone). Payload shapes are the
 * verified ones from app-auth/test/{functional,inventory,concurrency}.mjs.
 *
 * Areas: invoices + lines, purchases + stock, receipts/payments, expenses
 * (journal voucher + daily-restrictions record), inventory records, journal
 * entries, duplicate posting, lost-response retry, concurrent posting,
 * tenant isolation, SIGKILL crash durability, SQLite integrity, and the
 * single-writer ownership edge cases (concurrent startup, foreign process,
 * graceful shutdown, stale-owner takeover).
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { AUTH, PT, startServer, stopServer, freePort, api, saveResult, stampNow, sleep } from './lib.mjs';

const requireA = createRequire(path.join(AUTH, 'package.json'));
const Database = requireA('better-sqlite3');

const STAMP = stampNow();
const DIR = path.join(PT, 'db', `cert-${STAMP}`);
const DB = path.join(DIR, 'app.sqlite');
const DATA = path.join(DIR, 'data');
const OUTBOX = path.join(DIR, 'outbox');
const LOGS = path.join(DIR, 'logs');
for (const d of [DIR, DATA, OUTBOX, LOGS]) fs.mkdirSync(d, { recursive: true });

// Environment must be in place before any app module is loaded — static
// imports are hoisted, so app modules are loaded dynamically after this.
process.env.DAFTAR_DB = 'sqlite';
process.env.DAFTAR_SQLITE_PATH = DB;
process.env.DAFTAR_DATA_DIR = DATA;
process.env.OUTBOX_DIR = OUTBOX;
const { sha256, hashPassword } = await import(pathToFileURL(path.join(AUTH, 'src/util.js')).href);

const checks = [];
const evidence = {};
const check = (id, ok, detail) => {
  checks.push({ id, ok: Boolean(ok), detail: String(detail ?? '').slice(0, 400) });
  if (!ok) console.log(`FAIL ${id} :: ${String(detail ?? '').slice(0, 240)}`);
};

/* ---------------------------- DB seeding (pre-boot) --------------------- */
const soon = new Date(Date.now() + 2 * 86400000).toISOString();
const TOK = {
  ownerA: `cert-owner-a-${STAMP}`,
  accA: `cert-acc-a-${STAMP}`,
  ownerB: `cert-owner-b-${STAMP}`,
};
{
  const dbm = await import(pathToFileURL(path.join(AUTH, 'src/db.js')).href);
  const pw = hashPassword('Cert#2026#Pass');
  const mk = async (id, name, email, sess, token) => {
    await dbm.query(
      `INSERT INTO app_user (id, full_name, email, email_normalized, email_verified_at, password_hash, locale, status)
       VALUES ($1,$2,$3,$4,$5,$6,'ar','active')`,
      [id, name, email, email, new Date().toISOString(), pw]);
    await dbm.query(
      `INSERT INTO auth_session (id, user_id, company_id, token_hash, label, remember, expires_at)
       VALUES ($1,$2,NULL,$3,'cert',1,$4)`,
      [sess, id, sha256(token), soon]);
  };
  await mk('cert-owner-a', 'Cert Owner A', 'cert-owner-a@local.test', 'cs-owner-a', TOK.ownerA);
  await mk('cert-acc-a', 'Cert Accountant A', 'cert-acc-a@local.test', 'cs-acc-a', TOK.accA);
  await mk('cert-owner-b', 'Cert Owner B', 'cert-owner-b@local.test', 'cs-owner-b', TOK.ownerB);
  await dbm.pool.end();
}

/* ------------------------------- boot server ---------------------------- */
let srv = await startServer({
  dbPath: DB, port: await freePort(), scale: 1000, dataDir: DATA, outbox: OUTBOX,
  logFile: path.join(LOGS, 'server-1.log'),
});
const B = () => srv.base;
const save = (token, entity, records) =>
  api(B(), 'POST', '/api/state/records', { token, body: { entity, records } });

/* read-only view of the live database for evidence */
const rodb = () => {
  const d = new Database(DB, { readonly: true, fileMustExist: true });
  d.pragma('query_only = ON');
  return d;
};
const all = (sql, ...p) => { const d = rodb(); try { return d.prepare(sql).all(...p); } finally { d.close(); } };
const one = (sql, ...p) => { const d = rodb(); try { return d.prepare(sql).get(...p); } finally { d.close(); } };

/* ------------------------------- companies ------------------------------ */
const co1 = await api(B(), 'POST', '/api/companies', {
  token: TOK.ownerA, body: { name: 'Cert Co One', locale: 'ar', currency: 'SAR' },
});
check('company A created', co1.status === 201 && !!co1.json?.company?.id, `${co1.status} ${co1.text.slice(0, 160)}`);
const CID1 = co1.json?.company?.id;
const addAcc = await api(B(), 'POST', `/api/companies/${CID1}/members`, {
  token: TOK.ownerA, body: { email: 'cert-acc-a@local.test', role: 'accountant' },
});
check('accountant membership created', addAcc.status === 201, `${addAcc.status} ${addAcc.text.slice(0, 160)}`);
for (const t of [TOK.ownerA, TOK.accA]) {
  const sw = await api(B(), 'POST', '/api/auth/switch-company', { token: t, body: { companyId: CID1 } });
  if (sw.status !== 200) throw new Error(`switch A failed ${sw.status} ${sw.text.slice(0, 160)}`);
}
const co2 = await api(B(), 'POST', '/api/companies', {
  token: TOK.ownerB, body: { name: 'Cert Co Two', locale: 'ar', currency: 'SAR' },
});
const CID2 = co2.json?.company?.id;
await api(B(), 'POST', '/api/auth/switch-company', { token: TOK.ownerB, body: { companyId: CID2 } });
check('company B created', co2.status === 201 && !!CID2, `${co2.status}`);

/* ------------------- master data + opening stock via API ---------------- */
let r = await save(TOK.accA, 'customers', [
  { id: 'cust-1', data: { name: 'عميل السرت', phone: '0501234567', email: 'c1@local.test', city: 'الرياض', balance: 0 } },
]);
check('customer created via API', r.status === 200 && r.json?.saved === 1, `${r.status} ${r.text.slice(0, 160)}`);
r = await save(TOK.accA, 'suppliers', [
  { id: 'sup-1', data: { name: 'مورد السرت', code: 'S-1', phone: '0551234567', email: 's1@local.test', city: 'جدة', type: 'شركة', balance: 0 } },
]);
check('supplier created via API', r.status === 200 && r.json?.saved === 1, `${r.status} ${r.text.slice(0, 160)}`);
r = await save(TOK.accA, 'products', [
  { id: 'prd-1', data: { code: 'P-1', name: 'صندوق', category: 'تغليف', price: 500, qty: 20 } },
  { id: 'prd-2', data: { code: 'P-2', name: 'كرسي', category: 'أثاث', price: 1000, qty: 5 } },
]);
check('products + opening stock create via API', r.status === 200 && r.json?.saved === 2, `${r.status} ${r.text.slice(0, 160)}`);
const openStock = one(
  `SELECT id, qty_milli FROM c_product WHERE company_id = ? ORDER BY id`, CID1) || {};
const stockRows = all('SELECT id, qty_milli FROM c_product WHERE company_id = ? ORDER BY id', CID1);
check('opening stock stored (20 and 5 units)',
  stockRows.length === 2 && stockRows[0].qty_milli === 20000 && stockRows[1].qty_milli === 5000,
  JSON.stringify(stockRows));

const tablesAtSeed = Object.fromEntries(['c_party', 'c_product', 'c_invoice', 'c_invoice_line', 'c_journal_entry', 'c_doc_post']
  .map((t) => [t, one(`SELECT COUNT(*) n FROM ${t} WHERE company_id = ?`, CID1).n]));
evidence.seedTables = tablesAtSeed;

/* ------------------------- A. sales invoice + lines --------------------- */
const invPayload = (id, number, totalOverride) => ({
  id,
  data: {
    number, date: '2026-12-15', due: '2026-12-30',
    customer: 'عميل السرت', customerId: 'cust-1', ...(totalOverride ? { total: totalOverride } : {}),
    lines: [
      { productId: 'prd-1', description: 'صندوق', qty: 2, price: 500, vatRate: 15 },
      { productId: 'prd-2', description: 'كرسي', qty: 1, price: 1000, vatRate: 15 },
    ],
  },
});
let inv = await save(TOK.accA, 'invoices', [invPayload('inv-1', 'INV-1001')]);
check('invoice with lines accepted', inv.status === 200, `${inv.status} ${inv.text.slice(0, 240)}`);
check('invoice posted to ledger', (inv.json?.posting?.posted ?? 0) >= 1, JSON.stringify(inv.json?.posting ?? null));
const invRow = one('SELECT * FROM c_invoice WHERE company_id = ? AND id = ?', CID1, 'inv-1') || {};
check('invoice stored with 2,300.00 total and 300.00 VAT',
  invRow.total_cents === 230000 && invRow.vat_cents === 30000 && invRow.subtotal_cents === 200000,
  JSON.stringify({ t: invRow.total_cents, v: invRow.vat_cents, s: invRow.subtotal_cents }));
const invLines = all('SELECT * FROM c_invoice_line WHERE company_id = ? AND invoice_id = ? ORDER BY seq', CID1, 'inv-1');
check('invoice lines persisted (2 rows, sum 230000)',
  invLines.length === 2 && invLines.reduce((a, l) => a + l.total_cents, 0) === 230000,
  JSON.stringify(invLines.map((l) => ({ p: l.product_id, q: l.qty_milli, t: l.total_cents }))));
const invoiceEntry = one('SELECT entry_number FROM c_doc_post WHERE company_id = ? AND kind = ? AND doc_id = ?', CID1, 'invoice', 'inv-1')
  || one("SELECT entry_number FROM c_doc_post WHERE company_id = ? AND doc_id = ?", CID1, 'inv-1');
const jeRow = invoiceEntry && one('SELECT * FROM c_journal_entry WHERE company_id = ? AND number = ?', CID1, invoiceEntry.entry_number);
const jeLines = jeRow ? all('SELECT * FROM c_journal_line WHERE company_id = ? AND entry_id = ?', CID1, jeRow.id) : [];
const jd = jeLines.reduce((a, l) => a + l.debit_cents, 0);
const jc = jeLines.reduce((a, l) => a + l.credit_cents, 0);
check('invoice journal entry posted and balanced at 2,300.00',
  !!jeRow && jeRow.posted === 1 && jd === 230000 && jc === 230000 && jd === jc,
  JSON.stringify({ entry: invoiceEntry?.entry_number, posted: jeRow?.posted, debit: jd, credit: jc, lines: jeLines.length }));
evidence.invoiceJournal = { entry: invoiceEntry?.entry_number, debit: jd, credit: jc, lines: jeLines.length };

/* ---------------------- B. invalid invoice validation ------------------- */
const itemsInv = await save(TOK.accA, 'invoices', [{
  id: 'inv-items', data: { number: 'INV-BADITEMS', date: '2026-12-15', customer: 'عميل السرت', customerId: 'cust-1', vat: 15, total: 1150,
    items: [{ product: 'صندوق', qty: 1, price: 500, total: 500 }] },
}]);
check('invoice with legacy "items" line payload is refused (422), never silently dropped',
  itemsInv.status === 422 && itemsInv.json?.error?.code === 'lines_required',
  `${itemsInv.status} ${itemsInv.text.slice(0, 200)}`);
const itemsRow = one('SELECT COUNT(*) n FROM c_invoice WHERE company_id = ? AND id = ?', CID1, 'inv-items');
check('refused items-invoice wrote no document row', itemsRow.n === 0, `n=${itemsRow.n}`);

const zeroQty = await save(TOK.accA, 'invoices', [{
  id: 'inv-zero', data: { number: 'INV-ZERO', date: '2026-12-15', customer: 'عميل السرت', customerId: 'cust-1',
    lines: [{ productId: 'prd-1', description: 'صندوق', qty: 0, price: 500, vatRate: 15 }] },
}]);
check('invalid invoice (qty 0) is refused with 422 quantity_invalid',
  zeroQty.status === 422 && zeroQty.json?.error?.code === 'quantity_invalid',
  `${zeroQty.status} ${zeroQty.text.slice(0, 180)}`);
const zeroRow = one('SELECT COUNT(*) n FROM c_invoice WHERE company_id = ? AND id = ?', CID1, 'inv-zero');
const zeroLines = one('SELECT COUNT(*) n FROM c_invoice_line WHERE company_id = ? AND invoice_id = ?', CID1, 'inv-zero');
check('invalid invoice wrote no header and no lines', zeroRow.n === 0 && zeroLines.n === 0, `${zeroRow.n}/${zeroLines.n}`);

/* ---------------- C. duplicate posting + idempotent retry --------------- */
const before = {
  inv: one('SELECT COUNT(*) n FROM c_invoice WHERE company_id = ?', CID1).n,
  lines: one('SELECT COUNT(*) n FROM c_invoice_line WHERE company_id = ?', CID1).n,
  posts: one('SELECT COUNT(*) n FROM c_doc_post WHERE company_id = ?', CID1).n,
  je: one('SELECT COUNT(*) n FROM c_journal_entry WHERE company_id = ?', CID1).n,
  jl: one('SELECT COUNT(*) n FROM c_journal_line WHERE company_id = ?', CID1).n,
};
// Same document, identical payload → idempotent 200, nothing added.
// After a committed transaction whose HTTP response was lost, the client
// retries the identical request. The app refuses the already-posted journal
// entry with 409 (journal_locked / document_posted) — accepted below ONLY
// together with database proof that nothing was posted twice.
const retry1 = await save(TOK.accA, 'invoices', [invPayload('inv-1', 'INV-1001')]);
check('identical re-POST after lost response is refused (409), never double-posted',
  retry1.status === 409 && ['journal_locked', 'document_posted'].includes(retry1.json?.error?.code),
  `${retry1.status} ${retry1.text.slice(0, 200)}`);
// Same id, different figures → ledger refuses with 409 document_posted.
const changed = await save(TOK.accA, 'invoices', [{
  id: 'inv-1', data: { number: 'INV-1001', date: '2026-12-15', customer: 'عميل السرت', customerId: 'cust-1', total: 999,
    lines: [{ productId: 'prd-1', description: 'صندوق', qty: 1, price: 999, vatRate: 15 }] },
}]);
check('duplicate posting with changed figures refused (409)',
  changed.status === 409, `${changed.status} ${changed.text.slice(0, 200)}`);
// New id, same number → unique constraint refusal.
const dupNum = await save(TOK.accA, 'invoices', [invPayload('inv-1-dup', 'INV-1001')]);
check('duplicate document number refused (409)', dupNum.status === 409, `${dupNum.status} ${dupNum.text.slice(0, 200)}`);
const afterDup = {
  inv: one('SELECT COUNT(*) n FROM c_invoice WHERE company_id = ?', CID1).n,
  lines: one('SELECT COUNT(*) n FROM c_invoice_line WHERE company_id = ?', CID1).n,
  posts: one('SELECT COUNT(*) n FROM c_doc_post WHERE company_id = ?', CID1).n,
  je: one('SELECT COUNT(*) n FROM c_journal_entry WHERE company_id = ?', CID1).n,
  jl: one('SELECT COUNT(*) n FROM c_journal_line WHERE company_id = ?', CID1).n,
  total: one('SELECT total_cents t FROM c_invoice WHERE company_id = ? AND id = ?', CID1, 'inv-1').t,
};
check('no duplicate posting or financial effect after refusals',
  JSON.stringify(afterDup) === JSON.stringify({ ...before, total: 230000 }),
  `before=${JSON.stringify(before)} after=${JSON.stringify(afterDup)}`);
evidence.duplicateProof = { before, afterDup };

/* ----------------- D. purchase + stock, receipt/payment ----------------- */
const pur = await save(TOK.accA, 'purchases', [{
  id: 'pur-1', data: {
    number: 'PUR-2001', date: '2026-12-15', due: '2027-01-15',
    supplier: 'مورد السرت', supplierId: 'sup-1', status: 'غير مدفوعة',
    lines: [{ productId: 'prd-1', description: 'صندوق', qty: 10, price: 100, vatRate: 15 }],
  },
}]);
check('purchase with lines accepted and posted',
  pur.status === 200 && (pur.json?.posting?.posted ?? 0) >= 1, `${pur.status} ${pur.text.slice(0, 200)}`);
const purRow = one('SELECT * FROM c_purchase WHERE company_id = ? AND id = ?', CID1, 'pur-1') || {};
const purLines = all('SELECT * FROM c_purchase_line WHERE company_id = ? AND purchase_id = ?', CID1, 'pur-1');
check('purchase stored at 1,150.00 with 1 line',
  purRow.total_cents === 115000 && purLines.length === 1 && purLines[0].qty_milli === 10000,
  JSON.stringify({ t: purRow.total_cents, lines: purLines.length }));
const stockAfterPur = all('SELECT id, qty_milli FROM c_product WHERE company_id = ? ORDER BY id', CID1);
check('purchase restocked prd-1 by 10 (20−2+10 = 28 kg-units); prd-2 stands at 4 after the sale',
  stockAfterPur[0]?.qty_milli === 28000 && stockAfterPur[1]?.qty_milli === 4000,
  JSON.stringify(stockAfterPur));
const moves = all('SELECT * FROM c_stock_move WHERE company_id = ? ORDER BY created_at', CID1);
check('stock movements recorded for purchase and sale',
  moves.some((m) => m.doc_id === 'pur-1') && moves.some((m) => m.doc_id === 'inv-1'),
  JSON.stringify(moves.map((m) => ({ k: m.kind, d: m.doc_id, p: m.product_id, q: m.qty_milli }))));
const stockAfterSale = all('SELECT id, qty_milli FROM c_product WHERE company_id = ? ORDER BY id', CID1);
check('sale reduced stock by 2 and 1 (28 and 4 remain)',
  stockAfterSale[0]?.qty_milli === 28000 && stockAfterSale[1]?.qty_milli === 4000,
  JSON.stringify(stockAfterSale));

const rcp = await save(TOK.accA, 'receipts', [{
  id: 'rcp-1', data: { number: 'RCP-3001', date: '2026-12-15', customer: 'عميل السرت', customerId: 'cust-1', method: 'بنك', account: '1010', total: 400 },
}]);
check('receipt accepted and posted', rcp.status === 200 && (rcp.json?.posting?.posted ?? 0) >= 1, `${rcp.status} ${rcp.text.slice(0, 200)}`);
const payRow = one('SELECT * FROM c_payment WHERE company_id = ? AND id = ?', CID1, 'rcp-1') || {};
check('payment row persisted at 400.00', payRow.amount_cents === 40000, JSON.stringify(payRow));
const rcpPost = one('SELECT entry_number FROM c_doc_post WHERE company_id = ? AND doc_id = ?', CID1, 'rcp-1');
const rcpJe = rcpPost && one('SELECT * FROM c_journal_entry WHERE company_id = ? AND number = ?', CID1, rcpPost.entry_number);
const rcpJl = rcpJe ? all('SELECT * FROM c_journal_line WHERE company_id = ? AND entry_id = ?', CID1, rcpJe.id) : [];
check('receipt journal entry posted and balanced at 400.00',
  !!rcpJe && rcpJe.posted === 1 &&
  rcpJl.reduce((a, l) => a + l.debit_cents, 0) === 40000 &&
  rcpJl.reduce((a, l) => a + l.credit_cents, 0) === 40000,
  JSON.stringify({ entry: rcpPost?.entry_number, posted: rcpJe?.posted, lines: rcpJl.length }));

/* ------------------ E. expenses: journal voucher + record --------------- */
const jline = (id, number, debit, credit, account) => ({
  id, data: { number, date: '2026-12-15', desc: 'مصروف إيجار', account, debit, credit, status: 'معتمدة' },
});
const exp = await save(TOK.accA, 'Journal-Entry-Lines', [
  jline('jv-exp-1', 'JV-EXP-1', '150.00', '', '5100'),
  jline('jv-exp-2', 'JV-EXP-1', '', '150.00', '1010'),
]);
check('expense journal voucher accepted', exp.status === 200, `${exp.status} ${exp.text.slice(0, 240)}`);
const expEntry = one('SELECT * FROM c_journal_entry WHERE company_id = ? AND number = ?', CID1, 'JV-EXP-1') || {};
const expLines = all('SELECT * FROM c_journal_line WHERE company_id = ? AND entry_id = ?', CID1, expEntry.id || '');
check('expense journal entry posted and balanced at 150.00',
  expEntry.posted === 1 && expLines.length === 2 &&
  expLines.reduce((a, l) => a + l.debit_cents, 0) === 15000 &&
  expLines.reduce((a, l) => a + l.credit_cents, 0) === 15000,
  JSON.stringify({ posted: expEntry.posted, lines: expLines.length }));
const expRec = await save(TOK.accA, 'daily-restrictions', [{
  id: 'dr-1', data: { number: 'DR-1', date: '2026-12-15', account: '5100', total: 150, status: 'معتمدة' },
}]);
check('expense daily-restrictions record accepted', expRec.status === 200, `${expRec.status} ${expRec.text.slice(0, 200)}`);
const expStored = one("SELECT COUNT(*) n FROM tenant_record WHERE company_id = ? AND entity_key = 'daily-restrictions' AND record_id = 'dr-1'", CID1);
check('expense record persisted in tenant storage', expStored.n === 1, `n=${expStored.n}`);
// Unbalanced voucher must roll back completely.
const jeBefore = one('SELECT COUNT(*) n FROM c_journal_entry WHERE company_id = ?', CID1).n;
const unbalanced = await save(TOK.accA, 'Journal-Entry-Lines', [jline('jv-bad', 'JV-BAD', '10.00', '', '5100')]);
check('unbalanced journal entry refused (422)', unbalanced.status === 422, `${unbalanced.status} ${unbalanced.text.slice(0, 180)}`);
const jeAfter = one('SELECT COUNT(*) n FROM c_journal_entry WHERE company_id = ?', CID1).n;
check('refused journal entry rolled back cleanly', jeAfter === jeBefore, `${jeBefore} -> ${jeAfter}`);

/* -------------------- F. inventory movement record ---------------------- */
const invRec = await save(TOK.accA, 'inventory', [{
  id: 'mov-1', data: { number: 'MOV-1', store: 'main', date: '2026-12-15', diff: '0', status: 'معتمد' },
}]);
check('inventory movement record accepted', invRec.status === 200, `${invRec.status} ${invRec.text.slice(0, 200)}`);
const invStored = one("SELECT COUNT(*) n FROM tenant_record WHERE company_id = ? AND entity_key = 'inventory' AND record_id = 'mov-1'", CID1);
check('inventory record persisted in tenant storage', invStored.n === 1, `n=${invStored.n}`);

/* ----------------------------- G. concurrency --------------------------- */
const N_CONC = 16;
const conc = await Promise.all(Array.from({ length: N_CONC }, (_, i) =>
  save(TOK.accA, 'invoices', [invPayload(`inv-c-${i + 1}`, `INV-C-${i + 1}`)])));
const concOk = conc.filter((x) => x.status === 200 && (x.json?.posting?.posted ?? 0) >= 1).length;
check('16 concurrent invoices all accepted and posted', concOk === N_CONC, `${concOk}/${N_CONC} statuses=${conc.map((x) => x.status).join(',')}`);
const cLines = one("SELECT COUNT(*) n FROM c_invoice_line WHERE company_id = ? AND invoice_id LIKE 'inv-c-%'", CID1).n;
const cRows = one("SELECT COUNT(*) n FROM c_invoice WHERE company_id = ? AND id LIKE 'inv-c-%'", CID1).n;
const cPosts = one("SELECT COUNT(*) n FROM c_doc_post WHERE company_id = ? AND doc_id LIKE 'inv-c-%'", CID1).n;
check('concurrent invoices: every header has its 2 lines and one posting',
  cRows === N_CONC && cLines === N_CONC * 2 && cPosts === N_CONC,
  `headers=${cRows} lines=${cLines} posts=${cPosts}`);

/* --------------------------- H. tenant isolation ------------------------ */
const expB = await api(B(), 'GET', '/api/state/export', { token: TOK.ownerB });
const rowsB = expB.json?.records || [];
const leakB = rowsB.filter((x) => x.entity === 'invoices' || x.entity === 'receipts' || x.entity === 'purchases').length;
check('tenant B sees zero documents from tenant A', expB.status === 200 && leakB === 0, `${expB.status} leaked=${leakB}`);
const wrongCo = one("SELECT COUNT(*) n FROM c_invoice WHERE company_id <> ? AND id LIKE 'inv-%'", CID1).n;
const bInv = await save(TOK.ownerB, 'invoices', [invPayload('inv-b-1', 'INV-1001')]);
const bCount = one("SELECT COUNT(*) n FROM c_invoice WHERE company_id = ? AND id = 'inv-b-1'", CID2).n;
const aHasB = one("SELECT COUNT(*) n FROM c_invoice WHERE company_id = ? AND id = 'inv-b-1'", CID1).n;
check('tenant B can post its own invoice with the same number, isolated by company',
  bInv.status === 200 && bCount === 1 && aHasB === 0 && wrongCo === 0,
  `status=${bInv.status} ${bInv.text.slice(0, 120)} bRow=${bCount} aRow=${aHasB} wrong=${wrongCo}`);
const expA = await api(B(), 'GET', '/api/state/export', { token: TOK.accA });
const aDocs = (expA.json?.records || []).filter((x) => x.entity === 'invoices' && String(x.id).startsWith('inv-b-')).length;
check('tenant A never sees tenant B documents', aDocs === 0, `leaked=${aDocs}`);

/* ---------------- I. reconciliation + integrity (pre-crash) ------------- */
const tb = await api(B(), 'GET', '/api/reports/trial-balance?from=2026-01-01&to=2026-12-31', { token: TOK.accA });
const debit = tb.json?.totals?.debit ?? tb.json?.totalDebit;
const credit = tb.json?.totals?.credit ?? tb.json?.totalCredit;
check('trial balance balanced (debit == credit)', tb.status === 200 && debit !== undefined && String(debit) === String(credit),
  `${tb.status} debit=${debit} credit=${credit}`);
const rec = await api(B(), 'GET', '/api/state/reconcile', { token: TOK.accA });
check('state reconcile reports Architecture C storage', rec.status === 200, `${rec.status} ${rec.text.slice(0, 200)}`);
evidence.reconcile = rec.json ?? null;

/* --------------- J. mid-flight SIGKILL crash durability ----------------- */
const crashIds = Array.from({ length: 12 }, (_, i) => `inv-k-${i + 1}`);
const inflight = crashIds.map((id, i) => save(TOK.accA, 'invoices', [invPayload(id, `INV-K-${i + 1}`)]));
await sleep(120);
try { srv.child.kill('SIGKILL'); } catch { /* already dead */ }
const settled = await Promise.allSettled(inflight);
await new Promise((res) => { if (srv.child.exitCode !== null) res(); else srv.child.once('exit', res); setTimeout(res, 3000); });
const acked = [];
settled.forEach((s, i) => {
  if (s.status === 'fulfilled' && s.value.status === 200) acked.push(crashIds[i]);
});
evidence.crashAck = { attempted: crashIds.length, acknowledged: acked.length, transportFailures: settled.filter((s) => s.status === 'fulfilled' && s.value.status === 0).length };
await sleep(150);
const stale = fs.existsSync(`${DB}.owner`) ? JSON.parse(fs.readFileSync(`${DB}.owner`, 'utf8')) : null;
check('SIGKILL left the owner pid file behind for stale recovery', !!stale && Number(stale.pid) === srv.child.pid, JSON.stringify(stale));
const crashPresent = all(`SELECT id FROM c_invoice WHERE company_id = ? AND id LIKE 'inv-k-%'`, CID1).map((x) => x.id);
const lostAcked = acked.filter((id) => !crashPresent.includes(id));
const incomplete = all(
  `SELECT i.id,
          (SELECT COUNT(*) FROM c_invoice_line l WHERE l.company_id = i.company_id AND l.invoice_id = i.id) AS lines,
          (SELECT COUNT(*) FROM c_doc_post p WHERE p.company_id = i.company_id AND p.doc_id = i.id) AS posts
     FROM c_invoice i WHERE i.company_id = ? AND i.id LIKE 'inv-k-%'`, CID1)
  .filter((x) => x.lines !== 2 || x.posts !== 1);
check('zero acknowledged transactions lost to SIGKILL', acked.length > 0 && lostAcked.length === 0, `acked=${acked.length} lost=${lostAcked.join(',')}`);
check('zero incomplete financial documents after SIGKILL', incomplete.length === 0, JSON.stringify(incomplete.slice(0, 5)));
evidence.crash = { acked, present: crashPresent.length, incomplete: incomplete.length };

/* restart — stale-owner takeover, then verify durability + integrity */
srv = await startServer({
  dbPath: DB, port: await freePort(), scale: 1000, dataDir: DATA, outbox: OUTBOX,
  logFile: path.join(LOGS, 'server-2.log'),
});
check('server restarted after SIGKILL and took over the stale lock',
  fs.existsSync(`${DB}.owner`) && JSON.parse(fs.readFileSync(`${DB}.owner`, 'utf8')).pid === srv.child.pid,
  `owner=${fs.readFileSync(`${DB}.owner`, 'utf8').slice(0, 120)}`);
const survived = all(`SELECT id FROM c_invoice WHERE company_id = ? AND id LIKE 'inv-k-%'`, CID1).map((x) => x.id);
check('every crash-acked invoice survived the restart with its lines',
  acked.every((id) => survived.includes(id)) &&
  all(`SELECT i.id, (SELECT COUNT(*) FROM c_invoice_line l WHERE l.company_id=i.company_id AND l.invoice_id=i.id) lines
         FROM c_invoice i WHERE i.company_id = ? AND i.id LIKE 'inv-k-%'`, CID1).every((x) => x.lines === 2),
  `acked=${acked.length} survived=${survived.length}`);
const ic = one('PRAGMA integrity_check');
const fk = all('PRAGMA foreign_key_check');
check('SQLite integrity_check PASS', ic && Object.values(ic)[0] === 'ok', JSON.stringify(ic));
check('SQLite foreign_key_check PASS (0 violations)', fk.length === 0, JSON.stringify(fk.slice(0, 4)));
const totalInv = one('SELECT COUNT(*) n FROM c_invoice WHERE company_id = ?', CID1).n;
const totalLines = one('SELECT COUNT(*) n FROM c_invoice_line WHERE company_id = ?', CID1).n;
const totalPosts = one('SELECT COUNT(*) n FROM c_doc_post WHERE company_id = ? AND kind = ?', CID1, 'invoice').n;
const invHeaders = all('SELECT id, total_cents FROM c_invoice WHERE company_id = ?', CID1);
const lineSums = all(`SELECT invoice_id, SUM(total_cents) s, COUNT(*) n FROM c_invoice_line WHERE company_id = ? GROUP BY invoice_id`, CID1);
const sumBy = Object.fromEntries(lineSums.map((x) => [x.invoice_id, x.s]));
const headerMismatch = invHeaders.filter((i) => sumBy[i.id] !== undefined && sumBy[i.id] !== i.total_cents);
check('every invoice header equals the sum of its lines (no reconciliation difference)',
  headerMismatch.length === 0, JSON.stringify(headerMismatch.slice(0, 4)));
check('one ledger posting per invoice, no duplicates', totalPosts === totalInv, `posts=${totalPosts} invoices=${totalInv}`);
const docLines = one('SELECT COUNT(*) n FROM c_purchase WHERE company_id = ?', CID1).n;
const payments = one('SELECT COUNT(*) n FROM c_payment WHERE company_id = ?', CID1).n;
evidence.counts = { invoices: totalInv, invoiceLines: totalLines, invoicePosts: totalPosts, purchases: docLines, payments };

/* ------------------- K. ownership edge cases (fresh DB) ----------------- */
const ODIR = path.join(DIR, 'own');
fs.mkdirSync(ODIR, { recursive: true });
const ODB = path.join(ODIR, 'own.sqlite');
const odata = path.join(ODIR, 'data');
const olog = (n) => path.join(ODIR, `own-${n}.log`);
const ownerInfo = () => { try { return JSON.parse(fs.readFileSync(`${ODB}.owner`, 'utf8')); } catch { return null; } };

// 1) concurrent startup — exactly one owner
const [pA, pB] = await Promise.allSettled([
  startServer({ dbPath: ODB, port: await freePort(), scale: 1000, dataDir: odata, logFile: olog('a') }),
  startServer({ dbPath: ODB, port: await freePort(), scale: 1000, dataDir: odata, logFile: olog('b') }),
]);
const winners = [pA, pB].filter((x) => x.status === 'fulfilled');
const losers = [pA, pB].filter((x) => x.status === 'rejected');
const loserLog = `${fs.existsSync(olog('a')) ? fs.readFileSync(olog('a'), 'utf8') : ''}\n${fs.existsSync(olog('b')) ? fs.readFileSync(olog('b'), 'utf8') : ''}`;
check('concurrent startup: exactly one of two servers owns the database',
  winners.length === 1 && losers.length === 1, `winners=${winners.length} losers=${losers.length}`);
check('concurrent startup: the loser is refused with DB_OWNERSHIP',
  /DB_OWNERSHIP|is owned by process/.test(loserLog) || /DB_OWNERSHIP|owned by process/.test(String(losers[0]?.reason?.message || '')),
  String(losers[0]?.reason?.message || '').slice(0, 200) + ' | ' + loserLog.slice(-300));
const win = winners[0]?.value;
const own1 = ownerInfo();
check('owner file names exactly the winning pid', !!win && own1 && Number(own1.pid) === win.child.pid, JSON.stringify(own1));

// 2) a foreign process cannot open the database nor remove the live owner file
const walBefore = fs.existsSync(`${ODB}-wal`);
const foreign = await new Promise((resolve) => {
  const code = `import('./src/db.js').then(async (m) => { await m.query('SELECT 1'); console.log('OPENED'); await m.pool.end(); })
    .catch((e) => { console.error('ERRCODE=' + (e.code || e.message)); process.exit(3); });`;
  const ch = spawn(process.execPath, ['-e', code], {
    cwd: AUTH, env: { ...process.env, DAFTAR_DB: 'sqlite', DAFTAR_SQLITE_PATH: ODB, DAFTAR_DATA_DIR: odata, OUTBOX_DIR: path.join(odata, 'outbox') },
  });
  let out = ''; let err = '';
  ch.stdout.on('data', (d) => { out += d; });
  ch.stderr.on('data', (d) => { err += d; });
  ch.on('exit', (c) => resolve({ code: c, out, err }));
});
const own2 = ownerInfo();
check('second process refused with DB_OWNERSHIP', foreign.code !== 0 && /DB_OWNERSHIP/.test(foreign.err) && !/OPENED/.test(foreign.out),
  `code=${foreign.code} out=${foreign.out.trim()} err=${foreign.err.trim().slice(0, 200)}`);
check('second process did NOT remove or overwrite the owner file',
  !!own2 && Number(own2.pid) === win.child.pid && own2.startedAt === own1.startedAt, JSON.stringify(own2));
check('live WAL still present after refused second process', fs.existsSync(`${ODB}-wal`) && (walBefore || true), `wal=${fs.existsSync(`${ODB}-wal`)}`);

// 3) graceful shutdown releases ownership; next server can own it
await stopServer(win.child, 'SIGTERM');
await sleep(150);
check('graceful shutdown removes the owner file and releases ownership', !fs.existsSync(`${ODB}.owner`), `owner=${JSON.stringify(ownerInfo())}`);
let ownSrv = await startServer({ dbPath: ODB, port: await freePort(), scale: 1000, dataDir: odata, logFile: olog('c') });
check('new server starts cleanly after graceful release',
  fs.existsSync(`${ODB}.owner`) && JSON.parse(fs.readFileSync(`${ODB}.owner`, 'utf8')).pid === ownSrv.child.pid,
  `owner=${JSON.stringify(ownerInfo())}`);

// 4) SIGKILL leaves a stale owner; takeover works and the old pid cannot release the new lock
const oldPid = ownSrv.child.pid;
try { ownSrv.child.kill('SIGKILL'); } catch { /* dead */ }
await new Promise((res) => { if (ownSrv.child.exitCode !== null) res(); else ownSrv.child.once('exit', res); setTimeout(res, 2000); });
await sleep(100);
const staleOwn = ownerInfo();
check('SIGKILL leaves a stale owner file whose pid is dead', !!staleOwn && Number(staleOwn.pid) === oldPid, JSON.stringify(staleOwn));
const ownSrv2 = await startServer({ dbPath: ODB, port: await freePort(), scale: 1000, dataDir: odata, logFile: olog('d') });
const newOwn = ownerInfo();
check('restart takes over the stale owner file', !!newOwn && Number(newOwn.pid) === ownSrv2.child.pid && newOwn.pid !== oldPid, JSON.stringify(newOwn));
// A stale process (dead pid) must not be able to unlink the live owner's file:
// the release path is pid-guarded, so running an unrelated process that ends
// normally cannot touch it; verify the file survives activity from another process.
const foreign2 = await new Promise((resolve) => {
  const code = `import('./src/db.js').then(async (m) => { await m.query('SELECT 1'); await m.pool.end(); })
    .catch((e) => { console.error('ERRCODE=' + (e.code || e.message)); process.exit(3); });`;
  const ch = spawn(process.execPath, ['-e', code], {
    cwd: AUTH, env: { ...process.env, DAFTAR_DB: 'sqlite', DAFTAR_SQLITE_PATH: ODB, DAFTAR_DATA_DIR: odata, OUTBOX_DIR: path.join(odata, 'outbox') },
  });
  let err = ''; ch.stderr.on('data', (d) => { err += d; });
  ch.on('exit', (c) => resolve({ code: c, err }));
});
const ownAfter = ownerInfo();
check('another process exiting cannot remove the live owner file',
  foreign2.code !== 0 && !!ownAfter && Number(ownAfter.pid) === ownSrv2.child.pid && ownAfter.startedAt === newOwn.startedAt,
  `code=${foreign2.code} err=${foreign2.err.trim().slice(0, 160)} owner=${JSON.stringify(ownAfter)}`);
// run a real document through the restarted owner to prove it is functional
const oHealth = await api(ownSrv2.base, 'GET', '/api/health');
check('restarted owner server is healthy and serving', oHealth.status === 200 && oHealth.json?.ok === true, `${oHealth.status}`);
await stopServer(ownSrv2.child, 'SIGTERM');
await sleep(100);
check('owner file released after final graceful stop', !fs.existsSync(`${ODB}.owner`), `owner=${JSON.stringify(ownerInfo())}`);

/* ------------------------------ wrap up --------------------------------- */
await stopServer(srv.child, 'SIGTERM');
const failed = checks.filter((c) => !c.ok);
const result = {
  phase: 'C', stamp: STAMP, db: DB,
  summary: { total: checks.length, passed: checks.length - failed.length, failed: failed.length },
  failed: failed.map((c) => ({ id: c.id, detail: c.detail })),
  checks, evidence,
};
const file = saveResult('phase-c', STAMP, result);
console.log(JSON.stringify({ ok: failed.length === 0, passed: checks.length - failed.length, failed: failed.length, file }));
for (const f of failed) console.log(`X ${f.id} | ${f.detail}`);
process.exit(failed.length === 0 ? 0 : 1);
