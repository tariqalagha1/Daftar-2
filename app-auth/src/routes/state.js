/**
 * Tenant business data: the 36 entity collections the desktop app renders.
 *
 * Isolation is enforced twice: requireMember() checks membership in app code,
 * and every statement runs inside a transaction that sets daftar.company_id,
 * which PostgreSQL RLS uses to filter tenant_record. Even a missing check in
 * this file cannot return another company's rows.
 */
import express from 'express';
import { withTransaction, query } from '../db.js';
import { requireAuth } from '../sessions.js';
import { can } from '../permissions.js';
import { ApiError, bad, forbidden, notFound, audit, clientIp, attachmentHeader } from '../util.js';
import { cleanRecord } from '../record-validation.js';
import { C_RELATIONAL, isRelational, cSave, cImport, cList, cDelete, cReconcile, mapSqliteError } from '../arch-c.js';
import { ensureChart, postSaved, assertNotPosted } from '../ledger.js';

export const ENTITIES = [
  'invoices', 'price-list', 'prices-offers', 'return-invoices', 'pos-list', 'shifts',
  'purchases', 'order-purchase', 'products', 'product-category', 'warehouses', 'inventory',
  'transfer-store', 'measure-units', 'customers', 'suppliers', 'accounts', 'Journal-Entry-Lines',
  'receipts', 'daily-restrictions', 'taxes', 'employee', 'HR-attendance', 'HR-leave-management',
  'HR-payslip', 'HR-holiday', 'HR-announcement', 'Wallet', 'Payment_links', 'Transaction_history',
  'payouts', 'Payment-methods', 'branch', 'user-roles', 'numbering', 'users-types',
];
const ENTITY_SET = new Set(ENTITIES);

export const stateRouter = express.Router();

/**
 * A burst of writes to the same record can collide on a unique document number:
 * the first writer wins and the rest see `duplicate` before they have had a
 * chance to take the update path. Those collisions are transient — the row the
 * loser wanted to write is now present — so the save is replayed on the same
 * connection pool instead of surfacing a spurious conflict to the client.
 */
async function saveWithRetry(run, attempts = 4) {
  for (let n = 1; ; n += 1) {
    try {
      return await run();
    } catch (err) {
      const racing = err?.status === 409 && err?.code === 'duplicate';
      if (!racing || n >= attempts) throw err;
      await new Promise((r) => setTimeout(r, 5 * n + Math.floor(Math.random() * 10)));
    }
  }
}

async function activeCompany(req, permission) {
  const companyId = req.auth.companyId;
  if (!companyId) throw new ApiError(409, 'no_company', 'Select a company first.', 'اختر شركة أولاً.');
  // A caller may name a company explicitly. Honour it only when it is the
  // session's company; never fall through to the session company silently,
  // which would look to the client like the foreign read had succeeded.
  const requested = typeof req.query?.companyId === 'string' ? req.query.companyId : null;
  if (requested && requested !== companyId) {
    throw forbidden('wrong_company', 'That company is not the active company for this session.', 'هذه الشركة ليست الشركة النشطة لهذه الجلسة.');
  }
  const { rows } = await query(
    "SELECT role FROM membership WHERE user_id = $1 AND company_id = $2 AND status = 'active'",
    [req.auth.user.id, companyId],
  );
  if (!rows.length) throw forbidden('not_a_member', 'You are not a member of that company.', 'أنت لست عضواً في هذه الشركة.');
  if (permission && !can(rows[0].role, permission)) throw forbidden();
  return { companyId, role: rows[0].role };
}

function assertEntity(key) {
  if (!ENTITY_SET.has(key)) {
    throw bad('unknown_entity', `Unknown entity "${key}".`, `كيان غير معروف "${key}".`, { entities: ENTITIES });
  }
  return key;
}


const JOURNAL = 'Journal-Entry-Lines';

/** Exact cents from a validated money value, without touching binary floats. */
// Minimum-unit conversion done on the decimal text itself: no binary float ever
// touches a currency amount, so 0.07 + 0.01 is exactly 8 cents and large values
// (beyond 2^53 hundredths) keep every digit.
function centsOf(value, entry) {
  if (value === null || value === undefined || value === '') return 0n;
  const s = String(value).trim();
  const m = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) {
    throw new ApiError(422, 'journal_amount_invalid',
      `Journal entry ${entry || '(unnumbered)'} carries an unreadable amount "${s}". Use at most two decimals.`,
      `القيد ${entry || '(بدون رقم)'} يحتوي مبلغاً غير مقروء "${s}". استخدم منزلتين عشريتين كحد أقصى.`,
      { entry: entry || null, amount: s });
  }
  const cents = BigInt(m[2]) * 100n + BigInt((m[3] || '').padEnd(2, '0'));
  return m[1] ? -cents : cents;
}

/**
 * Posting is all-or-nothing: the lines are written first, then every entry the
 * batch touches is re-totalled against the stored lines on the same connection.
 * An unbalanced entry throws, which rolls the whole batch back, so a half
 * posted journal can never exist even if the caller sends it in two requests.
 */
// An entry is only "posted" when it carries a posting status; drafts are allowed to
// be unbalanced while they are being built. Every posted entry, however, must net to
// zero — and the check runs inside the same transaction as the write.
const POSTED_STATUSES = new Set(['posted', 'Posted', 'POSTED', 'مرحل', 'مرحّل', 'معتمدة', 'معتمد', 'مقفل']);
const isPosted = (data) => POSTED_STATUSES.has(String(data?.status ?? '').trim());

async function assertJournalsBalanced(client, companyId, clean) {
  const touched = [...new Set(clean.filter((r) => isPosted(r.data)).map((r) => String(r.data?.number ?? '')).filter(Boolean))];
  if (!touched.length) return;
  const { rows } = await client.query(
    'SELECT record_id, data FROM tenant_record WHERE company_id = $1 AND entity_key = $2 AND deleted_at IS NULL',
    [companyId, JOURNAL],
  );
  const totals = new Map(touched.map((n) => [n, { debit: 0n, credit: 0n }]));
  for (const row of rows) {
    const data = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
    const entry = totals.get(String(data?.number ?? ''));
    if (!entry) continue;
    entry.debit += centsOf(data.debit, String(data?.number ?? ''));
    entry.credit += centsOf(data.credit, String(data?.number ?? ''));
  }
  for (const [number, t] of totals) {
    if (t.debit === t.credit) continue;
    const fmt = (c) => (Number(c) / 100).toFixed(2);
    throw new ApiError(422, 'journal_unbalanced',
      `Journal entry ${number} does not balance: debits ${fmt(t.debit)} vs credits ${fmt(t.credit)}. Nothing was posted.`,
      `القيد ${number} غير متوازن: مدين ${fmt(t.debit)} مقابل دائن ${fmt(t.credit)}. لم يتم ترحيل أي سطر.`,
      { entry: number, debit: fmt(t.debit), credit: fmt(t.credit) });
  }
}

function shape(row) {
  return { id: row.record_id, data: row.data, updatedAt: row.updated_at, legacyId: row.legacy_id };
}

/* ------------------------------------------------------------------ */
/* Full snapshot                                                       */
/* ------------------------------------------------------------------ */
stateRouter.get('/', requireAuth(), async (req, res, next) => {
  try {
    const { companyId } = await activeCompany(req, 'record.read');
    const data = await withTransaction(async (client) => {
      const { rows } = await client.query(
        `SELECT entity_key, record_id, data, legacy_id, updated_at FROM tenant_record
          WHERE company_id = $1 AND deleted_at IS NULL ORDER BY entity_key, created_at`,
        [companyId],
      );
      const out = Object.fromEntries(ENTITIES.map((k) => [k, []]));
      const legacyCopies = {};
      for (const r of rows) {
        // Architecture C: the accounting core is read from its typed tables,
        // which are authoritative. Rows still sitting in the generic table for
        // those entities are pre-migration leftovers and are only counted.
        if (isRelational(r.entity_key)) {
          legacyCopies[r.entity_key] = (legacyCopies[r.entity_key] || 0) + 1;
          continue;
        }
        (out[r.entity_key] ||= []).push(shape(r));
      }
      for (const entity of C_RELATIONAL) out[entity] = await cList(client, companyId, entity);
      out.__meta = { storage: 'architecture-c', legacyCopies };
      return out;
    }, companyId);
    const meta = data.__meta; delete data.__meta;
    res.json({ ok: true, companyId, entities: ENTITIES, architecture: 'C', storage: meta.storage,
      legacyCopies: meta.legacyCopies, data,
      counts: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v.length])) });
  } catch (err) { next(err); }
});

stateRouter.get('/export', requireAuth(), async (req, res, next) => {
  try {
    const { companyId } = await activeCompany(req, 'record.export');
    const { rows: c } = await query('SELECT name, locale, currency FROM company WHERE id = $1', [companyId]);
    const data = await withTransaction(async (client) => {
      const { rows } = await client.query(
        'SELECT entity_key, record_id, data, legacy_id, updated_at FROM tenant_record WHERE company_id = $1 AND deleted_at IS NULL ORDER BY entity_key, created_at',
        [companyId],
      );
      const out = rows.filter((r) => !isRelational(r.entity_key)).map((r) => ({ entity: r.entity_key, ...shape(r) }));
      for (const entity of C_RELATIONAL) {
        for (const rec of await cList(client, companyId, entity)) out.push({ entity, ...rec });
      }
      return out;
    }, companyId);
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', attachmentHeader(`daftar-${c[0]?.name || 'company'}-${stamp}.json`, `daftar-company-${stamp}.json`));
    res.send(JSON.stringify({ app: 'daftar', format: 1, exportedAt: new Date().toISOString(), company: { id: companyId, ...c[0] }, entities: ENTITIES, records: data }, null, 2));
    await audit('records.exported', { userId: req.auth.user.id, companyId, meta: { records: data.length }, ip: clientIp(req) });
  } catch (err) { next(err); }
});

/* ------------------------------------------------------------------ */
/* Storage proof: which tables hold the data, and does it reconcile    */
/* ------------------------------------------------------------------ */
stateRouter.get('/reconcile', requireAuth(), async (req, res, next) => {
  try {
    const { companyId } = await activeCompany(req, 'record.read');
    const proof = await withTransaction(async (client) => {
      const tables = {};
      for (const t of ['c_party', 'c_product', 'c_account', 'c_invoice', 'c_invoice_line',
        'c_payment', 'c_journal_entry', 'c_journal_line', 'c_purchase', 'c_employee']) {
        const { rows } = await client.query(`SELECT COUNT(*)::int AS n FROM ${t} WHERE company_id = $1`, [companyId]);
        tables[t] = rows[0].n;
      }
      const { rows: legacy } = await client.query(
        "SELECT entity_key, COUNT(*)::int AS n FROM tenant_record WHERE company_id = $1 AND deleted_at IS NULL GROUP BY 1 ORDER BY 1",
        [companyId]);
      const reconcile = await cReconcile(client, companyId);
      return { architecture: 'C', tables, tenantRecord: legacy, reconcile };
    }, companyId);
    res.json({ ok: true, companyId, ...proof });
  } catch (err) { next(err); }
});

/* ------------------------------------------------------------------ */
/* Upsert / delete                                                     */
/* ------------------------------------------------------------------ */
stateRouter.post('/records', requireAuth(), async (req, res, next) => {
  try {
    const { companyId } = await activeCompany(req, 'record.write');
    const entity = assertEntity(String(req.body?.entity || ''));
    const records = Array.isArray(req.body?.records) ? req.body.records : [];
    if (!records.length) throw bad('no_records', 'No records were provided.', 'لم يتم إرسال سجلات.');
    if (records.length > 500) throw bad('too_many', 'Send at most 500 records per request.', 'أرسل 500 سجل كحد أقصى في الطلب.');

    const clean = records.map((r) => {
      const id = String(r?.id ?? r?.data?.id ?? '').trim();
      if (!id || id.length > 120) throw bad('bad_record', 'Every record needs an id.', 'كل سجل يحتاج إلى معرّف.');
      const data = r?.data ?? r;
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw bad('bad_record', 'Record data must be an object.', 'بيانات السجل يجب أن تكون كائناً.');
      // Money and quantities are validated on the way in: the JSON column is a
      // storage path too, so it follows the same precision rules as the typed
      // tables instead of trusting whatever the client sent.
      return { id, data: cleanRecord(entity, data) };
    });

    const saved = await saveWithRetry(() => withTransaction(async (client) => {
      // Relational entities go straight into their typed tables. Journal lines
      // are imported as a batch so an entry is posted once, after every line of
      // that entry is stored; the database refuses to set `posted` on an entry
      // whose lines do not net to zero, so nothing is half-posted.
      if (isRelational(entity)) {
        let count;
        try {
          count = await cImport(client, companyId, entity, clean.map((r) => ({ id: r.id, data: r.data })));
        } catch (err) {
          if (!err.mapped) throw mapSqliteError(err, entity, err.journalEntry ?? clean[0]?.id);
          throw err;
        }
        // Every saved invoice, credit note, receipt, payment and purchase is
        // carried into the general ledger in the same transaction, so a
        // document and its accounting entry are never out of step. Posting is
        // once-only, so re-saving an unchanged document adds no second entry.
        await ensureChart(client, companyId);
        const posting = await postSaved(client, companyId, entity, clean.map((r) => r.id));
        return { count, posting };
      }
      let n = 0;
      for (const r of clean) {
        await client.query(
          `INSERT INTO tenant_record (company_id, entity_key, record_id, data, created_by)
           VALUES ($1,$2,$3,$4,$5)
           ON CONFLICT (company_id, entity_key, record_id)
           DO UPDATE SET data = EXCLUDED.data, updated_at = now(), deleted_at = NULL`,
          [companyId, entity, r.id, r.data, req.auth.user.id],
        );
        n += 1;
      }
      return { count: n, posting: { posted: 0, entries: [] } };
    }, companyId));

    await audit('records.saved', { userId: req.auth.user.id, companyId,
      meta: { entity, count: saved.count, posted: saved.posting.posted }, ip: clientIp(req) });
    res.json({ ok: true, entity, saved: saved.count, posting: saved.posting });
  } catch (err) { next(err); }
});

stateRouter.delete('/records/:entity/:recordId', requireAuth(), async (req, res, next) => {
  try {
    const { companyId } = await activeCompany(req, 'record.delete');
    const entity = assertEntity(String(req.params.entity));
    const id = String(req.params.recordId);
    const n = await withTransaction(async (client) => {
      if (isRelational(entity)) {
        // A document that already reached the ledger is history: deleting it
        // would orphan an accounting entry. Cancelling is the supported path,
        // and this check runs before anything is touched.
        await assertNotPosted(client, companyId, entity, id);
        let removed;
        try { removed = await cDelete(client, companyId, entity, id); }
        catch (err) { throw mapSqliteError(err, entity, id); }
        // Any pre-migration copy is retired too, so a later downgrade cannot
        // resurrect a record the user deleted.
        await client.query(
          'UPDATE tenant_record SET deleted_at = now() WHERE company_id = $1 AND entity_key = $2 AND record_id = $3 AND deleted_at IS NULL',
          [companyId, entity, id],
        );
        return removed;
      }
      const { rowCount } = await client.query(
        'UPDATE tenant_record SET deleted_at = now() WHERE company_id = $1 AND entity_key = $2 AND record_id = $3 AND deleted_at IS NULL',
        [companyId, entity, id],
      );
      return rowCount;
    }, companyId);
    if (!n) throw notFound();
    await audit('records.deleted', { userId: req.auth.user.id, companyId, meta: { entity, id }, ip: clientIp(req) });
    res.json({ ok: true, deleted: n });
  } catch (err) { next(err); }
});

/* ------------------------------------------------------------------ */
/* One-shot migration of the desktop app's local data into the tenant  */
/* ------------------------------------------------------------------ */
stateRouter.post('/import', requireAuth(), async (req, res, next) => {
  try {
    const { companyId } = await activeCompany(req, 'record.import');
    const rowsIn = req.body?.data && typeof req.body.data === 'object' ? req.body.data : null;
    if (!rowsIn) throw bad('no_data', 'No data was provided.', 'لم يتم إرسال بيانات.');

    const result = await withTransaction(async (client) => {
      const { rows: existing } = await client.query(
        'SELECT count(*)::int AS n FROM tenant_record WHERE company_id = $1',
        [companyId],
      );
      if (existing[0].n > 0 && !req.body.merge) {
        throw new ApiError(409, 'target_not_empty',
          'This company already holds records. Send merge=true to add to it.',
          'هذه الشركة تحتوي على سجلات بالفعل. أرسل merge=true للإضافة إليها.');
      }
      const summary = {};
      const quarantined = [];
      let total = 0;
      for (const [entityKey, list] of Object.entries(rowsIn)) {
        assertEntity(entityKey);
        if (!Array.isArray(list)) continue;
        for (const r of list) {
          const id = String(r?.id ?? r?.data?.id ?? '').trim();
          if (!id) continue;
          const data = r?.data ?? r;
          // Legacy payloads are not trusted either. A record whose money or
          // quantity cannot be represented exactly is quarantined and reported
          // by id, never coerced into something that looks close enough.
          let clean;
          try {
            clean = cleanRecord(entityKey, data);
          } catch (err) {
            if (err?.status !== 422) throw err;
            quarantined.push({ entity: entityKey, id, code: err.code, field: err.field });
            continue;
          }
          if (isRelational(entityKey)) {
            try {
              await cSave(client, companyId, entityKey, id, clean, { legacyId: r?.legacyId ?? null });
            } catch (err) {
              const mapped = mapSqliteError(err, entityKey, id);
              quarantined.push({ entity: entityKey, id, code: mapped.code, field: mapped.field });
              continue;
            }
            summary[entityKey] = (summary[entityKey] || 0) + 1;
            total += 1;
            continue;
          }
          await client.query(
            `INSERT INTO tenant_record (company_id, entity_key, record_id, data, legacy_id, created_by)
             VALUES ($1,$2,$3,$4,$5,$6)
             ON CONFLICT (company_id, entity_key, record_id)
             DO UPDATE SET data = EXCLUDED.data, updated_at = now(), deleted_at = NULL`,
            [companyId, entityKey, id, clean, r?.legacyId ?? null, req.auth.user.id],
          );
          summary[entityKey] = (summary[entityKey] || 0) + 1;
          total += 1;
        }
      }
      return { summary, total, quarantined };
    }, companyId);

    await audit('records.imported', { userId: req.auth.user.id, companyId, meta: { total: result.total, entities: Object.keys(result.summary).length }, ip: clientIp(req) });
    res.json({ ok: true, companyId, imported: result.total, entities: result.summary, quarantined: result.quarantined });
  } catch (err) { next(err); }
});
