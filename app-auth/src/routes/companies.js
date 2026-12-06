/**
 * Company (tenant) administration: membership, roles, audit.
 *
 * Every route re-checks that the caller is an active member of the company in
 * the URL *and* that the caller's role grants the permission. The database
 * additionally enforces tenant isolation on tenant_record through RLS, so a
 * missed check here cannot leak another company's records.
 */
import express from 'express';
import { query, withTransaction } from '../db.js';
import { requireAuth } from '../sessions.js';
import { can, ROLE_LABELS, PERMISSIONS } from '../permissions.js';
import { ApiError, bad, forbidden, notFound, conflict, audit, clientIp, validateName, normalizeLocale, validateEmail } from '../util.js';
import { sendEmail } from '../mail.js';
import { config } from '../config.js';

export const companiesRouter = express.Router();

async function membership(userId, companyId) {
  const { rows } = await query(
    "SELECT role FROM membership WHERE user_id = $1 AND company_id = $2 AND status = 'active'",
    [userId, companyId],
  );
  return rows[0] || null;
}

async function requireMember(req, permission) {
  const companyId = req.params.companyId;
  if (!/^[0-9a-f-]{36}$/i.test(companyId)) throw notFound();
  const m = await membership(req.auth.user.id, companyId);
  if (!m) throw new ApiError(403, 'not_a_member', 'You are not a member of that company.', 'أنت لست عضواً في هذه الشركة.');
  if (permission && !can(m.role, permission)) throw forbidden();
  return { role: m.role, companyId };
}

/* ------------------------------------------------------------------ */
/* List + create                                                       */
/* ------------------------------------------------------------------ */
companiesRouter.get('/', requireAuth(), async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT c.id, c.name, c.locale, c.currency, c.created_at, m.role,
              (SELECT count(*)::int FROM membership x WHERE x.company_id = c.id AND x.status = 'active') AS members,
              (SELECT count(*)::int FROM tenant_record r WHERE r.company_id = c.id AND r.deleted_at IS NULL) AS records
         FROM membership m JOIN company c ON c.id = m.company_id
        WHERE m.user_id = $1 AND m.status = 'active'
        ORDER BY c.created_at`,
      [req.auth.user.id],
    );
    res.json({
      ok: true,
      companies: rows.map((r) => ({
        id: r.id, name: r.name, locale: r.locale, currency: r.currency, role: r.role,
        roleLabel: ROLE_LABELS[r.role], permissions: PERMISSIONS.filter((p) => can(r.role, p)),
        members: r.members, records: r.records, createdAt: r.created_at,
      })),
      roles: ROLE_LABELS,
    });
  } catch (err) { next(err); }
});

companiesRouter.post('/', requireAuth(), async (req, res, next) => {
  try {
    const name = validateName(req.body?.name);
    if (!name.ok) throw new ApiError(400, name.code, name.en, name.ar);
    const locale = normalizeLocale(req.body?.locale || req.auth.user.locale);
    const currency = String(req.body?.currency || 'SAR').toUpperCase().slice(0, 3);

    const company = await withTransaction(async (client) => {
      const { rows } = await client.query(
        'INSERT INTO company (name, locale, currency, created_by) VALUES ($1,$2,$3,$4) RETURNING id, name, locale, currency',
        [name.name, locale, currency, req.auth.user.id],
      );
      await client.query(
        "INSERT INTO membership (company_id, user_id, role, status) VALUES ($1,$2,'owner','active')",
        [rows[0].id, req.auth.user.id],
      );
      return rows[0];
    });

    await audit('company.created', { userId: req.auth.user.id, companyId: company.id, meta: { name: company.name }, ip: clientIp(req) });
    res.status(201).json({ ok: true, company: { ...company, role: 'owner', roleLabel: ROLE_LABELS.owner } });
  } catch (err) { next(err); }
});

/* ------------------------------------------------------------------ */
/* Read + rename                                                       */
/* ------------------------------------------------------------------ */
companiesRouter.get('/:companyId', requireAuth(), async (req, res, next) => {
  try {
    const { role, companyId } = await requireMember(req, 'company.read');
    const { rows } = await query('SELECT id, name, locale, currency, created_at FROM company WHERE id = $1', [companyId]);
    if (!rows.length) throw notFound();
    const { rows: counts } = await query(
      `SELECT entity_key, count(*)::int AS n FROM tenant_record
        WHERE company_id = $1 AND deleted_at IS NULL GROUP BY entity_key`,
      [companyId],
    );
    res.json({
      ok: true,
      company: rows[0],
      role,
      roleLabel: ROLE_LABELS[role],
      permissions: PERMISSIONS.filter((p) => can(role, p)),
      counts: Object.fromEntries(counts.map((c) => [c.entity_key, c.n])),
    });
  } catch (err) { next(err); }
});

companiesRouter.patch('/:companyId', requireAuth(), async (req, res, next) => {
  try {
    const { role, companyId } = await requireMember(req, 'company.update');
    const sets = [];
    const vals = [];
    let i = 1;
    if (req.body?.name !== undefined) {
      const n = validateName(req.body.name);
      if (!n.ok) throw new ApiError(400, n.code, n.en, n.ar);
      sets.push(`name = $${i++}`); vals.push(n.name);
    }
    if (req.body?.locale !== undefined) { sets.push(`locale = $${i++}`); vals.push(normalizeLocale(req.body.locale)); }
    if (req.body?.currency !== undefined) { sets.push(`currency = $${i++}`); vals.push(String(req.body.currency).toUpperCase().slice(0, 3)); }
    if (!sets.length) throw bad('nothing_to_update', 'No changes were provided.', 'لا توجد تغييرات.');
    vals.push(companyId);
    const { rows } = await query(`UPDATE company SET ${sets.join(', ')} WHERE id = $${i} RETURNING id, name, locale, currency`, vals);
    await audit('company.updated', { userId: req.auth.user.id, companyId, meta: { fields: Object.keys(req.body) }, ip: clientIp(req) });
    res.json({ ok: true, company: rows[0], role });
  } catch (err) { next(err); }
});

/* ------------------------------------------------------------------ */
/* Members                                                             */
/* ------------------------------------------------------------------ */
companiesRouter.get('/:companyId/members', requireAuth(), async (req, res, next) => {
  try {
    const { role, companyId } = await requireMember(req, 'member.read');
    const { rows } = await query(
      `SELECT m.user_id, m.role, m.status, m.created_at, u.full_name, u.email, u.mobile, u.email_verified_at
         FROM membership m JOIN app_user u ON u.id = m.user_id
        WHERE m.company_id = $1
        UNION ALL
       SELECT NULL AS user_id, i.role, 'invited' AS status, i.created_at,
              i.full_name, i.email, NULL AS mobile, NULL AS email_verified_at
         FROM invitation i
        WHERE i.company_id = $1 AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()
        ORDER BY 4`,
      [companyId],
    );
    res.json({
      ok: true, role,
      members: rows.map((r) => ({
        userId: r.user_id, fullName: r.full_name, email: r.email, mobile: r.mobile,
        role: r.role, roleLabel: ROLE_LABELS[r.role], status: r.status,
        verified: Boolean(r.email_verified_at), invited: r.status === 'invited', since: r.created_at,
      })),
    });
  } catch (err) { next(err); }
});

companiesRouter.post('/:companyId/members', requireAuth(), async (req, res, next) => {
  try {
    const { role, companyId } = await requireMember(req, 'member.invite');
    const email = validateEmail(req.body?.email);
    if (!email.ok) throw new ApiError(400, email.code, email.en, email.ar);
    const wanted = String(req.body?.role || 'accountant');
    if (!ROLE_LABELS[wanted]) throw bad('bad_role', 'Unknown role.', 'دور غير معروف.');
    if (wanted === 'owner' && role !== 'owner') throw forbidden('only_owner', 'Only an owner can add another owner.', 'المالك فقط يمكنه إضافة مالك آخر.');

    const { rows: users } = await query('SELECT id, full_name, locale FROM app_user WHERE email_normalized = $1', [email.email]);

    if (!users.length) {
      // Nobody owns that address yet. Park the invitation against the email; it
      // converts itself into a real membership when that person verifies.
      const fullName = String(req.body?.fullName || '').trim().slice(0, 120) || null;
      const { rows: existing } = await query(
        `SELECT id FROM invitation
          WHERE company_id = $1 AND email_normalized = $2 AND accepted_at IS NULL AND revoked_at IS NULL
          LIMIT 1`,
        [companyId, email.email],
      );
      if (existing.length) {
        await query('UPDATE invitation SET role = $2, full_name = COALESCE($3, full_name) WHERE id = $1',
          [existing[0].id, wanted, fullName]);
      } else {
        await query(
          `INSERT INTO invitation (company_id, email, email_normalized, full_name, role, invited_by)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [companyId, String(req.body?.email || '').trim(), email.email, fullName, wanted, req.auth.user.id],
        );
      }
      const { rows: c } = await query('SELECT name FROM company WHERE id = $1', [companyId]);
      const mail = await sendEmail({
        to: email.email, template: 'invite', locale: req.body?.locale === 'en' ? 'en' : 'ar', userId: null,
        vars: {
          inviter: req.auth.user.fullName, company: c[0].name, name: fullName || email.email,
          role: ROLE_LABELS[wanted],
          url: `${config.appUrl}/signup?email=${encodeURIComponent(email.email)}`,
          signupUrl: `${config.appUrl}/signup?email=${encodeURIComponent(email.email)}`,
          pending: true,
        },
        meta: { companyId, role: wanted, pending: true },
      });
      await audit('member.invited', { userId: req.auth.user.id, companyId, meta: { email: email.email, role: wanted }, ip: clientIp(req) });
      return res.status(201).json({
        ok: true, pending: true, delivery: mail.status,
        member: { userId: null, fullName, email: email.email, role: wanted, roleLabel: ROLE_LABELS[wanted], status: 'invited' },
      });
    }
    const target = users[0];

    const { rowCount } = await query(
      `INSERT INTO membership (company_id, user_id, role, status) VALUES ($1,$2,$3,'active')
       ON CONFLICT (company_id, user_id) DO UPDATE SET role = EXCLUDED.role, status = 'active'`,
      [companyId, target.id, wanted],
    );
    if (!rowCount) throw conflict('member_exists', 'That person is already a member.', 'هذا الشخص عضو بالفعل.');

    const { rows: c } = await query('SELECT name FROM company WHERE id = $1', [companyId]);
    const mail = await sendEmail({
      to: email.email, template: 'invite', locale: target.locale, userId: target.id,
      vars: { inviter: req.auth.user.fullName, company: c[0].name, url: config.appUrl },
      meta: { companyId, role: wanted },
    });
    await audit('member.added', { userId: req.auth.user.id, companyId, meta: { member: target.id, role: wanted }, ip: clientIp(req) });
    res.status(201).json({ ok: true, member: { userId: target.id, fullName: target.full_name, email: email.email, role: wanted, roleLabel: ROLE_LABELS[wanted] }, delivery: mail.status });
  } catch (err) { next(err); }
});

companiesRouter.patch('/:companyId/members/:userId', requireAuth(), async (req, res, next) => {
  try {
    const { role, companyId } = await requireMember(req, 'member.role.update');
    const wanted = String(req.body?.role || '');
    if (!ROLE_LABELS[wanted]) throw bad('bad_role', 'Unknown role.', 'دور غير معروف.');
    const target = String(req.params.userId);

    const { rows } = await query('SELECT role FROM membership WHERE company_id = $1 AND user_id = $2', [companyId, target]);
    if (!rows.length) throw notFound();
    if (rows[0].role === 'owner' && role !== 'owner') throw forbidden('only_owner', 'Only an owner can change an owner.', 'المالك فقط يمكنه تعديل المالك.');
    if (rows[0].role === 'owner' && wanted !== 'owner') {
      const { rows: owners } = await query("SELECT count(*)::int AS n FROM membership WHERE company_id = $1 AND role = 'owner' AND status = 'active'", [companyId]);
      if (owners[0].n <= 1) throw conflict('last_owner', 'A company must keep at least one owner.', 'يجب أن تبقى شركة بمالك واحد على الأقل.');
    }
    await query('UPDATE membership SET role = $1 WHERE company_id = $2 AND user_id = $3', [wanted, companyId, target]);
    await audit('member.role_changed', { userId: req.auth.user.id, companyId, meta: { member: target, role: wanted }, ip: clientIp(req) });
    res.json({ ok: true, role: wanted, roleLabel: ROLE_LABELS[wanted] });
  } catch (err) { next(err); }
});

companiesRouter.delete('/:companyId/members/:userId', requireAuth(), async (req, res, next) => {
  try {
    const { role, companyId } = await requireMember(req, 'member.remove');
    const target = String(req.params.userId);
    const { rows } = await query('SELECT role FROM membership WHERE company_id = $1 AND user_id = $2', [companyId, target]);
    if (!rows.length) throw notFound();
    if (rows[0].role === 'owner' && role !== 'owner') throw forbidden('only_owner', 'Only an owner can remove an owner.', 'المالك فقط يمكنه إزالة المالك.');
    if (rows[0].role === 'owner') {
      const { rows: owners } = await query("SELECT count(*)::int AS n FROM membership WHERE company_id = $1 AND role = 'owner' AND status = 'active'", [companyId]);
      if (owners[0].n <= 1) throw conflict('last_owner', 'A company must keep at least one owner.', 'يجب أن تبقى شركة بمالك واحد على الأقل.');
    }
    await query("UPDATE membership SET status = 'disabled' WHERE company_id = $1 AND user_id = $2", [companyId, target]);
    // Any live session of that user inside this tenant must lose access at once.
    await query('UPDATE auth_session SET company_id = NULL WHERE company_id = $1 AND user_id = $2 AND revoked_at IS NULL', [companyId, target]);
    await audit('member.removed', { userId: req.auth.user.id, companyId, meta: { member: target }, ip: clientIp(req) });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

/* ------------------------------------------------------------------ */
/* Audit trail                                                         */
/* ------------------------------------------------------------------ */
companiesRouter.get('/:companyId/audit', requireAuth(), async (req, res, next) => {
  try {
    const { companyId } = await requireMember(req, 'audit.read');
    const limit = Math.min(Number(req.query.limit || 100), 500);
    const { rows } = await query(
      `SELECT a.id, a.action, a.meta, a.ip, a.at, u.email AS actor
         FROM audit_log a LEFT JOIN app_user u ON u.id = a.user_id
        WHERE a.company_id = $1 ORDER BY a.at DESC LIMIT $2`,
      [companyId, limit],
    );
    res.json({ ok: true, entries: rows });
  } catch (err) { next(err); }
});

