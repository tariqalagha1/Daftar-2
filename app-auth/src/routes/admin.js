/**
 * Administration console backend (M01-02 deliverable 2).
 *
 * Scope rules, enforced here rather than in the UI:
 *  - every route starts from an active membership of the company in the URL;
 *  - session administration is *company-scoped*: a row is only visible and only
 *    revocable when auth_session.company_id equals this company AND the user is
 *    still a member here. An administrator of one company can therefore never
 *    see or revoke a session belonging to another company;
 *  - rank is respected: an admin cannot demote, suspend or sign out an owner,
 *    and only an owner can act on another owner. The last active owner can never
 *    be demoted, suspended or removed (see also routes/companies.js).
 *  - deleting a membership only flips status to 'disabled'. Financial documents,
 *    audit rows and created_by references stay intact.
 */
import express from 'express';
import { query, withTransaction } from '../db.js';
import { requireAuth } from '../sessions.js';
import { can, ROLE_LABELS } from '../permissions.js';
import { ApiError, bad, forbidden, notFound, conflict, audit, clientIp, validateEmail } from '../util.js';
import { enqueueEmail, deliverOnce } from '../mailQueue.js';
import { config } from '../config.js';

export const adminRouter = express.Router();

const UUID = /^[0-9a-f-]{36}$/i;
const RANK = { owner: 4, admin: 3, accountant: 2, viewer: 1 };

async function requireMember(req, companyId, permission) {
  if (!UUID.test(String(companyId || ''))) throw notFound();
  const { rows } = await query(
    "SELECT role FROM membership WHERE user_id = $1 AND company_id = $2 AND status = 'active'",
    [req.auth.user.id, companyId],
  );
  if (!rows.length) throw new ApiError(403, 'not_a_member', 'You are not a member of that company.', 'أنت لست عضواً في هذه الشركة.');
  if (permission && !can(rows[0].role, permission)) throw forbidden();
  return rows[0].role;
}

/** An actor may only act on a member strictly below them, or on themselves. */
function assertOutranks(actorRole, targetRole, actorUserId, targetUserId, action) {
  if (actorUserId === targetUserId) return;
  if (RANK[actorRole] <= RANK[targetRole]) {
    throw forbidden(
      'insufficient_rank',
      `You cannot ${action} a ${ROLE_LABELS[targetRole]?.en || targetRole}.`,
      `لا يمكنك ${action} بصلاحية ${ROLE_LABELS[targetRole]?.ar || targetRole}.`,
    );
  }
}

async function activeOwnerCount(companyId, excludeUserId = null) {
  const { rows } = await query(
    `SELECT COUNT(*)::int AS n FROM membership
      WHERE company_id = $1 AND role = 'owner' AND status = 'active'
        AND ($2::uuid IS NULL OR user_id <> $2)`,
    [companyId, excludeUserId],
  );
  return rows[0].n;
}

async function member(companyId, userId) {
  const { rows } = await query(
    `SELECT m.user_id, m.role, m.status, m.created_at, u.full_name, u.email, u.status AS account_status,
            u.deactivated_at, u.last_login_at, u.email_verified_at
       FROM membership m JOIN app_user u ON u.id = m.user_id
      WHERE m.company_id = $1 AND m.user_id = $2`,
    [companyId, userId],
  );
  return rows[0] || null;
}

/* ------------------------------------------------------------------ */
/* Overview                                                            */
/* ------------------------------------------------------------------ */
adminRouter.get('/companies/:companyId/admin/overview', requireAuth(), async (req, res, next) => {
  try {
    const companyId = req.params.companyId;
    const role = await requireMember(req, companyId, 'member.read');
    const [members, invitations, sessions, audit24, queue] = await Promise.all([
      query(
        `SELECT m.role, m.status, COUNT(*)::int AS n FROM membership m
          WHERE m.company_id = $1 GROUP BY m.role, m.status`,
        [companyId],
      ),
      query(
        `SELECT COUNT(*)::int AS n FROM invitation
          WHERE company_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()`,
        [companyId],
      ),
      query(
        `SELECT COUNT(*)::int AS n FROM auth_session s
           JOIN membership m ON m.user_id = s.user_id AND m.company_id = s.company_id
          WHERE s.company_id = $1 AND s.revoked_at IS NULL AND s.expires_at > now() AND m.status = 'active'`,
        [companyId],
      ),
      query(
        `SELECT COUNT(*)::int AS n FROM audit_log WHERE company_id = $1 AND at >= now() - interval '1 day'`,
        [companyId],
      ),
      query(
        `SELECT status, COUNT(*)::int AS n FROM email_queue WHERE company_id = $1 GROUP BY status`,
        [companyId],
      ),
    ]);
    const byRole = {};
    for (const r of members.rows) {
      const k = `${r.role}`;
      byRole[k] = (byRole[k] || 0) + Number(r.n);
    }
    res.json({
      ok: true,
      role,
      can: {
        manageMembers: can(role, 'member.invite'),
        changeRoles: can(role, 'member.role.update'),
        removeMembers: can(role, 'member.remove'),
        readAudit: can(role, 'audit.read'),
        manageMail: can(role, 'company.update'),
      },
      counts: {
        members: members.rows.reduce((a, r) => a + Number(r.n), 0),
        byRole,
        pendingInvitations: invitations.rows[0].n,
        activeSessions: sessions.rows[0].n,
        auditLast24h: audit24.rows[0].n,
        mailQueue: Object.fromEntries(queue.rows.map((r) => [r.status, Number(r.n)])),
      },
      roleLabels: ROLE_LABELS,
    });
  } catch (err) { next(err); }
});

/* ------------------------------------------------------------------ */
/* Members                                                             */
/* ------------------------------------------------------------------ */
adminRouter.get('/companies/:companyId/admin/members', requireAuth(), async (req, res, next) => {
  try {
    const companyId = req.params.companyId;
    const role = await requireMember(req, companyId, 'member.read');
    const { rows } = await query(
      `SELECT m.user_id, m.role, m.status AS membership_status, m.created_at AS joined_at,
              u.full_name, u.email, u.mobile, u.locale, u.status AS account_status,
              u.email_verified_at, u.last_login_at, u.deactivated_at,
              (SELECT COUNT(*)::int FROM auth_session s
                WHERE s.user_id = m.user_id AND s.company_id = m.company_id
                  AND s.revoked_at IS NULL AND s.expires_at > now()) AS active_sessions
         FROM membership m JOIN app_user u ON u.id = m.user_id
        WHERE m.company_id = $1
        ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'accountant' THEN 2 ELSE 3 END, u.full_name`,
      [companyId],
    );
    res.json({
      ok: true, role, roleLabels: ROLE_LABELS,
      members: rows.map((r) => ({
        userId: r.user_id,
        fullName: r.full_name,
        email: r.email,
        mobile: r.mobile,
        locale: r.locale,
        role: r.role,
        roleLabel: ROLE_LABELS[r.role],
        membershipStatus: r.membership_status,
        accountStatus: r.account_status,
        deactivated: Boolean(r.deactivated_at),
        verified: Boolean(r.email_verified_at),
        activeSessions: Number(r.active_sessions),
        lastLoginAt: r.last_login_at,
        joinedAt: r.joined_at,
      })),
    });
  } catch (err) { next(err); }
});

/** Change role. Guarded by rank and by the last-active-owner rule. */
adminRouter.patch('/companies/:companyId/admin/members/:userId', requireAuth(), async (req, res, next) => {
  try {
    const companyId = req.params.companyId;
    const actorRole = await requireMember(req, companyId, 'member.role.update');
    const userId = req.params.userId;
    const target = await member(companyId, userId);
    if (!target) throw notFound('That member was not found.', 'لم يتم العثور على هذا العضو.');
    const wanted = String(req.body?.role || '');
    if (!ROLE_LABELS[wanted]) throw bad('bad_role', 'Unknown role.', 'دور غير معروف.');
    if (wanted === target.role) return res.json({ ok: true, unchanged: true });

    assertOutranks(actorRole, target.role, req.auth.user.id, userId, 'change the role of');
    if (wanted === 'owner' && actorRole !== 'owner') {
      throw forbidden('only_owner', 'Only an owner can promote someone to owner.', 'المالك فقط يمكنه ترقية شخص إلى مالك.');
    }
    if (target.role === 'owner' && wanted !== 'owner' && (await activeOwnerCount(companyId, userId)) === 0) {
      throw conflict('last_owner', 'A company must keep at least one active owner.', 'يجب أن يبقى للشركة مالك نشط واحد على الأقل.');
    }
    await query('UPDATE membership SET role = $1 WHERE company_id = $2 AND user_id = $3', [wanted, companyId, userId]);
    await audit('admin.member.role', { userId: req.auth.user.id, companyId, meta: { member: userId, from: target.role, to: wanted }, ip: clientIp(req) });
    res.json({ ok: true, role: wanted, roleLabel: ROLE_LABELS[wanted] });
  } catch (err) { next(err); }
});

/** Suspend a member's access to this company (history preserved). */
adminRouter.post('/companies/:companyId/admin/members/:userId/suspend', requireAuth(), async (req, res, next) => {
  try {
    const companyId = req.params.companyId;
    const actorRole = await requireMember(req, companyId, 'member.remove');
    const userId = req.params.userId;
    const target = await member(companyId, userId);
    if (!target) throw notFound('That member was not found.', 'لم يتم العثور على هذا العضو.');
    assertOutranks(actorRole, target.role, req.auth.user.id, userId, 'suspend');
    if (target.role === 'owner' && (await activeOwnerCount(companyId, userId)) === 0) {
      throw conflict('last_owner', 'A company must keep at least one active owner.', 'يجب أن يبقى للشركة مالك نشط واحد على الأقل.');
    }
    await withTransaction(async () => {
      await query(
        "UPDATE membership SET status = 'disabled', disabled_reason = 'admin_suspend', disabled_at = now() WHERE company_id = $1 AND user_id = $2",
        [companyId, userId],
      );
      // Detach this tenant from that user's live sessions; other companies keep theirs.
      await query(
        `UPDATE auth_session SET company_id = NULL
          WHERE company_id = $1 AND user_id = $2 AND revoked_at IS NULL`,
        [companyId, userId],
      );
      await audit('admin.member.suspend', { userId: req.auth.user.id, companyId, meta: { member: userId }, ip: clientIp(req) });
    });
    res.json({ ok: true, suspended: true, financialHistoryPreserved: true });
  } catch (err) { next(err); }
});

adminRouter.post('/companies/:companyId/admin/members/:userId/reactivate', requireAuth(), async (req, res, next) => {
  try {
    const companyId = req.params.companyId;
    const actorRole = await requireMember(req, companyId, 'member.remove');
    const userId = req.params.userId;
    const target = await member(companyId, userId);
    if (!target) throw notFound('That member was not found.', 'لم يتم العثور على هذا العضو.');
    if (target.account_status !== 'active') {
      throw conflict('account_deactivated', 'That account is deactivated and must be restored by its owner.', 'هذا الحساب معطّل ويجب على صاحبه استعادته.');
    }
    assertOutranks(actorRole, target.role, req.auth.user.id, userId, 'reactivate');
    await query(
      "UPDATE membership SET status = 'active', disabled_reason = NULL, disabled_at = NULL WHERE company_id = $1 AND user_id = $2",
      [companyId, userId],
    );
    await audit('admin.member.reactivate', { userId: req.auth.user.id, companyId, meta: { member: userId }, ip: clientIp(req) });
    res.json({ ok: true, reactivated: true });
  } catch (err) { next(err); }
});

/* ------------------------------------------------------------------ */
/* Invitations                                                         */
/* ------------------------------------------------------------------ */
adminRouter.get('/companies/:companyId/admin/invitations', requireAuth(), async (req, res, next) => {
  try {
    const companyId = req.params.companyId;
    await requireMember(req, companyId, 'member.read');
    const { rows } = await query(
      `SELECT i.id, i.email, i.full_name, i.role, i.expires_at, i.created_at,
              i.accepted_at, i.revoked_at,
              CASE WHEN i.accepted_at IS NOT NULL THEN 'accepted'
                   WHEN i.revoked_at IS NOT NULL THEN 'revoked'
                   WHEN i.expires_at <= now() THEN 'expired'
                   ELSE 'pending' END AS state,
              u.full_name AS invited_by
         FROM invitation i LEFT JOIN app_user u ON u.id = i.invited_by
        WHERE i.company_id = $1
        ORDER BY i.created_at DESC LIMIT 200`,
      [companyId],
    );
    res.json({ ok: true, invitations: rows });
  } catch (err) { next(err); }
});

adminRouter.delete('/companies/:companyId/admin/invitations/:id', requireAuth(), async (req, res, next) => {
  try {
    const companyId = req.params.companyId;
    const actorRole = await requireMember(req, companyId, 'member.invite');
    const { rows } = await query(
      'SELECT id, role, accepted_at, revoked_at FROM invitation WHERE id = $1 AND company_id = $2',
      [req.params.id, companyId],
    );
    if (!rows.length) throw notFound();
    if (rows[0].accepted_at) throw conflict('already_accepted', 'That invitation was already accepted.', 'تم قبول هذه الدعوة بالفعل.');
    if (rows[0].revoked_at) return res.json({ ok: true, alreadyRevoked: true });
    if (rows[0].role === 'owner' && actorRole !== 'owner') throw forbidden('only_owner', 'Only an owner can revoke an owner invitation.', 'المالك فقط يمكنه إلغاء دعوة مالك.');
    await query('UPDATE invitation SET revoked_at = now() WHERE id = $1', [rows[0].id]);
    await audit('admin.invitation.revoke', { userId: req.auth.user.id, companyId, meta: { invitation: rows[0].id }, ip: clientIp(req) });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

adminRouter.post('/companies/:companyId/admin/invitations/:id/resend', requireAuth(), async (req, res, next) => {
  try {
    const companyId = req.params.companyId;
    await requireMember(req, companyId, 'member.invite');
    const { rows } = await query(
      `SELECT i.id, i.email, i.full_name, i.role, i.accepted_at, i.revoked_at, c.name AS company_name
         FROM invitation i JOIN company c ON c.id = i.company_id
        WHERE i.id = $1 AND i.company_id = $2`,
      [req.params.id, companyId],
    );
    if (!rows.length) throw notFound();
    const inv = rows[0];
    if (inv.accepted_at || inv.revoked_at) throw conflict('invitation_closed', 'That invitation is closed.', 'هذه الدعوة مغلقة.');
    await query(
      `UPDATE invitation SET expires_at = now() + interval '14 days', revoked_at = NULL WHERE id = $1`,
      [inv.id],
    );
    const url = `${config.appUrl}/signup?email=${encodeURIComponent(inv.email)}`;
    const id = await enqueueEmail({
      companyId, userId: null, to: inv.email, template: 'invite', locale: 'ar',
      payload: { inviter: req.auth.user.fullName, company: inv.company_name, name: inv.full_name || inv.email, role: ROLE_LABELS[inv.role], url, signupUrl: url, pending: true },
    });
    const outcome = await deliverOnce(id);
    await audit('admin.invitation.resend', { userId: req.auth.user.id, companyId, meta: { invitation: inv.id, delivery: outcome }, ip: clientIp(req) });
    const { rows: fresh } = await query('SELECT expires_at FROM invitation WHERE id = $1', [inv.id]);
    res.json({ ok: true, delivery: outcome, expiresAt: fresh[0].expires_at });
  } catch (err) { next(err); }
});

/* ------------------------------------------------------------------ */
/* Sessions (company-scoped only)                                      */
/* ------------------------------------------------------------------ */
adminRouter.get('/companies/:companyId/admin/sessions', requireAuth(), async (req, res, next) => {
  try {
    const companyId = req.params.companyId;
    const actorRole = await requireMember(req, companyId, 'member.read');
    const { rows } = await query(
      `SELECT s.id, s.user_id, s.label, s.ip, s.created_at, s.last_seen_at, s.expires_at,
              u.full_name, u.email, m.role
         FROM auth_session s
         JOIN app_user u ON u.id = s.user_id
         JOIN membership m ON m.user_id = s.user_id AND m.company_id = s.company_id
        WHERE s.company_id = $1 AND s.revoked_at IS NULL AND s.expires_at > now() AND m.status = 'active'
        ORDER BY s.last_seen_at DESC LIMIT 200`,
      [companyId],
    );
    const actorId = req.auth.user.id;
    res.json({
      ok: true,
      sessions: rows.map((r) => ({
        id: r.id,
        userId: r.user_id,
        fullName: r.full_name,
        email: r.email,
        role: r.role,
        roleLabel: ROLE_LABELS[r.role],
        label: r.label,
        ip: r.ip,
        createdAt: r.created_at,
        lastSeenAt: r.last_seen_at,
        expiresAt: r.expires_at,
        current: r.id === req.auth.session.id,
        revocable: r.id !== req.auth.session.id && (r.user_id === actorId || RANK[actorRole] > RANK[r.role]),
      })),
    });
  } catch (err) { next(err); }
});

adminRouter.delete('/companies/:companyId/admin/sessions/:sessionId', requireAuth(), async (req, res, next) => {
  try {
    const companyId = req.params.companyId;
    const actorRole = await requireMember(req, companyId, 'member.remove');
    // The company filter is the isolation guarantee: a session that is not
    // attached to this company is simply not found here.
    const { rows } = await query(
      `SELECT s.id, s.user_id, m.role
         FROM auth_session s
         JOIN membership m ON m.user_id = s.user_id AND m.company_id = s.company_id
        WHERE s.id = $1 AND s.company_id = $2 AND s.revoked_at IS NULL`,
      [req.params.sessionId, companyId],
    );
    if (!rows.length) throw notFound('That session was not found in this company.', 'لم يتم العثور على تلك الجلسة في هذه الشركة.');
    const s = rows[0];
    if (s.id === req.auth.session.id) throw conflict('own_session', 'Use sign out for your own session.', 'استخدم تسجيل الخروج لجلساتك.');
    assertOutranks(actorRole, s.role, req.auth.user.id, s.user_id, 'end the session of');
    await query('UPDATE auth_session SET revoked_at = now() WHERE id = $1', [s.id]);
    await audit('admin.session.revoke', { userId: req.auth.user.id, companyId, meta: { session: s.id, member: s.user_id }, ip: clientIp(req) });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

/* ------------------------------------------------------------------ */
/* Audit history                                                       */
/* ------------------------------------------------------------------ */
adminRouter.get('/companies/:companyId/admin/audit', requireAuth(), async (req, res, next) => {
  try {
    const companyId = req.params.companyId;
    await requireMember(req, companyId, 'audit.read');
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    const action = req.query.action ? `%${String(req.query.action).slice(0, 60)}%` : null;
    const actor = req.query.actor ? `%${String(req.query.actor).slice(0, 120)}%` : null;
    const { rows } = await query(
      `SELECT a.id, a.action, a.meta, a.ip, a.at, u.email AS actor_email, u.full_name AS actor_name
         FROM audit_log a LEFT JOIN app_user u ON u.id = a.user_id
        WHERE a.company_id = $1
          AND ($2::text IS NULL OR a.action LIKE $2)
          AND ($3::text IS NULL OR u.email LIKE $3 OR u.full_name LIKE $3)
        ORDER BY a.at DESC, a.id DESC LIMIT $4 OFFSET $5`,
      [companyId, action, actor, limit, offset],
    );
    const { rows: total } = await query(
      `SELECT COUNT(*)::int AS n FROM audit_log a LEFT JOIN app_user u ON u.id = a.user_id
        WHERE a.company_id = $1
          AND ($2::text IS NULL OR a.action LIKE $2)
          AND ($3::text IS NULL OR u.email LIKE $3 OR u.full_name LIKE $3)`,
      [companyId, action, actor],
    );
    res.json({ ok: true, entries: rows, total: total[0].n, limit, offset });
  } catch (err) { next(err); }
});
