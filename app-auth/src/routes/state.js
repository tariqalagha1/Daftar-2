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
import { ApiError, bad, forbidden, notFound, audit, clientIp } from '../util.js';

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

async function activeCompany(req, permission) {
  const companyId = req.auth.companyId;
  if (!companyId) throw new ApiError(409, 'no_company', 'Select a company first.', 'اختر شركة أولاً.');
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
      for (const r of rows) (out[r.entity_key] ||= []).push(shape(r));
      return out;
    }, companyId);
    res.json({ ok: true, companyId, entities: ENTITIES, data, counts: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v.length])) });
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
      return rows.map((r) => ({ entity: r.entity_key, ...shape(r) }));
    }, companyId);
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="daftar-${c[0]?.name?.replace(/[^\w\u0600-\u06FF-]+/g, '_') || 'company'}-${stamp}.json"`);
    res.send(JSON.stringify({ app: 'daftar', format: 1, exportedAt: new Date().toISOString(), company: { id: companyId, ...c[0] }, entities: ENTITIES, records: data }, null, 2));
    await audit('records.exported', { userId: req.auth.user.id, companyId, meta: { records: data.length }, ip: clientIp(req) });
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
      return { id, data };
    });

    const saved = await withTransaction(async (client) => {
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
      return n;
    }, companyId);

    await audit('records.saved', { userId: req.auth.user.id, companyId, meta: { entity, count: saved }, ip: clientIp(req) });
    res.json({ ok: true, entity, saved });
  } catch (err) { next(err); }
});

stateRouter.delete('/records/:entity/:recordId', requireAuth(), async (req, res, next) => {
  try {
    const { companyId } = await activeCompany(req, 'record.delete');
    const entity = assertEntity(String(req.params.entity));
    const id = String(req.params.recordId);
    const n = await withTransaction(async (client) => {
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
      let total = 0;
      for (const [entityKey, list] of Object.entries(rowsIn)) {
        assertEntity(entityKey);
        if (!Array.isArray(list)) continue;
        for (const r of list) {
          const id = String(r?.id ?? r?.data?.id ?? '').trim();
          if (!id) continue;
          const data = r?.data ?? r;
          await client.query(
            `INSERT INTO tenant_record (company_id, entity_key, record_id, data, legacy_id, created_by)
             VALUES ($1,$2,$3,$4,$5,$6)
             ON CONFLICT (company_id, entity_key, record_id)
             DO UPDATE SET data = EXCLUDED.data, updated_at = now(), deleted_at = NULL`,
            [companyId, entityKey, id, data, r?.legacyId ?? null, req.auth.user.id],
          );
          summary[entityKey] = (summary[entityKey] || 0) + 1;
          total += 1;
        }
      }
      return { summary, total };
    }, companyId);

    await audit('records.imported', { userId: req.auth.user.id, companyId, meta: { total: result.total, entities: Object.keys(result.summary).length }, ip: clientIp(req) });
    res.json({ ok: true, companyId, imported: result.total, entities: result.summary });
  } catch (err) { next(err); }
});
