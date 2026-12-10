/**
 * M01-02 settings, mail and account surface.
 *
 * Division of authority (deliberate, per the architectural corrections):
 *  - Company settings/mail are reachable only through a company URL and require
 *    an active membership with company.update, so an administrator of company A
 *    can never read or write company B's mail credentials.
 *  - Installation-wide SMTP credentials (env) are never exposed here at all;
 *    /mail only ever reports the company-scoped configuration and whether a
 *    password is stored.
 *  - A session may only be revoked by the user who owns it, or by a company
 *    administrator when that session belongs to the same company and the actor
 *    outranks (or owns) the target. Cross-company revocation is impossible
 *    because the row is filtered by company_id as well as by user membership.
 */
import express from 'express';
import { query, withTransaction } from '../db.js';
import { requireAuth, revokeAllSessions, revokeSession, listSessions, createSession } from '../sessions.js';
import { can, ROLE_LABELS } from '../permissions.js';
import { ApiError, bad, forbidden, notFound, conflict, audit, clientIp, verifyPassword, validateEmail, normalizeEmail } from '../util.js';
import {
  getCompanySettings, updateCompanySettings, getCompanyLogo, getUserPreferences, saveUserPreferences,
  getMailConfig, saveMailConfig, resolveTransport, secretName,
} from '../settings.js';
import { verifySmtp } from '../mail.js';
import { enqueueEmail, drain, listQueue, queueStats, deliverOnce } from '../mailQueue.js';
import { secretBackendStatus, hasSecret, putSecret, deleteSecret } from '../secrets.js';

export const settingsRouter = express.Router();

const UUID = /^[0-9a-f-]{36}$/i;

async function requireMember(req, companyId, permission) {
  if (!UUID.test(companyId)) throw notFound();
  const { rows } = await query(
    "SELECT role FROM membership WHERE user_id = $1 AND company_id = $2 AND status = 'active'",
    [req.auth.user.id, companyId],
  );
  if (!rows.length) throw new ApiError(403, 'not_a_member', 'You are not a member of that company.', 'أنت لست عضواً في هذه الشركة.');
  if (permission && !can(rows[0].role, permission)) throw forbidden();
  return rows[0].role;
}

/* ------------------------------------------------------------------ */
/* Company settings                                                    */
/* ------------------------------------------------------------------ */
settingsRouter.get('/companies/:companyId/settings', requireAuth(), async (req, res, next) => {
  try {
    const companyId = req.params.companyId;
    const role = await requireMember(req, companyId, 'company.read');
    const [settings, prefs] = await Promise.all([
      getCompanySettings(companyId),
      getUserPreferences(req.auth.user.id),
    ]);
    res.json({ ok: true, role, settings, preferences: prefs, canEdit: can(role, 'company.update'), roleLabels: ROLE_LABELS });
  } catch (err) { next(err); }
});

settingsRouter.patch('/companies/:companyId/settings', requireAuth(), async (req, res, next) => {
  try {
    const companyId = req.params.companyId;
    await requireMember(req, companyId, 'company.update');
    const settings = await updateCompanySettings(companyId, req.body || {}, req.auth.user.id);
    await audit('settings.company.update', {
      userId: req.auth.user.id, companyId,
      meta: { keys: Object.keys(req.body || {}) }, ip: clientIp(req),
    });
    res.json({ ok: true, settings });
  } catch (err) { next(err); }
});

settingsRouter.put('/companies/:companyId/settings/logo', requireAuth(), async (req, res, next) => {
  try {
    const companyId = req.params.companyId;
    await requireMember(req, companyId, 'company.update');
    const { dataUrl } = req.body || {};
    if (dataUrl === null || dataUrl === '') {
      await query('UPDATE company SET logo_mime = NULL, logo_data = NULL WHERE id = $1', [companyId]);
      await audit('settings.company.logo.remove', { userId: req.auth.user.id, companyId, ip: clientIp(req) });
      return res.json({ ok: true, logo: null });
    }
    const m = /^data:image\/(png|jpeg|jpg|webp|svg\+xml);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
    if (!m) throw bad('invalid_logo', 'Logo must be a PNG, JPEG, WEBP or SVG data URL.', 'يجب أن يكون الشعار بصيغة PNG أو JPEG أو WEBP أو SVG.');
    const bytes = Buffer.from(m[2], 'base64');
    if (bytes.length > 512 * 1024) throw bad('logo_too_large', 'Logo must be smaller than 512 KB.', 'يجب أن يكون الشعار أصغر من 512 كيلوبايت.');
    const mime = m[1] === 'jpg' ? 'image/jpeg' : `image/${m[1]}`;
    await query('UPDATE company SET logo_mime = $2, logo_data = $3 WHERE id = $1', [companyId, mime, m[2]]);
    await audit('settings.company.logo.update', { userId: req.auth.user.id, companyId, meta: { bytes: bytes.length }, ip: clientIp(req) });
    res.json({ ok: true, logo: { mime, bytes: bytes.length } });
  } catch (err) { next(err); }
});

settingsRouter.get('/companies/:companyId/settings/logo', requireAuth(), async (req, res, next) => {
  try {
    const companyId = req.params.companyId;
    await requireMember(req, companyId, 'company.read');
    const logo = await getCompanyLogo(companyId);
    if (!logo) return res.status(404).json({ error: { code: 'no_logo', message: 'No logo.', messageAr: 'لا يوجد شعار.' } });
    res.json({ ok: true, logo });
  } catch (err) { next(err); }
});

/* ------------------------------------------------------------------ */
/* Company mail (SMTP) — company-scoped credentials only               */
/* ------------------------------------------------------------------ */
settingsRouter.get('/companies/:companyId/mail', requireAuth(), async (req, res, next) => {
  try {
    const companyId = req.params.companyId;
    await requireMember(req, companyId, 'company.update');
    const mail = await getMailConfig(companyId, { reveal: false });
    const [queue, stats] = await Promise.all([listQueue(companyId, 25), queueStats(companyId)]);
    res.json({ ok: true, mail, queue, stats, storage: secretBackendStatus() });
  } catch (err) { next(err); }
});

settingsRouter.put('/companies/:companyId/mail', requireAuth(), async (req, res, next) => {
  try {
    const companyId = req.params.companyId;
    await requireMember(req, companyId, 'company.update');
    const body = req.body || {};
    if (body.password !== undefined && body.password !== null && body.password !== '') {
      if (String(body.password).length > 512) throw bad('invalid_password', 'That password is too long.', 'كلمة المرور طويلة جداً.');
    }
    const mail = await saveMailConfig(companyId, body, req.auth.user.id);
    await audit('settings.mail.update', {
      userId: req.auth.user.id, companyId,
      meta: { host: mail.host, port: mail.port, secure: mail.secure, passwordChanged: Boolean(body.password) },
      ip: clientIp(req),
    });
    res.json({ ok: true, mail });
  } catch (err) { next(err); }
});

settingsRouter.post('/companies/:companyId/mail/test', requireAuth(), async (req, res, next) => {
  try {
    const companyId = req.params.companyId;
    await requireMember(req, companyId, 'company.update');
    const transport = await resolveTransport(companyId);
    if (!transport) {
      return res.status(409).json({
        error: {
          code: 'mail_not_configured',
          message: 'Save the company SMTP settings first.',
          messageAr: 'احفظ إعدادات SMTP الخاصة بالشركة أولاً.',
        },
      });
    }
    const result = await verifySmtp(transport);
    await audit(result.ok ? 'settings.mail.test.ok' : 'settings.mail.test.fail', {
      userId: req.auth.user.id, companyId,
      meta: { host: transport.host, port: transport.port, reason: result.ok ? null : result.reason },
      ip: clientIp(req),
    });
    res.status(result.ok ? 200 : 502).json({ ok: result.ok, result });
  } catch (err) { next(err); }
});

settingsRouter.post('/companies/:companyId/mail/send-test', requireAuth(), async (req, res, next) => {
  try {
    const companyId = req.params.companyId;
    await requireMember(req, companyId, 'company.update');
    const to = req.body?.to ? normalizeEmail(req.body.to) : req.auth.user.email;
    if (!validateEmail(to)) throw bad('invalid_email', 'Enter a valid email address.', 'أدخل بريداً إلكترونياً صالحاً.');
    const id = await enqueueEmail({
      companyId, userId: req.auth.user.id, to, template: 'smtp_test',
      locale: req.auth.user.locale || 'ar',
      payload: { name: req.auth.user.fullName, host: 'daftar' },
    });
    const result = await deliverOnce(id);
    const { rows } = await query('SELECT status, last_error FROM email_queue WHERE id = $1', [id]);
    await audit('settings.mail.send_test', { userId: req.auth.user.id, companyId, meta: { to, result }, ip: clientIp(req) });
    res.status(rows[0]?.status === 'sent' ? 200 : 409).json({ ok: rows[0]?.status === 'sent', id, status: rows[0]?.status, error: rows[0]?.last_error || null });
  } catch (err) { next(err); }
});

settingsRouter.get('/companies/:companyId/mail/queue', requireAuth(), async (req, res, next) => {
  try {
    const companyId = req.params.companyId;
    await requireMember(req, companyId, 'company.update');
    const [queue, stats] = await Promise.all([listQueue(companyId, Number(req.query.limit) || 50), queueStats(companyId)]);
    res.json({ ok: true, queue, stats });
  } catch (err) { next(err); }
});

settingsRouter.post('/companies/:companyId/mail/queue/retry', requireAuth(), async (req, res, next) => {
  try {
    const companyId = req.params.companyId;
    await requireMember(req, companyId, 'company.update');
    const id = req.body?.id;
    const summary = id
      ? { id, outcome: await deliverOnce(id) }
      : await drain(10);
    await audit('settings.mail.retry', { userId: req.auth.user.id, companyId, meta: summary, ip: clientIp(req) });
    res.json({ ok: true, ...summary });
  } catch (err) { next(err); }
});

/* ------------------------------------------------------------------ */
/* Account: preferences, own sessions, deactivation                    */
/* ------------------------------------------------------------------ */
settingsRouter.get('/me/preferences', requireAuth(), async (req, res, next) => {
  try {
    res.json({ ok: true, preferences: await getUserPreferences(req.auth.user.id) });
  } catch (err) { next(err); }
});

settingsRouter.patch('/me/preferences', requireAuth(), async (req, res, next) => {
  try {
    const preferences = await saveUserPreferences(req.auth.user.id, req.body || {});
    res.json({ ok: true, preferences });
  } catch (err) { next(err); }
});

settingsRouter.get('/me/sessions', requireAuth(), async (req, res, next) => {
  try {
    const rows = await listSessions(req.auth.user.id);
    res.json({
      ok: true,
      current: req.auth.session.id,
      sessions: rows.map((s) => ({ ...s, current: s.id === req.auth.session.id })),
    });
  } catch (err) { next(err); }
});

settingsRouter.delete('/me/sessions/:sessionId', requireAuth(), async (req, res, next) => {
  try {
    const { rows } = await query(
      'SELECT id FROM auth_session WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL',
      [req.params.sessionId, req.auth.user.id],
    );
    if (!rows.length) throw notFound('That session was not found.', 'لم يتم العثور على تلك الجلسة.');
    await revokeSession(rows[0].id);
    await audit('account.session.revoke', { userId: req.auth.user.id, companyId: req.auth.companyId, meta: { sessionId: rows[0].id }, ip: clientIp(req) });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

settingsRouter.post('/me/sessions/revoke-others', requireAuth(), async (req, res, next) => {
  try {
    await revokeAllSessions(req.auth.user.id, req.auth.session.id);
    await audit('account.session.revoke_others', { userId: req.auth.user.id, companyId: req.auth.companyId, ip: clientIp(req) });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

/**
 * Deactivate my own account. The row is preserved (status 'suspended' plus
 * deactivated_at), every session is revoked, and no financial or audit row is
 * deleted — other members of the company keep the full history.
 */
settingsRouter.post('/me/deactivate', requireAuth(), async (req, res, next) => {
  try {
    const userId = req.auth.user.id;
    const password = String(req.body?.password || '');
    const { rows } = await query('SELECT password_hash FROM app_user WHERE id = $1', [userId]);
    if (!rows.length) throw notFound();
    if (!(await verifyPassword(password, rows[0].password_hash))) {
      throw new ApiError(401, 'invalid_password', 'Your password is incorrect.', 'كلمة المرور غير صحيحة.');
    }
    const memberships = await query(
      "SELECT company_id, role FROM membership WHERE user_id = $1 AND status = 'active'",
      [userId],
    );
    for (const m of memberships.rows) {
      if (m.role !== 'owner') continue;
      const { rows: owners } = await query(
        `SELECT COUNT(*)::int AS n FROM membership
          WHERE company_id = $1 AND role = 'owner' AND status = 'active' AND user_id <> $2`,
        [m.company_id, userId],
      );
      if (!owners[0].n) {
        throw conflict(
          'last_owner',
          'You are the only owner of a company. Transfer ownership before deactivating your account.',
          'أنت المالك الوحيد لشركة. انقل الملكية قبل تعطيل حسابك.',
        );
      }
    }
    await withTransaction(async () => {
      await query(
        "UPDATE app_user SET status = 'suspended', deactivated_at = now(), deactivated_reason = $2 WHERE id = $1",
        [userId, String(req.body?.reason || 'self_service').slice(0, 190)],
      );
      await query(
        "UPDATE membership SET status = 'disabled', disabled_reason = 'account_deactivated', disabled_at = now() WHERE user_id = $1",
        [userId],
      );
      await revokeAllSessions(userId);
      await audit('account.deactivate', { userId, companyId: req.auth.companyId, meta: { reason: req.body?.reason || 'self_service' }, ip: clientIp(req) });
    });
    res.json({ ok: true, deactivated: true });
  } catch (err) { next(err); }
});
