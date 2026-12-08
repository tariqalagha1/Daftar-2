/**
 * Financial reports — DAFTAR2-FUNC-001.
 *
 * Every figure is derived from the posted general ledger (or, for the stock and
 * ageing views, from the operational documents) with integer-cent arithmetic.
 * Amounts leave this module as exact decimal strings plus their integer cents,
 * so neither the JSON transport nor the screen can introduce a rounding error.
 */
import { decimal } from './arch-c.js';
import { isCancelled, isDraft, ACC } from './ledger.js';

const cents = (v) => (typeof v === 'bigint' ? v : BigInt(Math.trunc(Number(v ?? 0))));

const CLASS_OF = (type) => {
  const t = String(type ?? '').trim().toLowerCase();
  if (/^(asset|أصول|اصول|الأصول|اصول متداولة)/.test(t)) return 'asset';
  if (/^(liability|التزامات|خصوم|الخصوم)/.test(t)) return 'liability';
  if (/^(equity|حقوق ملكية|حقوق الملكية)/.test(t)) return 'equity';
  if (/^(revenue|إيرادات|ايرادات|الإيرادات)/.test(t)) return 'revenue';
  if (/^(expense|مصروفات|مصروف|المصروفات)/.test(t)) return 'expense';
  return 'other';
};
export const CLASS_LABEL = {
  asset: 'Assets', liability: 'Liabilities', equity: 'Equity',
  revenue: 'Revenue', expense: 'Expenses', other: 'Other',
};

const d = (v) => decimal(v);
const money = (c) => ({ cents: c.toString(), amount: d(c) });

// A document is live once it is issued and not voided. A draft carries no
// ledger effect and no tax liability, so no report may count it: doing so
// would report revenue and receivables the business has not earned yet.
const live = (r) => !isCancelled(r.status) && !isDraft(r.status);

/** Posted ledger movement per account, optionally bounded by a date range. */
async function ledgerSums(client, companyId, { from, to } = {}) {
  const where = ['l.company_id = $1', 'e.posted = 1'];
  const params = [companyId];
  if (from) { params.push(from); where.push(`COALESCE(e.date, substr(e.created_at,1,10)) >= $${params.length}`); }
  if (to) { params.push(to); where.push(`COALESCE(e.date, substr(e.created_at,1,10)) <= $${params.length}`); }
  const { rows } = await client.query(
    `SELECT l.account_id, SUM(l.debit_cents) AS debit, SUM(l.credit_cents) AS credit
       FROM c_journal_line l
       JOIN c_journal_entry e ON e.company_id = l.company_id AND e.id = l.entry_id
      WHERE ${where.join(' AND ')}
      GROUP BY l.account_id`, params);
  const map = new Map();
  for (const r of rows) map.set(r.account_id, { debit: cents(r.debit), credit: cents(r.credit) });
  return map;
}

async function accounts(client, companyId) {
  const { rows } = await client.query(
    'SELECT id, code, name, type, status FROM c_account WHERE company_id = $1 ORDER BY COALESCE(code, \'\'), name',
    [companyId]);
  return rows;
}

/* ------------------------------------------------------------------ */
export async function trialBalance(client, companyId, range) {
  const [accs, sums] = await Promise.all([
    accounts(client, companyId), ledgerSums(client, companyId, range),
  ]);
  const seen = new Set();
  const rows = accs.map((a) => {
    const s = sums.get(a.id) ?? { debit: 0n, credit: 0n };
    seen.add(a.id);
    const bal = s.debit - s.credit;
    return { account: a.id, code: a.code, name: a.name, type: CLASS_OF(a.type), debit: d(s.debit), credit: d(s.credit), balance: d(bal) };
  });
  // Lines pointed at an account that is not in the chart still belong in the
  // trial balance, or the totals would silently understate the ledger.
  for (const [accountId, s] of sums) {
    if (seen.has(accountId)) continue;
    rows.push({ account: accountId ?? null, code: null, name: accountId ? `(deleted account ${accountId})` : '(unassigned)', type: 'other', debit: d(s.debit), credit: d(s.credit), balance: d(s.debit - s.credit) });
  }
  const totDebitExact = rows.reduce((s, r) => s + toC(r.debit), 0n);
  const totCreditExact = rows.reduce((s, r) => s + toC(r.credit), 0n);
  return {
    report: 'trial-balance',
    from: range?.from ?? null, to: range?.to ?? null,
    rows,
    totals: {
      debit: d(totDebitExact), credit: d(totCreditExact),
      difference: d(totDebitExact - totCreditExact),
    },
    balanced: totDebitExact === totCreditExact,
  };
}

/** decimal string -> cents, without touching a float. */
const toC = (s) => {
  const [i, f = ''] = String(s).split('.');
  const sign = i.startsWith('-') ? -1n : 1n;
  return sign * (BigInt(i.replace('-', '') || '0') * 100n + BigInt((f + '00').slice(0, 2)));
};

export async function incomeStatement(client, companyId, range) {
  const [accs, sums] = await Promise.all([accounts(client, companyId), ledgerSums(client, companyId, range)]);
  const pick = (cls) => accs
    .map((a) => ({ a, s: sums.get(a.id) ?? { debit: 0n, credit: 0n } }))
    .filter(({ a, s }) => CLASS_OF(a.type) === cls && (s.debit || s.credit))
    .map(({ a, s }) => {
      const amount = cls === 'revenue' ? s.credit - s.debit : s.debit - s.credit;
      return { account: a.id, code: a.code, name: a.name, amount: d(amount) };
    });
  const revenue = pick('revenue');
  const expenses = pick('expense');
  const revTotal = revenue.reduce((s, r) => s + toC(r.amount), 0n);
  const expTotal = expenses.reduce((s, r) => s + toC(r.amount), 0n);
  return {
    report: 'income-statement',
    from: range?.from ?? null, to: range?.to ?? null,
    revenue: { rows: revenue, total: d(revTotal) },
    expenses: { rows: expenses, total: d(expTotal) },
    grossProfit: d(revTotal - expTotal),
    netProfit: d(revTotal - expTotal),
    profitable: revTotal >= expTotal,
  };
}

export async function balanceSheet(client, companyId, range) {
  const [accs, sums] = await Promise.all([accounts(client, companyId), ledgerSums(client, companyId, range)]);
  const section = (cls, sign) => accs
    .map((a) => ({ a, s: sums.get(a.id) ?? { debit: 0n, credit: 0n } }))
    .filter(({ a, s }) => CLASS_OF(a.type) === cls && (s.debit || s.credit))
    .map(({ a, s }) => {
      const bal = sign > 0 ? s.debit - s.credit : s.credit - s.debit;
      return { account: a.id, code: a.code, name: a.name, amount: d(bal) };
    });
  const assets = section('asset', 1);
  const liabilities = section('liability', -1);
  const equity = section('equity', -1);
  const revenue = section('revenue', -1);
  const expenses = section('expense', 1);
  const sum = (rs) => rs.reduce((s, r) => s + toC(r.amount), 0n);
  const profit = sum(revenue) - sum(expenses);
  const a = sum(assets);
  const l = sum(liabilities);
  const e = sum(equity);
  return {
    report: 'balance-sheet',
    from: range?.from ?? null, to: range?.to ?? null,
    assets: { rows: assets, total: d(a) },
    liabilities: { rows: liabilities, total: d(l) },
    equity: {
      rows: [...equity, ...(profit !== 0n ? [{ account: null, code: null, name: 'Current period earnings', amount: d(profit) }] : [])],
      total: d(e + profit),
    },
    liabilitiesAndEquity: d(l + e + profit),
    difference: d(a - (l + e + profit)),
    balanced: a === l + e + profit,
  };
}

/** VAT return: the ledger is the return, the documents are the cross-check. */
export async function vatReturn(client, companyId, range) {
  const where = ['company_id = $1'];
  const params = [companyId];
  const addRange = (col) => {
    if (range?.from) { params.push(range.from); where.push(`${col} >= $${params.length}`); }
    if (range?.to) { params.push(range.to); where.push(`${col} <= $${params.length}`); }
  };
  const salesWhere = [...where];
  const salesParams = [...params];
  const pSales = [...salesParams];
  if (range?.from) salesWhere.push(`COALESCE(date, substr(created_at,1,10)) >= $${pSales.push(range.from)}`);
  if (range?.to) salesWhere.push(`COALESCE(date, substr(created_at,1,10)) <= $${pSales.push(range.to)}`);

  const purWhere = ['p.company_id = $1'];
  const pPur = [companyId];
  if (range?.from) purWhere.push(`COALESCE(p.date, substr(p.created_at,1,10)) >= $${pPur.push(range.from)}`);
  if (range?.to) purWhere.push(`COALESCE(p.date, substr(p.created_at,1,10)) <= $${pPur.push(range.to)}`);

  const [sales, pur] = await Promise.all([
    client.query(`SELECT number, customer_name, date, subtotal_cents, vat_cents, total_cents, status
                    FROM c_invoice WHERE ${salesWhere.join(' AND ')} ORDER BY date, number`, pSales),
    client.query(`SELECT p.number, p.supplier_name, p.date, p.total_cents, p.status,
                         COALESCE(t.subtotal_cents, p.total_cents) AS subtotal_cents,
                         COALESCE(t.vat_cents, 0) AS vat_cents
                    FROM c_purchase p
                    LEFT JOIN c_purchase_tax t ON t.company_id = p.company_id AND t.id = p.id
                   WHERE ${purWhere.join(' AND ')} ORDER BY p.date, p.number`, pPur),
  ]);
  let outBase = 0n, outVat = 0n, inBase = 0n, inVat = 0n;
  // Only signed-off documents are declared; a draft or void slip must not
  // inflate the taxable base, the tax or the document count.
  const liveSales = sales.rows.filter(live);
  const livePur = pur.rows.filter(live);
  for (const r of liveSales) { outBase += cents(r.subtotal_cents); outVat += cents(r.vat_cents); }
  for (const r of livePur) { inBase += cents(r.subtotal_cents); inVat += cents(r.vat_cents); }
  const due = outVat - inVat;
  return {
    report: 'vat-return',
    from: range?.from ?? null, to: range?.to ?? null,
    sales: { taxableAmount: d(outBase), vat: d(outVat), documents: liveSales.length },
    purchases: { taxableAmount: d(inBase), vat: d(inVat), documents: livePur.length },
    netVatDue: d(due),
    position: due >= 0n ? 'payable' : 'refundable',
    salesDocuments: liveSales.map((r) => ({ number: r.number, party: r.customer_name, date: r.date, taxable: d(cents(r.subtotal_cents)), vat: d(cents(r.vat_cents)), status: r.status })),
    purchaseDocuments: pur.rows.map((r) => ({ number: r.number, party: r.supplier_name, date: r.date, taxable: d(cents(r.subtotal_cents)), vat: d(cents(r.vat_cents)), status: r.status })),
  };
}

const DAY = 86400000;
const daysBetween = (a, b) => Math.floor((Date.parse(b) - Date.parse(a)) / DAY);

export async function arAging(client, companyId, { asOf } = {}) {
  const today = asOf || new Date().toISOString().slice(0, 10);
  const { rows } = await client.query(
    `SELECT id, number, customer_id, customer_name, date, due, total_cents, paid_cents, status
       FROM c_invoice WHERE company_id = $1 ORDER BY date`, [companyId]);
  const byParty = new Map();
  for (const r of rows) {
    if (!live(r)) continue;
    const open = cents(r.total_cents) - cents(r.paid_cents);
    if (open === 0n) continue;
    const key = r.customer_id || r.customer_name || '(unassigned)';
    const p = byParty.get(key) ?? { party: key, name: r.customer_name || key, current: 0n, d30: 0n, d60: 0n, d90: 0n, older: 0n, open: 0n, invoices: [] };
    const age = r.due ? daysBetween(r.due, today) : daysBetween(r.date || today, today);
    if (age <= 0) p.current += open;
    else if (age <= 30) p.d30 += open;
    else if (age <= 60) p.d60 += open;
    else if (age <= 90) p.d90 += open;
    else p.older += open;
    p.open += open;
    p.invoices.push({ number: r.number, date: r.date, due: r.due, open: d(open), daysLate: Math.max(0, age) });
    byParty.set(key, p);
  }
  const out = [...byParty.values()].map((p) => ({
    customer: p.party, name: p.name,
    current: d(p.current), days1to30: d(p.d30), days31to60: d(p.d60), days61to90: d(p.d90), over90: d(p.older),
    total: d(p.open), invoices: p.invoices,
  }));
  const t = (k) => out.reduce((s, r) => s + toC(r[k]), 0n);
  return {
    report: 'ar-aging', asOf: today, rows: out,
    totals: { current: d(t('current')), days1to30: d(t('days1to30')), days31to60: d(t('days31to60')), days61to90: d(t('days61to90')), over90: d(t('over90')), total: d(t('total')) },
  };
}

export async function apAging(client, companyId, { asOf } = {}) {
  const today = asOf || new Date().toISOString().slice(0, 10);
  const [purchases, payments] = await Promise.all([
    client.query(`SELECT id, number, supplier_id, supplier_name, date, due, total_cents, status
                    FROM c_purchase WHERE company_id = $1 ORDER BY date`, [companyId]),
    client.query(`SELECT party_id, party_name, status, amount_cents
                    FROM c_payment WHERE company_id = $1 AND party_id IS NOT NULL`, [companyId]),
  ]);
  // Only issued payments settle a payable: a voided voucher never left the
  // bank, and a draft one has no journal entry behind it.
  const paidBy = new Map();
  for (const r of payments.rows) {
    if (!live(r)) continue;
    paidBy.set(r.party_id, (paidBy.get(r.party_id) ?? 0n) + cents(r.amount_cents));
  }
  const byParty = new Map();
  for (const r of purchases.rows) {
    if (!live(r)) continue;
    const total = cents(r.total_cents);
    if (total === 0n) continue;
    const key = r.supplier_id || r.supplier_name || '(unassigned)';
    const p = byParty.get(key) ?? { party: key, name: r.supplier_name || key, total: 0n, due: 0n, documents: 0, oldest: null };
    p.total += total;
    p.documents += 1;
    if (!p.oldest || (r.due || r.date) < p.oldest) p.oldest = r.due || r.date;
    byParty.set(key, p);
  }
  const out = [];
  for (const [key, p] of byParty) {
    const paid = paidBy.get(key) ?? 0n;
    if (paid) paidBy.delete(key);
    const open = p.total - paid;
    if (open === 0n) continue;
    const age = p.oldest ? Math.max(0, daysBetween(p.oldest, today)) : 0;
    out.push({ supplier: key, name: p.name, documents: p.documents, invoiced: d(p.total), paid: d(paid), open: d(open), oldestDue: p.oldest, daysLate: age });
  }
  for (const [party, paid] of paidBy) {
    if (paid !== 0n) out.push({ supplier: party, name: party, documents: 0, invoiced: '0.00', paid: d(paid), open: d(-paid), oldestDue: null, daysLate: 0 });
  }
  const tot = out.reduce((s, r) => s + toC(r.open), 0n);
  return { report: 'ap-aging', asOf: today, rows: out, totals: { open: d(tot) } };
}

export async function stockOnHand(client, companyId) {
  const { rows } = await client.query(
    `SELECT p.id, p.code, p.name, p.category, p.price_cents, p.qty_milli, p.status,
            c.qty_milli AS cost_qty, c.value_cents AS cost_value
       FROM c_product p
       LEFT JOIN c_stock_cost c ON c.company_id = p.company_id AND c.product_id = p.id
      WHERE p.company_id = $1 ORDER BY p.name`, [companyId]);
  const out = rows.map((r) => {
    const qty = cents(r.qty_milli);
    // Selling value of stock on hand; there is no cost column in the certified
    // product table, so this is never presented as cost of inventory.
    const value = (qty * cents(r.price_cents)) / 1000n;
    // Cost basis comes from the purchase-derived moving average, when one exists.
    const costQty = Number(r.cost_qty ?? 0);
    const costValue = r.cost_value !== null && r.cost_value !== undefined && costQty > 0
      ? (qty * cents(r.cost_value)) / BigInt(costQty)
      : 0n;
    return {
      product: r.id, code: r.code, name: r.name, category: r.category,
      qty: (Number(qty) / 1000).toString(),
      price: d(cents(r.price_cents)),
      value: d(value),
      costValue: d(costValue),
      outOfStock: qty <= 0n,
      status: r.status,
    };
  });
  const total = out.reduce((s, r) => s + toC(r.value), 0n);
  const costTotal = out.reduce((s, r) => s + toC(r.costValue), 0n);
  return {
    report: 'stock-on-hand', rows: out, totals: { value: d(total), costValue: d(costTotal) },
    outOfStock: out.filter((r) => r.outOfStock).map((r) => r.name),
  };
}

export async function salesSummary(client, companyId, range) {
  const where = ['i.company_id = $1'];
  const params = [companyId];
  if (range?.from) where.push(`COALESCE(i.date, substr(i.created_at,1,10)) >= $${params.push(range.from)}`);
  if (range?.to) where.push(`COALESCE(i.date, substr(i.created_at,1,10)) <= $${params.push(range.to)}`);
  // The customer roll-up carries its status through the GROUP BY: without it
  // the live() filter below has nothing to read and drafts would be summed in.
  const [byCustomer, byProduct] = await Promise.all([
    client.query(`SELECT i.status, customer_id, customer_name, COUNT(*) AS documents,
                         SUM(subtotal_cents) AS net, SUM(vat_cents) AS vat, SUM(total_cents) AS gross
                    FROM c_invoice i WHERE ${where.join(' AND ')}
                   GROUP BY customer_id, customer_name, i.status ORDER BY gross DESC`, params),
    client.query(`SELECT l.description, i.status, COUNT(*) AS lines,
                         SUM(l.qty_milli) AS qty, SUM(l.net_cents) AS net
                    FROM c_invoice_line l JOIN c_invoice i
                      ON i.company_id = l.company_id AND i.id = l.invoice_id
                   WHERE ${where.join(' AND ')}
                   GROUP BY l.description, i.status`, params),
  ]);
  const cRows = byCustomer.rows.filter(live).map((r) => ({
    customer: r.customer_id, name: r.customer_name || '(unassigned)', documents: r.documents,
    net: d(cents(r.net)), vat: d(cents(r.vat)), gross: d(cents(r.gross)),
  }));
  // Lines are grouped by (description, status) so a voided or unissued invoice
  // can be dropped before the per-product totals are built; grouping only by
  // description would fold their money into real sales.
  const perProduct = new Map();
  for (const r of byProduct.rows) {
    if (!live(r)) continue;
    const key = r.description || '(unassigned)';
    const acc = perProduct.get(key) ?? { lines: 0, qty: 0n, net: 0n };
    acc.lines += Number(r.lines);
    acc.qty += cents(r.qty);
    acc.net += cents(r.net);
    perProduct.set(key, acc);
  }
  const pRows = [...perProduct].map(([product, acc]) => ({
    product, lines: acc.lines,
    qty: (Number(acc.qty) / 1000).toString(), net: d(acc.net),
  })).sort((a, b) => (toC(a.net) === toC(b.net) ? 0 : toC(a.net) < toC(b.net) ? 1 : -1));
  const gross = cRows.reduce((s, r) => s + toC(r.gross), 0n);
  return {
    report: 'sales-summary', from: range?.from ?? null, to: range?.to ?? null,
    byCustomer: cRows, byProduct: pRows, totals: { gross: d(gross), documents: cRows.reduce((s, r) => s + r.documents, 0) },
  };
}

/** Everything a customer owes and paid, in one running statement. */
export async function customerStatement(client, companyId, partyId) {
  const [party] = (await client.query('SELECT id, name, kind FROM c_party WHERE company_id = $1 AND id = $2', [companyId, partyId])).rows;
  const inv = (await client.query(
    `SELECT number, date, due, total_cents, paid_cents, status FROM c_invoice
      WHERE company_id = $1 AND (customer_id = $2 OR customer_name = $3) ORDER BY date, number`,
    [companyId, partyId, party?.name ?? '§none§'])).rows;
  const pay = (await client.query(
    `SELECT number, date, amount_cents, method, status FROM c_payment
      WHERE company_id = $1 AND (party_id = $2 OR party_name = $3) ORDER BY date, id`,
    [companyId, partyId, party?.name ?? '§none§'])).rows;
  const events = [];
  for (const r of inv) {
    if (!live(r)) continue;
    events.push({ date: r.date, kind: 'invoice', reference: r.number, debit: d(cents(r.total_cents)), credit: '0.00', status: r.status });
  }
  for (const r of pay) {
    if (!live(r)) continue;
    events.push({ date: r.date, kind: 'receipt', reference: r.number, debit: '0.00', credit: d(cents(r.amount_cents)), status: r.status });
  }
  events.sort((a, b) => String(a.date).localeCompare(String(b.date)) || a.kind.localeCompare(b.kind));
  let running = 0n;
  for (const e of events) {
    running += toC(e.debit) - toC(e.credit);
    e.balance = d(running);
  }
  return {
    report: 'customer-statement', party: { id: partyId, name: party?.name ?? null },
    rows: events, closingBalance: d(running),
  };
}

/** Ledger detail for audit: every posted line with its source entry. */
export async function ledgerDetail(client, companyId, range) {
  const where = ['l.company_id = $1', 'e.posted = 1'];
  const params = [companyId];
  if (range?.from) where.push(`COALESCE(e.date, substr(e.created_at,1,10)) >= $${params.push(range.from)}`);
  if (range?.to) where.push(`COALESCE(e.date, substr(e.created_at,1,10)) <= $${params.push(range.to)}`);
  const { rows } = await client.query(
    `SELECT e.number AS entry, e.date, e.description, a.code, a.name AS account,
            l.description AS line_description, l.debit_cents, l.credit_cents
       FROM c_journal_line l
       JOIN c_journal_entry e ON e.company_id = l.company_id AND e.id = l.entry_id
       LEFT JOIN c_account a ON a.company_id = l.company_id AND a.id = l.account_id
      WHERE ${where.join(' AND ')}
      ORDER BY COALESCE(e.date, e.created_at), e.number, l.seq`, params);
  const out = rows.map((r) => ({
    entry: r.entry, date: r.date, description: r.line_description || r.description,
    account: r.account ? `${r.code ?? ''} ${r.account}`.trim() : '(unassigned)',
    debit: d(cents(r.debit_cents)), credit: d(cents(r.credit_cents)),
  }));
  const dr = out.reduce((s, r) => s + toC(r.debit), 0n);
  const cr = out.reduce((s, r) => s + toC(r.credit), 0n);
  return { report: 'ledger', from: range?.from ?? null, to: range?.to ?? null, rows: out, totals: { debit: d(dr), credit: d(cr), difference: d(dr - cr) }, balanced: dr === cr };
}

export const REPORTS = {
  'trial-balance': trialBalance,
  'income-statement': incomeStatement,
  'balance-sheet': balanceSheet,
  'vat-return': vatReturn,
  'ar-aging': arAging,
  'ap-aging': apAging,
  'stock-on-hand': stockOnHand,
  'sales-summary': salesSummary,
  'customer-statement': customerStatement,
  ledger: ledgerDetail,
};
