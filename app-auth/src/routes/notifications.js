/**
 * Notification center. Every row here is real: alerts are derived on demand from
 * the Architecture C relational tables (c_invoice, c_payment, c_item) by
 * src/notifications.js, then fanned out to the members entitled to see them.
 * Nothing is fabricated client-side any more.
 */
import express from 'express';
import { query } from '../db.js';
import { requireAuth } from '../sessions.js';
import { can } from '../permissions.js';
import { bad, audit, clientIp } from '../util.js';
import { deriveCompanyAlerts, listNotifications, unreadCount, markRead, createNotification } from '../notifications.js';

export const notificationsRouter = express.Router();

async function memberRole(userId, companyId) {
  if (!companyId) return null;
  const { rows } = await query(
    "SELECT role FROM membership WHERE user_id = $1 AND company_id = $2 AND status = 'active'",
    [userId, companyId],
  );
  return rows[0]?.role || null;
}

notificationsRouter.get('/notifications', requireAuth(), async (req, res, next) => {
  try {
    const companyId = req.query.companyId || req.auth.companyId || null;
    const role = companyId ? await memberRole(req.auth.user.id, companyId) : null;
    if (companyId && !role) {
      throw bad('not_a_member', 'You are not a member of that company.', 'أنت لست عضواً في هذه الشركة.');
    }
    const items = await listNotifications(req.auth.user.id, {
      companyId,
      unreadOnly: req.query.unread === '1',
      limit: Math.min(Number(req.query.limit) || 30, 100),
      before: req.query.before || null,
    });
    res.json({ ok: true, notifications: items, unread: await unreadCount(req.auth.user.id, companyId) });
  } catch (err) { next(err); }
});

notificationsRouter.get('/notifications/count', requireAuth(), async (req, res, next) => {
  try {
    const companyId = req.query.companyId || req.auth.companyId || null;
    res.json({ ok: true, unread: await unreadCount(req.auth.user.id, companyId) });
  } catch (err) { next(err); }
});

notificationsRouter.post('/notifications/read', requireAuth(), async (req, res, next) => {
  try {
    const companyId = req.body?.companyId || req.auth.companyId || null;
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.slice(0, 200) : null;
    const all = req.body?.all === true;
    if (!ids && !all) throw bad('nothing_to_mark', 'Choose which notifications to mark as read.', 'حدّد الإشعارات التي تريد تعليمها كمقروءة.');
    const changed = await markRead(req.auth.user.id, { ids, all, companyId });
    res.json({ ok: true, changed, unread: await unreadCount(req.auth.user.id, companyId) });
  } catch (err) { next(err); }
});

/**
 * Recompute the derived alerts for a company. Idempotent: dedupe_key keeps the
 * fan-out from spamming duplicates on repeated calls.
 */
notificationsRouter.post('/notifications/refresh', requireAuth(), async (req, res, next) => {
  try {
    const companyId = req.body?.companyId || req.auth.companyId || null;
    if (!companyId) throw bad('company_required', 'Choose a company first.', 'اختر شركة أولاً.');
    const role = await memberRole(req.auth.user.id, companyId);
    if (!role) throw bad('not_a_member', 'You are not a member of that company.', 'أنت لست عضواً في هذه الشركة.');
    if (!can(role, 'record.read')) throw bad('forbidden', 'You do not have permission for this action.', 'لا تملك صلاحية لهذا الإجراء.');
    const alerts = await deriveCompanyAlerts(companyId);
    res.json({ ok: true, derived: Array.isArray(alerts) ? alerts.length : 0, unread: await unreadCount(req.auth.user.id, companyId) });
  } catch (err) { next(err); }
});

/** A user may push a notification only to themselves (used by UI "remind me"). */
notificationsRouter.post('/notifications/self', requireAuth(), async (req, res, next) => {
  try {
    const { titleEn, titleAr, bodyEn = null, bodyAr = null, link = null } = req.body || {};
    if (!titleEn || !titleAr) throw bad('title_required', 'A title is required.', 'العنوان مطلوب.');
    const id = await createNotification({
      companyId: req.auth.companyId, userId: req.auth.user.id, kind: 'note', severity: 'info',
      titleEn: String(titleEn).slice(0, 160), titleAr: String(titleAr).slice(0, 160),
      bodyEn, bodyAr, link,
    });
    await audit('notification.self', { userId: req.auth.user.id, companyId: req.auth.companyId, ip: clientIp(req) });
    res.json({ ok: true, id });
  } catch (err) { next(err); }
});
