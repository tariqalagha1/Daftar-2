/**
 * Reporting and ledger-maintenance routes — DAFTAR2-FUNC-001.
 *
 * Everything here reads the posted ledger or the operational documents; nothing
 * here invents a number. The same JSON is what the screen shows, what printing
 * renders and what the CSV download writes, so a printed statement and an
 * exported one cannot disagree.
 */
import express from 'express';
import { withTransaction } from '../db.js';
import { requireAuth } from '../sessions.js';
import { can } from '../permissions.js';
import { ApiError, forbidden, audit, clientIp, attachmentHeader } from '../util.js';
import { REPORTS, vatReturn } from '../reports.js';
import { postAll, ensureChart } from '../ledger.js';
import { toCsv } from '../csv.js';

export const reportsRouter = express.Router();

async function activeCompany(req, permission) {
  const companyId = req.auth.companyId;
  if (!companyId) throw new ApiError(409, 'no_company', 'Select a company first.', 'اختر شركة أولاً.');
  const { rows } = await withTransaction(async (client) => client.query(
    "SELECT role FROM membership WHERE user_id = $1 AND company_id = $2 AND status = 'active'",
    [req.auth.user.id, companyId],
  ), companyId);
  if (!rows.length) throw forbidden('not_a_member', 'You are not a member of this company.', 'أنت لست عضواً في هذه الشركة.');
  if (permission && !can(rows[0].role, permission)) throw forbidden();
  return { companyId, role: rows[0].role };
}

const range = (req) => {
  const from = req.query.from ? String(req.query.from) : null;
  const to = req.query.to ? String(req.query.to) : null;
  for (const [k, v] of [['from', from], ['to', to]]) {
    if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) {
      throw new ApiError(422, 'bad_date', `"${k}" must be a date in YYYY-MM-DD form.`, `"${k}" يجب أن يكون تاريخاً بصيغة YYYY-MM-DD.`);
    }
  }
  return { from, to };
};

reportsRouter.get('/', requireAuth(), async (req, res, next) => {
  try {
    await activeCompany(req, 'record.read');
    res.json({ ok: true, reports: Object.keys(REPORTS) });
  } catch (err) { next(err); }
});

reportsRouter.get('/vat/return', requireAuth(), async (req, res, next) => {
  try {
    const { companyId } = await activeCompany(req, 'record.read');
    const out = await withTransaction((client) => vatReturn(client, companyId, range(req)), companyId);
    res.json({ ok: true, ...out });
  } catch (err) { next(err); }
});

/** CSV of any report, so "export" is the same data the screen just showed. */
reportsRouter.get('/:name.csv', requireAuth(), async (req, res, next) => {
  try {
    const name = String(req.params.name);
    const fn = REPORTS[name];
    if (!fn) throw new ApiError(404, 'unknown_report', `Unknown report "${name}".`, `تقرير غير معروف "${name}".`);
    const { companyId } = await activeCompany(req, 'record.export');
    const out = name === 'customer-statement'
      ? await withTransaction((client) => fn(client, companyId, String(req.query.party || '')), companyId)
      : await withTransaction((client) => fn(client, companyId, range(req)), companyId);
    const csv = toCsv(out);
    await audit('report.exported', { userId: req.auth.user.id, companyId, meta: { report: name, bytes: Buffer.byteLength(csv) }, ip: clientIp(req) });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', attachmentHeader(`${name}-${companyId.slice(0, 8)}.csv`));
    res.send('\ufeff' + csv);
  } catch (err) { next(err); }
});

reportsRouter.get('/:name', requireAuth(), async (req, res, next) => {
  try {
    const name = String(req.params.name);
    const fn = REPORTS[name];
    if (!fn) throw new ApiError(404, 'unknown_report', `Unknown report "${name}".`, `تقرير غير معروف "${name}".`, { reports: Object.keys(REPORTS) });
    const { companyId } = await activeCompany(req, 'record.read');
    const args = range(req);
    if (name === 'customer-statement') {
      const partyId = String(req.query.party || '');
      if (!partyId) throw new ApiError(422, 'party_required', 'A customer id is required.', 'معرّف العميل مطلوب.');
      const out = await withTransaction((client) => fn(client, companyId, partyId), companyId);
      return res.json({ ok: true, ...out });
    }
    if (name === 'ar-aging' || name === 'ap-aging') {
      const out = await withTransaction((client) => fn(client, companyId, { asOf: req.query.asOf ? String(req.query.asOf) : undefined }), companyId);
      return res.json({ ok: true, ...out });
    }
    if (name === 'stock-on-hand') {
      const out = await withTransaction((client) => fn(client, companyId), companyId);
      return res.json({ ok: true, ...out });
    }
    const out = await withTransaction((client) => fn(client, companyId, args), companyId);
    res.json({ ok: true, ...out });
  } catch (err) { next(err); }
});

/** Where the ledger stands versus the documents: the audit view. */
reportsRouter.get('/ledger/status', requireAuth(), async (req, res, next) => {
  try {
    const { companyId } = await activeCompany(req, 'record.read');
    const out = await withTransaction(async (client) => {
      const counts = {};
      for (const [kind, table] of [['invoices', 'c_invoice'], ['receipts', 'c_payment'], ['purchases', 'c_purchase']]) {
        const { rows } = await client.query(`SELECT COUNT(*) AS n FROM ${table} WHERE company_id = $1`, [companyId]);
        const { rows: p } = await client.query(
          'SELECT COUNT(*) AS n FROM c_doc_post WHERE company_id = $1 AND kind IN ($2, $3)',
          [companyId, kind === 'invoices' ? 'invoice' : kind === 'receipts' ? 'receipt' : 'purchase',
            kind === 'invoices' ? 'credit_note' : kind === 'receipts' ? 'supplier_payment' : 'purchase']);
        counts[kind] = { documents: Number(rows[0].n), posted: Number(p[0].n) };
      }
      const { rows: gl } = await client.query(
        'SELECT COUNT(*) AS n FROM c_journal_entry WHERE company_id = $1 AND posted = 1', [companyId]);
      const { rows: bal } = await client.query(
        `SELECT COALESCE(SUM(l.debit_cents - l.credit_cents), 0) AS net
           FROM c_journal_line l JOIN c_journal_entry e
             ON e.company_id = l.company_id AND e.id = l.entry_id AND e.posted = 1
          WHERE l.company_id = $1`, [companyId]);
      return { counts, postedEntries: Number(gl[0].n), ledgerNet: String(bal[0].net) };
    }, companyId);
    res.json({ ok: true, companyId, ...out, ledgerBalanced: out.ledgerNet === '0' || out.ledgerNet === '0n' });
  } catch (err) { next(err); }
});

/** One-click repair: post every document that has no ledger entry yet. */
reportsRouter.post('/ledger/post-all', requireAuth(), async (req, res, next) => {
  try {
    const { companyId } = await activeCompany(req, 'record.write');
    const out = await withTransaction(async (client) => {
      await ensureChart(client, companyId);
      return postAll(client, companyId);
    }, companyId);
    await audit('ledger.post_all', { userId: req.auth.user.id, companyId, meta: out, ip: clientIp(req) });
    res.json({ ok: true, companyId, ...out });
  } catch (err) { next(err); }
});
