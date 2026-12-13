import { query } from './db.js';
import { config } from './config.js';
import { randomToken, sha256, ApiError } from './util.js';

export async function createSession({ userId, companyId = null, label = null, ip = null, remember = true }) {
  const token = randomToken(32);
  const ttlMs = (remember ? config.sessionTtlDays * 24 * 3600 : config.sessionTtlHoursShort * 3600) * 1000;
  const expiresAt = new Date(Date.now() + ttlMs).toISOString();
  const { rows } = await query(
    `INSERT INTO auth_session (user_id, company_id, token_hash, label, ip, remember, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, expires_at`,
    [userId, companyId, sha256(token), label, ip, remember, expiresAt],
  );
  return { token, id: rows[0].id, expiresAt: rows[0].expires_at };
}

export async function findSession(token) {
  if (!token || typeof token !== 'string') return null;
  const { rows } = await query(
    `SELECT s.id, s.user_id, s.company_id, s.expires_at, s.revoked_at, s.label, s.remember,
            u.full_name, u.email, u.email_verified_at, u.status, u.mobile, u.locale,
            u.username, u.account_kind
       FROM auth_session s
       JOIN app_user u ON u.id = s.user_id
      WHERE s.token_hash = $1`,
    [sha256(token)],
  );
  if (!rows.length) return null;
  const s = rows[0];
  if (s.revoked_at) return null;
  if (new Date(s.expires_at).getTime() < Date.now()) return null;
  if (s.status !== 'active') return null;
  return s;
}

export async function touchSession(sessionId) {
  await query('UPDATE auth_session SET last_seen_at = now() WHERE id = $1', [sessionId]);
}

export async function revokeSession(sessionId) {
  await query('UPDATE auth_session SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL', [sessionId]);
}

export async function revokeAllSessions(userId, exceptId = null) {
  await query(
    `UPDATE auth_session SET revoked_at = now()
      WHERE user_id = $1 AND revoked_at IS NULL AND ($2::uuid IS NULL OR id <> $2)`,
    [userId, exceptId],
  );
}

export async function setSessionCompany(sessionId, companyId) {
  await query('UPDATE auth_session SET company_id = $2 WHERE id = $1', [sessionId, companyId]);
}

export async function listSessions(userId) {
  const { rows } = await query(
    `SELECT id, label, ip, created_at, last_seen_at, expires_at, company_id
       FROM auth_session
      WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now()
      ORDER BY last_seen_at DESC`,
    [userId],
  );
  return rows;
}

export function bearerFrom(req) {
  const h = req.headers.authorization || '';
  const m = h.match(/^Bearer\s+(.+)$/i);
  if (m) return m[1].trim();
  // Electron/browser fallback for environments that cannot set headers on
  // top-level navigations. Never used for cross-site GETs (see app.js CSRF guard).
  const q = req.query?.access_token;
  return typeof q === 'string' && q.length > 20 ? q : null;
}

/** Express middleware: resolves req.auth = { user, session, membership } */
export function requireAuth({ roles = null } = {}) {
  return async (req, _res, next) => {
    try {
      const token = bearerFrom(req);
      const session = await findSession(token);
      if (!session) {
        return next(new ApiError(401, 'unauthenticated', 'Your session has expired. Please sign in again.', 'انتهت جلستك. سجّل الدخول من جديد.'));
      }

      let membership = null;
      let companyId = session.company_id;
      if (companyId) {
        const { rows } = await query(
          'SELECT company_id, role, status FROM membership WHERE user_id = $1 AND company_id = $2 AND status = $3',
          [session.user_id, companyId, 'active'],
        );
        membership = rows[0] || null;
        if (!membership) companyId = null;
      }
      if (!companyId) {
        const { rows } = await query(
          `SELECT m.company_id, m.role FROM membership m
            WHERE m.user_id = $1 AND m.status = 'active'
            ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'accountant' THEN 2 ELSE 3 END, m.created_at
            LIMIT 1`,
          [session.user_id],
        );
        if (rows.length) {
          companyId = rows[0].company_id;
          membership = rows[0];
          await setSessionCompany(session.id, companyId);
        }
      }
      if (roles && (!membership || !roles.includes(membership.role))) {
        return next(Object.assign(new Error('forbidden'), { status: 403, code: 'forbidden' }));
      }

      req.auth = {
        user: {
          id: session.user_id, fullName: session.full_name, email: session.email,
          emailVerified: Boolean(session.email_verified_at), mobile: session.mobile, locale: session.locale,
          username: session.username || null, accountKind: session.account_kind || 'email',
        },
        session: { id: session.id, label: session.label, remember: session.remember, expiresAt: session.expires_at },
        companyId,
        role: membership?.role || null,
      };
      touchSession(session.id).catch(() => {});
      next();
    } catch (err) {
      next(err);
    }
  };
}
