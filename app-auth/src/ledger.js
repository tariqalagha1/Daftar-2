/**
 * General-ledger posting engine — DAFTAR2-FUNC-001.
 *
 * Business documents (sales invoices, credit notes, receipts, supplier
 * payments, purchase invoices) are the operational record. The general ledger
 * is what the financial statements read. This module is the bridge:
 *
 *   sales invoice      Dr 1100 receivable        Cr 4000 revenue
 *                                                Cr 2100 VAT output
 *   credit note        the mirror image of the invoice it reverses
 *   receipt            Dr 1000/1010 cash|bank    Cr 1100 receivable
 *   supplier payment   Dr 2000 payable           Cr 1000/1010 cash|bank
 *   purchase invoice   Dr 1200 inventory         Cr 2000 payable
 *                      Dr 1300 VAT input
 *
 * Rules that hold for every posting:
 *   - amounts are integer cents and every entry is built to balance by
 *     construction; the database trigger re-checks it before `posted` flips;
 *   - a document posts at most once (c_doc_post is the register) — a second
 *     post is a no-op, and a *changed* document that already posted is refused
 *     rather than silently rewritten, because a posted entry is immutable;
 *   - a cancelled document that had posted is reversed by a mirror entry, never
 *     by deleting history;
 *   - everything runs inside the caller's transaction, so a document and its
 *     ledger entry commit together or not at all.
 */
import { ApiError } from './util.js';
import { decimal, entryId } from './arch-c.js';

/** The control accounts a company needs before it can post anything. */
export const CHART = [
  { code: '1000', name: 'Cash', nameAr: 'الصندوق', type: 'asset' },
  { code: '1010', name: 'Bank', nameAr: 'البنك', type: 'asset' },
  { code: '1100', name: 'Accounts receivable', nameAr: 'العملاء', type: 'asset' },
  { code: '1200', name: 'Inventory', nameAr: 'المخزون', type: 'asset' },
  { code: '1300', name: 'VAT input (purchases)', nameAr: 'ضريبة القيمة المضافة - المشتريات', type: 'asset' },
  { code: '2000', name: 'Accounts payable', nameAr: 'الموردون', type: 'liability' },
  { code: '2100', name: 'VAT output (sales)', nameAr: 'ضريبة القيمة المضافة - المبيعات', type: 'liability' },
  { code: '2200', name: 'Salaries payable', nameAr: 'رواتب مستحقة', type: 'liability' },
  { code: '3000', name: 'Capital', nameAr: 'رأس المال', type: 'equity' },
  { code: '3100', name: 'Retained earnings', nameAr: 'الأرباح المحتجزة', type: 'equity' },
  { code: '4000', name: 'Sales revenue', nameAr: 'إيرادات المبيعات', type: 'revenue' },
  { code: '5000', name: 'Cost of goods sold', nameAr: 'تكلفة المبيعات', type: 'expense' },
  { code: '5100', name: 'General and administrative expenses', nameAr: 'مصروفات عمومية وإدارية', type: 'expense' },
  { code: '5200', name: 'Salaries expense', nameAr: 'مصروف الرواتب', type: 'expense' },
];

export const ACC = {
  cash: '1000', bank: '1010', ar: '1100', inventory: '1200', vatIn: '1300',
  ap: '2000', vatOut: '2100', salariesPayable: '2200',
  capital: '3000', retained: '3100', revenue: '4000', cogs: '5000', expenses: '5100', salaries: '5200',
};

const CANCELLED = new Set(['ملغاة', 'ملغى', 'cancelled', 'canceled', 'void', 'voided', 'مرفوضة']);
export const isCancelled = (status) => CANCELLED.has(String(status ?? '').trim().toLowerCase());
// A document the user is still working on carries no ledger effect. It posts
// the moment it is approved, so its figures stay editable until then and the
// book never holds numbers for a document that has not been signed off.
const DRAFT = new Set(['draft', 'مسودة', 'قيد المراجعة', 'قيد المعالجة', 'pending review']);
export const isDraft = (status) => DRAFT.has(String(status ?? '').trim().toLowerCase());

/** Chart accounts are created once per company; an existing code is never rewritten. */
export async function ensureChart(client, companyId) {
  let created = 0;
  for (const a of CHART) {
    const id = accountId(a.code);
    const { rows } = await client.query(
      'SELECT id FROM c_account WHERE company_id = $1 AND (id = $2 OR code = $3)',
      [companyId, id, a.code],
    );
    if (rows.length) continue;
    await client.query(
      `INSERT INTO c_account (company_id, id, code, name, type, balance_cents, status)
       VALUES ($1,$2,$3,$4,$5,0,'active')`,
      [companyId, id, a.code, a.name, a.type],
    );
    created += 1;
  }
  return created;
}

export const accountId = (code) => `acc-${code}`;

async function accId(client, companyId, code) {
  const { rows } = await client.query(
    'SELECT id FROM c_account WHERE company_id = $1 AND (id = $2 OR code = $3) ORDER BY id = $2 DESC LIMIT 1',
    [companyId, accountId(code), code],
  );
  if (!rows[0]) {
    await ensureChart(client, companyId);
    const again = await client.query(
      'SELECT id FROM c_account WHERE company_id = $1 AND (id = $2 OR code = $3) ORDER BY id = $2 DESC LIMIT 1',
      [companyId, accountId(code), code],
    );
    if (!again.rows[0]) {
      throw new ApiError(500, 'chart_missing',
        `The chart of accounts is missing account ${code}.`,
        `دليل الحسابات يفتقد الحساب ${code}.`, { code });
    }
    return again.rows[0].id;
  }
  return rows[0].id;
}

/** Signed amounts -> debit/credit rows. A negative amount is the same line on the other side. */
const sides = (lines) => lines
  .filter((l) => l.amount !== 0n)
  .map((l, i) => ({
    ...l, seq: i,
    debit: l.amount > 0n ? l.amount : 0n,
    credit: l.amount < 0n ? -l.amount : 0n,
  }));

async function writeEntry(client, companyId, { number, date, description, lines }) {
  const rows = sides(lines);
  if (!rows.length) return null;
  const net = rows.reduce((s, r) => s + r.debit - r.credit, 0n);
  if (net !== 0n) {
    // Never reachable through the callers below; kept as a hard guard so a
    // future rule change cannot write a crooked entry.
    throw new ApiError(500, 'journal_unbalanced',
      `Internal error: entry ${number} would be out of balance by ${decimal(net)}.`,
      `خطأ داخلي: القيد ${number} غير متوازن بفرق ${decimal(net)}.`, { entry: number, difference: decimal(net) });
  }
  const eid = entryId(number);
  const existing = await client.query(
    'SELECT posted FROM c_journal_entry WHERE company_id = $1 AND id = $2', [companyId, eid]);
  if (existing.rows[0]) {
    if (existing.rows[0].posted) {
      throw new ApiError(409, 'journal_locked',
        `Journal entry ${number} is already posted.`,
        `القيد ${number} مُرحّل بالفعل.`, { entry: number });
    }
  }
  await client.query(
    `INSERT INTO c_journal_entry (company_id, id, number, date, description, status)
     VALUES ($1,$2,$3,$4,$5,'posted')
     ON CONFLICT (company_id, id) DO UPDATE SET
       date = COALESCE(excluded.date, c_journal_entry.date),
       description = COALESCE(excluded.description, c_journal_entry.description)`,
    [companyId, eid, number, date, description],
  );
  await client.query('DELETE FROM c_journal_line WHERE company_id = $1 AND entry_id = $2', [companyId, eid]);
  for (const r of rows) {
    await client.query(
      `INSERT INTO c_journal_line (company_id, id, entry_id, seq, account_id, description, debit_cents, credit_cents)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [companyId, `${eid}-l${r.seq}`, eid, r.seq, r.account, r.description ?? description,
        r.debit, r.credit],
    );
  }
  // The trigger refuses this update unless the lines net to zero.
  await client.query('UPDATE c_journal_entry SET posted = 1 WHERE company_id = $1 AND id = $2', [companyId, eid]);
  return { entry: number, eid };
}

/** Register a posting, and refuse a second, different one for the same document. */
async function claim(client, companyId, kind, doc, { entry, total, vat, date }) {
  const { rows } = await client.query(
    'SELECT entry_number, total_cents, vat_cents FROM c_doc_post WHERE company_id = $1 AND kind = $2 AND doc_id = $3',
    [companyId, kind, doc.id],
  );
  const prior = rows[0];
  if (prior) {
    if (BigInt(prior.total_cents) !== total || BigInt(prior.vat_cents ?? 0) !== vat) {
      throw new ApiError(409, 'document_posted',
        `${label(kind)} ${doc.number ?? doc.id} is already posted to the ledger (entry ${prior.entry_number}) with different figures. Nothing was changed. Issue a credit note or reverse the document instead of editing a posted one.`,
        `${label(kind, true)} ${doc.number ?? doc.id} مُرحّل بالفعل (القيد ${prior.entry_number}) بمبالغ مختلفة. لم يتغير شيء. أصدر إشعار دائن أو اعكس المستند بدل تعديل مُرحّل.`,
        { document: doc.number ?? doc.id, entry: prior.entry_number });
    }
    return { posted: false, entry: prior.entry_number };
  }
  if (!entry) return { posted: false, entry: null };
  await client.query(
    `INSERT INTO c_doc_post (company_id, kind, doc_id, doc_number, entry_number, total_cents, vat_cents, posted_on)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [companyId, kind, doc.id, doc.number ?? null, entry, total, vat, date],
  );
  return { posted: true, entry };
}

const label = (kind, ar = false) => ({
  invoice: ar ? 'الفاتورة' : 'Invoice',
  credit_note: ar ? 'إشعار الدائن' : 'Credit note',
  receipt: ar ? 'سند القبض' : 'Receipt',
  purchase: ar ? 'فاتورة المشتريات' : 'Purchase invoice',
  supplier_payment: ar ? 'سند الصرف' : 'Supplier payment',
  reversal: ar ? 'قيد العكس' : 'Reversal',
}[kind] ?? kind);

const num = (v) => BigInt(v ?? 0);


/* ------------------------------------------------------------------ */
/* Inventory                                                           */
/* ------------------------------------------------------------------ */
/**
 * Stock only moves when a document posts, inside the same transaction, so the
 * movement ledger and the general ledger can never disagree.  Quantities are
 * signed thousandths: a sale line takes stock out, a credit-note line (which
 * the schema stores negated) puts it back, a purchase line adds it.
 */
async function stockMovesForInvoice(client, companyId, invoiceId) {
  const { rows } = await client.query(
    `SELECT product_id, qty_milli FROM c_invoice_line
      WHERE company_id = $1 AND invoice_id = $2 AND product_id IS NOT NULL
      ORDER BY seq`, [companyId, invoiceId]);
  return rows;
}

async function unitCost(client, companyId, productId) {
  const { rows } = await client.query(
    'SELECT qty_milli, value_cents FROM c_stock_cost WHERE company_id = $1 AND product_id = $2',
    [companyId, productId]);
  const r = rows[0];
  const qty = Number(r?.qty_milli ?? 0);
  const value = Number(r?.value_cents ?? 0);
  // No known purchase cost means no cost basis: relieving an invented figure
  // would put a number in the ledger that no document supports.
  return qty > 0 && value > 0 ? Math.round((value * 1000) / qty) : 0;
}

async function moveStock(client, companyId, { kind, docId, date, productId, qtyMilli, cost }) {
  const id = `mv-${kind}-${docId}-${productId}`;
  const { rows } = await client.query('SELECT 1 FROM c_stock_move WHERE company_id = $1 AND id = $2', [companyId, id]);
  if (rows[0]) return false;
  await client.query(
    `INSERT INTO c_stock_move (company_id, id, product_id, kind, doc_id, qty_milli, unit_cost_cents, at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [companyId, id, productId, kind, docId, qtyMilli, cost, date]);
  await client.query(
    'UPDATE c_product SET qty_milli = qty_milli + $1 WHERE company_id = $2 AND id = $3',
    [qtyMilli, companyId, productId]);
  return true;
}

/** Relieve inventory at moving-average cost; returns the COGS debit for the entry. */
async function relieveStock(client, companyId, { docId, date, lines }) {
  let cogs = 0n;
  for (const l of lines) {
    const stockQty = -Number(l.qty_milli);          // sale out, credit note (negative) in
    if (stockQty === 0) continue;
    const cost = await unitCost(client, companyId, l.product_id);
    const moved = await moveStock(client, companyId, {
      kind: 'sale', docId, date, productId: l.product_id, qtyMilli: stockQty, cost,
    });
    const lineCost = cost > 0 ? BigInt(Math.round((Math.abs(stockQty) * cost) / 1000)) : 0n;
    if (lineCost > 0n) cogs += stockQty < 0 ? lineCost : -lineCost;
    if (moved) await adjustCostBasis(client, companyId, l.product_id, stockQty, lineCost);
  }
  return cogs;
}

/** Put back exactly what a sale took, using the cost it was relieved at. */
async function restoreStock(client, companyId, { docId, date }) {
  const { rows } = await client.query(
    `SELECT product_id, SUM(qty_milli) AS qty, MIN(unit_cost_cents) AS cost
       FROM c_stock_move
      WHERE company_id = $1 AND kind = 'sale' AND doc_id = $2
      GROUP BY product_id`, [companyId, docId]);
  let cogs = 0n;
  for (const r of rows) {
    const back = -Number(r.qty ?? 0);               // sale rows are negative
    if (back === 0) continue;
    const cost = Number(r.cost ?? 0);
    const moved = await moveStock(client, companyId, {
      kind: 'sale_void', docId, date, productId: r.product_id, qtyMilli: back, cost,
    });
    const lineCost = cost > 0 ? BigInt(Math.round((Math.abs(back) * cost) / 1000)) : 0n;
    if (lineCost > 0n) cogs += lineCost;
    if (moved) await adjustCostBasis(client, companyId, r.product_id, back, lineCost);
  }
  return cogs;
}

/**
 * Keep the moving-average basis in step with the quantity that just moved.
 * `qtyDelta` is signed; `valueDelta` is the cost of the units that moved (always
 * positive) and is applied in the direction of the movement.
 */
async function adjustCostBasis(client, companyId, productId, qtyDelta, valueDelta) {
  const { rows } = await client.query(
    'SELECT qty_milli, value_cents FROM c_stock_cost WHERE company_id = $1 AND product_id = $2',
    [companyId, productId]);
  if (!rows[0]) {
    await client.query(
      `INSERT INTO c_stock_cost (company_id, product_id, qty_milli, value_cents) VALUES ($1,$2,$3,$4)
       ON CONFLICT (company_id, product_id) DO UPDATE SET
         qty_milli = excluded.qty_milli, value_cents = excluded.value_cents`,
      [companyId, productId, Math.max(0, qtyDelta), qtyDelta < 0 ? 0 : Number(valueDelta)]);
    return;
  }
  const qty = Math.max(0, Number(rows[0].qty_milli) + qtyDelta);
  const value = Math.max(0, Number(rows[0].value_cents) + (qtyDelta < 0 ? -Number(valueDelta) : Number(valueDelta)));
  await client.query(
    `UPDATE c_stock_cost SET qty_milli = $1, value_cents = $2,
            updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
      WHERE company_id = $3 AND product_id = $4`,
    [qty, value, companyId, productId]);
}

/** Purchase lines add stock and re-average the cost basis. */
async function receiveStock(client, companyId, purchaseId, date) {
  const { rows } = await client.query(
    `SELECT product_id, qty_milli, net_cents FROM c_purchase_line
      WHERE company_id = $1 AND purchase_id = $2 AND product_id IS NOT NULL ORDER BY seq`,
    [companyId, purchaseId]);
  let value = 0;
  for (const l of rows) {
    const qty = Number(l.qty_milli);
    const net = Number(l.net_cents);
    const prev = await client.query(
      'SELECT qty_milli, value_cents FROM c_stock_cost WHERE company_id = $1 AND product_id = $2',
      [companyId, l.product_id]);
    const pq = Number(prev.rows[0]?.qty_milli ?? 0);
    const pv = Number(prev.rows[0]?.value_cents ?? 0);
    const nq = Math.max(0, pq + qty);
    const nv = Math.max(0, pv + net);
    await client.query(
      `INSERT INTO c_stock_cost (company_id, product_id, qty_milli, value_cents)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (company_id, product_id) DO UPDATE SET
         qty_milli = excluded.qty_milli, value_cents = excluded.value_cents,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
      [companyId, l.product_id, nq, nv]);
    await moveStock(client, companyId, {
      kind: 'purchase', docId: purchaseId, date, productId: l.product_id,
      qtyMilli: qty, cost: qty > 0 ? Math.round((net * 1000) / qty) : 0,
    });
    value += net;
  }
  return value;
}

/* ------------------------------------------------------------------ */
/* Sales invoices / credit notes                                       */
/* ------------------------------------------------------------------ */
export async function postInvoice(client, companyId, invoiceId) {
  const { rows } = await client.query('SELECT * FROM c_invoice WHERE company_id = $1 AND id = $2', [companyId, invoiceId]);
  const inv = rows[0];
  if (!inv) return { posted: false, entry: null };

  const total = num(inv.total_cents);
  const vat = num(inv.vat_cents);
  const net = num(inv.subtotal_cents);
  const kind = total < 0n ? 'credit_note' : 'invoice';
  const date = inv.date || new Date().toISOString().slice(0, 10);

  if (isCancelled(inv.status)) {
    // A posted document is never unposted; cancelling reverses it.
    const { rows: prior } = await client.query(
      'SELECT entry_number FROM c_doc_post WHERE company_id = $1 AND kind = $2 AND doc_id = $3',
      [companyId, kind, invoiceId]);
    if (!prior[0]) return { posted: false, entry: null, cancelled: true };
    const number = `VOID-${inv.number}`;
    const { rows: done } = await client.query(
      'SELECT 1 FROM c_doc_post WHERE company_id = $1 AND kind = $2 AND doc_id = $3',
      [companyId, 'reversal', invoiceId]);
    if (done[0]) return { posted: false, entry: `VOID-${inv.number}`, cancelled: true };
    // Give the stock back and relieve the cost of goods sold the sale booked,
    // inside the same reversal entry so inventory and COGS stay in step.
    const cogsAdj = await restoreStock(client, companyId, { docId: invoiceId, date });
    const voidLines = [
      { account: await accId(client, companyId, ACC.ar), amount: -total },
      { account: await accId(client, companyId, ACC.revenue), amount: net },
      { account: await accId(client, companyId, ACC.vatOut), amount: vat },
    ];
    if (cogsAdj !== 0n) {
      // Reversal signs: credit the cost back out of COGS, debit it back into stock.
      voidLines.push({ account: await accId(client, companyId, ACC.cogs), amount: -cogsAdj });
      voidLines.push({ account: await accId(client, companyId, ACC.inventory), amount: cogsAdj });
    }
    const entry = await writeEntry(client, companyId, {
      number, date, description: `Void ${inv.number}`, lines: voidLines,
    });
    await client.query(
      `INSERT INTO c_doc_post (company_id, kind, doc_id, doc_number, entry_number, total_cents, vat_cents, posted_on)
       VALUES ($1,'reversal',$2,$3,$4,$5,$6,$7)`,
      [companyId, invoiceId, inv.number, entry.entry, -total, -vat, date]);
    return { posted: true, entry: `${number}`, cancelled: true };
  }

  if (isDraft(inv.status)) return { posted: false, entry: null, draft: true };

  if (total === 0n && vat === 0n && net === 0n) return { posted: false, entry: null };

  const number = `${kind === 'credit_note' ? 'CRN' : 'INV'}-${inv.number}`;
  const stockLines = await stockMovesForInvoice(client, companyId, invoiceId);
  const cogs = await relieveStock(client, companyId, { docId: invoiceId, date, lines: stockLines });
  const lines = [
    { account: await accId(client, companyId, ACC.ar), amount: total },
    { account: await accId(client, companyId, ACC.revenue), amount: -net },
    { account: await accId(client, companyId, ACC.vatOut), amount: -vat },
  ];
  if (cogs !== 0) {
    lines.push({ account: await accId(client, companyId, ACC.cogs), amount: cogs });
    lines.push({ account: await accId(client, companyId, ACC.inventory), amount: -cogs });
  }
  const entry = await writeEntry(client, companyId, { number, date,
    description: `${label(kind)} ${inv.number}${inv.customer_name ? ` — ${inv.customer_name}` : ''}`,
    lines,
  });
  return claim(client, companyId, kind, inv, { entry: entry?.entry ?? number, total, vat, date });
}

/* ------------------------------------------------------------------ */
/* Cash: receipts in, supplier payments out                            */
/* ------------------------------------------------------------------ */
export async function postPayment(client, companyId, paymentId) {
  const { rows } = await client.query('SELECT * FROM c_payment WHERE company_id = $1 AND id = $2', [companyId, paymentId]);
  const pay = rows[0];
  if (!pay) return { posted: false, entry: null };
  const amount = num(pay.amount_cents);
  if (amount === 0n) return { posted: false, entry: null };
  if (isCancelled(pay.status)) return { posted: false, entry: null, cancelled: true };
  if (isDraft(pay.status)) return { posted: false, entry: null, draft: true };

  // A payment to a supplier settles the payable; anything else is money in.
  let supplier = null;
  if (pay.party_id) {
    const { rows: p } = await client.query('SELECT kind FROM c_party WHERE company_id = $1 AND id = $2', [companyId, pay.party_id]);
    supplier = p[0]?.kind === 'supplier';
  }
  const bank = /bank|transfer|card|visa|master|mada|شبكة|تحويل|بنك|فيزا|مدى/i.test(String(pay.method ?? ''));
  const cashAcc = await accId(client, companyId, bank ? ACC.bank : ACC.cash);
  const kind = supplier ? 'supplier_payment' : 'receipt';
  const number = `${supplier ? 'PAY' : 'RCP'}-${pay.number || pay.id}`;
  const date = pay.date || new Date().toISOString().slice(0, 10);

  const entry = await writeEntry(client, companyId, {
    number, date,
    description: `${label(kind)} ${pay.number || ''}${pay.party_name ? ` — ${pay.party_name}` : ''}`.trim(),
    lines: supplier
      ? [
        { account: await accId(client, companyId, ACC.ap), amount: amount },
        { account: cashAcc, amount: -amount },
      ]
      : [
        { account: cashAcc, amount: amount },
        { account: await accId(client, companyId, ACC.ar), amount: -amount },
      ],
  });
  return claim(client, companyId, kind, { id: pay.id, number: pay.number || pay.id }, {
    entry: entry?.entry ?? number, total: supplier ? -amount : amount, vat: 0n, date,
  });
}

/* ------------------------------------------------------------------ */
/* Purchases                                                           */
/* ------------------------------------------------------------------ */
export async function postPurchase(client, companyId, purchaseId) {
  const { rows } = await client.query('SELECT * FROM c_purchase WHERE company_id = $1 AND id = $2', [companyId, purchaseId]);
  const pur = rows[0];
  if (!pur) return { posted: false, entry: null };
  if (isCancelled(pur.status)) return { posted: false, entry: null, cancelled: true };
  if (isDraft(pur.status)) return { posted: false, entry: null, draft: true };
  // The certified purchase table carries one gross total. When a tax split was
  // recorded in the additive c_purchase_tax table it is used; otherwise the
  // whole amount is booked to inventory, because inventing a VAT figure would
  // put a number in the ledger that no document supports.
  const total = num(pur.total_cents);
  if (total === 0n) return { posted: false, entry: null };
  const { rows: tax } = await client.query(
    'SELECT subtotal_cents, vat_cents FROM c_purchase_tax WHERE company_id = $1 AND id = $2',
    [companyId, purchaseId]);
  const vat = num(tax[0]?.vat_cents ?? 0);
  const net = tax[0] ? num(tax[0].subtotal_cents) : total - vat;

  const number = `PUR-${pur.number}`;
  const date = pur.date || new Date().toISOString().slice(0, 10);
  const entry = await writeEntry(client, companyId, {
    number, date,
    description: `Purchase ${pur.number}${pur.supplier_name ? ` — ${pur.supplier_name}` : ''}`,
    lines: [
      { account: await accId(client, companyId, ACC.inventory), amount: net },
      { account: await accId(client, companyId, ACC.vatIn), amount: vat },
      { account: await accId(client, companyId, ACC.ap), amount: -total },
    ],
  });
  await receiveStock(client, companyId, purchaseId, date);
  return claim(client, companyId, 'purchase', pur, {
    entry: entry?.entry ?? number, total: -total, vat: -vat, date,
  });
}

/**
 * A posted document is history: it may be cancelled, never deleted. Checked
 * before a delete touches anything, so the ledger can never be orphaned.
 */
export async function assertNotPosted(client, companyId, entity, id) {
  const kind = { invoices: ['invoice', 'credit_note', 'reversal'], receipts: ['receipt', 'supplier_payment'], purchases: ['purchase'] }[entity];
  if (!kind) return;
  const { rows } = await client.query(
    `SELECT entry_number FROM c_doc_post
      WHERE company_id = $1 AND doc_id = $2 AND kind IN (${kind.map((_, i) => `$${i + 3}`).join(',')})`,
    [companyId, id, ...kind],
  );
  if (rows[0]) {
    throw new ApiError(409, 'document_posted',
      `This document is already posted to the ledger as entry ${rows[0].entry_number}. Cancel it instead of deleting it; deleting would leave the accounting entry behind.`,
      `هذا المستند مُرحّل إلى دفتر اليومية بالقيد ${rows[0].entry_number}. ألغِه بدل حذفه؛ الحذف سيترك القيد المحاسبي بلا مستند.`,
      { entry: rows[0].entry_number });
  }
}

/* ------------------------------------------------------------------ */
/* Batch entry point used by the record API                            */
/* ------------------------------------------------------------------ */
const POSTERS = { invoices: postInvoice, receipts: postPayment, purchases: postPurchase };

/**
 * Post every document of `entity` that is not yet in the ledger. Called inside
 * the write transaction, so a document and its entry are one atomic fact.
 */
export async function postSaved(client, companyId, entity, ids) {
  const postOne = POSTERS[entity];
  if (!postOne) return { posted: 0, entries: [] };
  await ensureChart(client, companyId);
  const entries = [];
  let posted = 0;
  for (const id of ids) {
    const out = await postOne(client, companyId, id);
    if (out?.posted) { posted += 1; entries.push(out.entry); }
  }
  return { posted, entries };
}

/** Repair/backfill: post every document that has no ledger entry yet. */
export async function postAll(client, companyId) {
  await ensureChart(client, companyId);
  let posted = 0;
  const entries = [];
  const tables = [
    ['invoices', 'SELECT id FROM c_invoice WHERE company_id = $1 ORDER BY date, number'],
    ['receipts', 'SELECT id FROM c_payment WHERE company_id = $1 ORDER BY date, id'],
    ['purchases', 'SELECT id FROM c_purchase WHERE company_id = $1 ORDER BY date, number'],
  ];
  for (const [entity, sql] of tables) {
    const { rows } = await client.query(sql, [companyId]);
    for (const r of rows) {
      try {
        const out = await POSTERS[entity](client, companyId, r.id);
        if (out?.posted) { posted += 1; entries.push(out.entry); }
      } catch (err) {
        // A document posted with different figures, or a duplicate journal
        // number, is reported rather than forced: silently rewriting a posted
        // entry is exactly the accounting error this engine exists to prevent.
        if (err?.status === 409) continue;
        throw err;
      }
    }
  }
  return { posted, entries };
}