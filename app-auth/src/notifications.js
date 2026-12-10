/**
 * Notification centre.
 *
 * Business alerts are DERIVED from the authoritative Architecture C relational
 * tables — c_invoice / c_invoice_line / c_payment for money, c_product.qty_milli
 * (maintained by the c_stock_move triggers) for stock. Nothing here reads
 * c_generic_record, so an alert can never come from an obsolete generic blob.
 *
 * Derivation is idempotent: each derived alert carries a dedupe_key that is
 * unique per user while unread (partial index notification_unread_dedupe_idx),
 * so re-running the scan after every login never duplicates an alert. Once a
 * user dismisses it, the alert may reappear only if the underlying condition is
 * still true on a later scan — which is the desired behaviour for a reminder.
 */
import { query } from './db.js';

const DAYS_DUE_SOON = 7;
const MAX_PER_KIND = 50;

const isoDay = (d = new Date()) => d.toISOString().slice(0, 10);
const addDays = (n) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

const money = (cents, currency) => {
  const v = Number(cents || 0) / 100;
  return `${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency || ''}`.trim();
};
const qty = (milli) => (Number(milli || 0) / 1000).toLocaleString('en-US', { maximumFractionDigits: 3 });

/** Insert one alert for every member who can act on financial information. */
async function fanout(companyId, alert) {
  const { rows } = await query(
    "SELECT DISTINCT user_id FROM membership WHERE company_id = $1 AND status = 'active' AND role IN ('owner','admin','accountant')",
    [companyId],
  );
  let inserted = 0;
  for (const m of rows) {
    const res = await query(
      `INSERT INTO notification
         (company_id, user_id, kind, severity, title_en, title_ar, body_en, body_ar, link, dedupe_key)
       SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10
        WHERE NOT EXISTS (
          SELECT 1 FROM notification
           WHERE user_id = $2 AND dedupe_key = $10 AND read_at IS NULL)`,
      [companyId, m.user_id, alert.kind, alert.severity, alert.title_en, alert.title_ar,
        alert.body_en || null, alert.body_ar || null, alert.link || null, alert.dedupe_key],
    );
    inserted += res.rowCount || 0;
  }
  return inserted;
}

/**
 * Recompute the three derived alert families for one company.
 * Safe to call on every dashboard load / login; cheap indexed reads.
 */
export async function deriveCompanyAlerts(companyId, { now = isoDay() } = {}) {
  const company = (await query(
    'SELECT currency, low_stock_threshold_milli, invoice_due_days, email_notifications FROM company WHERE id = $1',
    [companyId],
  )).rows[0] || {};
  const currency = company.currency || 'SAR';
  const threshold = Number(company.low_stock_threshold_milli ?? 5000);
  const created = { overdue: 0, due_soon: 0, stock: 0 };

  // ---- 1. Overdue invoices (authoritative: c_invoice balance) --------------
  const overdue = (await query(
    `SELECT id, number, customer_name, total_cents, paid_cents, due
       FROM c_invoice
      WHERE company_id = $1
        AND substr(due, 1, 10) < $2
        AND (total_cents - paid_cents) > 0
        AND lower(coalesce(status, '')) NOT IN ('draft', 'void', 'voided', 'cancelled', 'canceled', 'paid')
      ORDER BY substr(due, 1, 10) ASC
      LIMIT ${MAX_PER_KIND}`,
    [companyId, now],
  )).rows;

  for (const inv of overdue) {
    const balance = Number(inv.total_cents) - Number(inv.paid_cents);
    created.overdue += await fanout(companyId, {
      kind: 'invoice_overdue',
      severity: 'warning',
      title_en: `Overdue invoice ${inv.number}`,
      title_ar: `فاتورة متأخرة ${inv.number}`,
      body_en: `${money(balance, currency)} outstanding since ${String(inv.due).slice(0, 10)}${inv.customer_name ? ` — ${inv.customer_name}` : ''}.`,
      body_ar: `مبلغ مستحق ${money(balance, currency)} منذ ${String(inv.due).slice(0, 10)}${inv.customer_name ? ` — ${inv.customer_name}` : ''}.`,
      link: `/invoices/${inv.id}`,
      dedupe_key: `overdue:${inv.id}:${String(inv.due).slice(0, 10)}`,
    });
  }

  // ---- 2. Outstanding payments falling due soon ---------------------------
  const dueSoon = (await query(
    `SELECT id, number, customer_name, total_cents, paid_cents, due
       FROM c_invoice
      WHERE company_id = $1
        AND substr(due, 1, 10) >= $2
        AND substr(due, 1, 10) <= $3
        AND (total_cents - paid_cents) > 0
        AND lower(coalesce(status, '')) NOT IN ('draft', 'void', 'voided', 'cancelled', 'canceled', 'paid')
      ORDER BY substr(due, 1, 10) ASC
      LIMIT ${MAX_PER_KIND}`,
    [companyId, now, addDays(DAYS_DUE_SOON)],
  )).rows;

  for (const inv of dueSoon) {
    const balance = Number(inv.total_cents) - Number(inv.paid_cents);
    created.due_soon += await fanout(companyId, {
      kind: 'invoice_due_soon',
      severity: 'info',
      title_en: `Payment due ${String(inv.due).slice(0, 10)}`,
      title_ar: `دفعة مستحقة ${String(inv.due).slice(0, 10)}`,
      body_en: `Invoice ${inv.number}: ${money(balance, currency)} to collect.`,
      body_ar: `فاتورة ${inv.number}: ${money(balance, currency)} للتحصيل.`,
      link: `/invoices/${inv.id}`,
      dedupe_key: `due:${inv.id}:${String(inv.due).slice(0, 10)}`,
    });
  }

  // ---- 3. Low stock (authoritative: c_product.qty_milli) ------------------
  const low = (await query(
    `SELECT id, code, name, qty_milli
       FROM c_product
      WHERE company_id = $1
        AND qty_milli <= $2
        AND lower(coalesce(status, '')) NOT IN ('inactive', 'archived')
      ORDER BY qty_milli ASC
      LIMIT ${MAX_PER_KIND}`,
    [companyId, threshold],
  )).rows;

  for (const p of low) {
    created.stock += await fanout(companyId, {
      kind: 'stock_low',
      severity: Number(p.qty_milli) <= 0 ? 'critical' : 'warning',
      title_en: `Low stock: ${p.name}`,
      title_ar: `مخزون منخفض: ${p.name}`,
      body_en: `${qty(p.qty_milli)} remaining (threshold ${qty(threshold)})${p.code ? ` — ${p.code}` : ''}.`,
      body_ar: `${qty(p.qty_milli)} متبقٍ (الحد ${qty(threshold)})${p.code ? ` — ${p.code}` : ''}.`,
      link: `/products`,
      dedupe_key: `stock:${p.id}:${threshold}`,
    });
  }

  return created;
}

export async function createNotification({ companyId = null, userId, kind, severity = 'info', titleEn, titleAr, bodyEn = null, bodyAr = null, link = null, dedupeKey = null }) {
  const { rows } = await query(
    `INSERT INTO notification (company_id, user_id, kind, severity, title_en, title_ar, body_en, body_ar, link, dedupe_key)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     RETURNING id`,
    [companyId, userId, kind, severity, titleEn, titleAr, bodyEn, bodyAr, link, dedupeKey],
  );
  return rows[0]?.id || null;
}

export async function listNotifications(userId, { companyId = null, unreadOnly = false, limit = 30, before = null } = {}) {
  const params = [userId];
  let sql = `SELECT id, company_id, kind, severity, title_en, title_ar, body_en, body_ar, link, read_at, created_at
               FROM notification WHERE user_id = $1`;
  if (companyId) { params.push(companyId); sql += ` AND company_id = $${params.length}`; }
  if (unreadOnly) sql += ' AND read_at IS NULL';
  if (before) { params.push(before); sql += ` AND created_at < $${params.length}`; }
  params.push(Math.min(Number(limit) || 30, 100));
  sql += ` ORDER BY created_at DESC LIMIT $${params.length}`;
  const { rows } = await query(sql, params);
  return rows;
}

export async function unreadCount(userId, companyId = null) {
  const params = [userId];
  let sql = 'SELECT count(*)::int AS n FROM notification WHERE user_id = $1 AND read_at IS NULL';
  if (companyId) { params.push(companyId); sql += ' AND company_id = $2'; }
  const { rows } = await query(sql, params);
  return Number(rows[0]?.n || 0);
}

export async function markRead(userId, { ids = null, all = false, companyId = null } = {}) {
  if (all) {
    const params = [userId];
    let sql = 'UPDATE notification SET read_at = strftime(\'%Y-%m-%dT%H:%M:%fZ\',\'now\') WHERE user_id = $1 AND read_at IS NULL';
    if (companyId) { params.push(companyId); sql += ' AND company_id = $2'; }
    const r = await query(sql, params);
    return r.rowCount || 0;
  }
  if (!Array.isArray(ids) || !ids.length) return 0;
  let n = 0;
  for (const id of ids.slice(0, 100)) {
    const r = await query(
      "UPDATE notification SET read_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = $1 AND user_id = $2 AND read_at IS NULL",
      [id, userId],
    );
    n += r.rowCount || 0;
  }
  return n;
}
