/**
 * DAFTAR2-AUTH-002 — smart local registration (offline onboarding).
 *
 * Design rules that follow from the specification:
 *
 *  - Nothing here reaches the network. Account + company + membership +
 *    recovery codes are created in one SQLite transaction, so a crash can never
 *    leave a company without an owner or an owner without a company.
 *  - The account is active the moment it exists. `email_verified_at` stays
 *    NULL unless a *real* SMTP confirmation happened later — a local account is
 *    never marked verified, it is simply not gated on verification
 *    (`account_kind = 'local'`).
 *  - Email is optional. When supplied it is stored as an unverified contact
 *    address and used as the account's email identity so it can double as a
 *    login handle; it can never collide with an existing account.
 *  - Recovery codes are returned once, in plaintext, and stored only as
 *    sha256(user_id + ':' + code). Redeeming one marks it used, kills every
 *    session, and mints the same single-use reset token the email flow uses —
 *    so password rules, hashing and session revocation are not re-implemented.
 *  - Deterministic rules only: the "assistant" is a fixed table living in
 *    src/local-registration.js. Same input, same plan, no model, no key.
 */

import express from 'express';
import { randomUUID } from 'node:crypto';
import { query, withTransaction } from '../db.js';
import {
  ApiError, bad, conflict, unauthorized,
  hashPassword, verifyPassword, validatePassword, validateName, validateEmail, normalizeEmail,
  sha256, randomToken, enforceRateLimit, audit, clientIp, timingSafeEqualStr,
} from '../util.js';
import { createSession, revokeAllSessions, requireAuth } from '../sessions.js';
import {
  registrationPlan, activityOptions, regionOptions,
  validateUsername, normalizeUsername,
  generateRecoveryCodes, normalizeRecoveryCode,
} from '../local-registration.js';

export const localRouter = express.Router();

const RECOVERY_CODE_COUNT = 10;
const RESET_TOKEN_MINUTES = 30;

function deviceLabel(req) {
  const ua = req.headers['user-agent'] || '';
  if (/Electron/i.test(ua)) return 'Electron';
  if (/iPhone|iPad/i.test(ua)) return 'iOS Safari';
  if (/Android/i.test(ua)) return 'Android';
  if (/Macintosh/i.test(ua)) return 'macOS app';
  if (/Windows/i.test(ua)) return 'Windows app';
  return 'Desktop app';
}

function publicLocalUser(u) {
  return {
    id: u.id,
    fullName: u.full_name,
    email: u.contact_email || null,
    emailVerified: Boolean(u.email_verified_at),
    mobile: u.mobile,
    locale: u.locale,
    username: u.username,
    accountKind: u.account_kind,
  };
}

async function companiesFor(userId) {
  const { rows } = await query(
    `SELECT c.id, c.name, c.locale, c.currency, m.role, m.status, m.created_at
       FROM membership m JOIN company c ON c.id = m.company_id
      WHERE m.user_id = $1 AND m.status = 'active'
      ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'accountant' THEN 2 ELSE 3 END, m.created_at`,
    [userId],
  );
  return rows.map((c) => ({
    id: c.id, name: c.name, locale: c.locale, currency: c.currency, role: c.role, status: c.status,
  }));
}

function slugify(name) {
  const base = String(name)
    .toLowerCase()
    .replace(/[^a-z0-9\u0600-\u06ff]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return `${base || 'company'}-${randomUUID().slice(0, 8)}`;
}

function codeHash(userId, code) {
  return sha256(`${userId}:${normalizeRecoveryCode(code)}`);
}

/** Every active code for a user, hashed, inside the caller's transaction. */
async function issueRecoveryCodes(client, userId) {
  const codes = generateRecoveryCodes(RECOVERY_CODE_COUNT);
  for (const code of codes) {
    await client.query(
      'INSERT INTO auth_recovery_code (user_id, code_hash) VALUES ($1, $2)',
      [userId, codeHash(userId, code)],
    );
  }
  return codes;
}

/**
 * Registration preview. Pure function of the inputs — the GUI calls this as the
 * user types so the "review financial and tax settings" step is real, not a
 * static list. Never touches the database.
 */
localRouter.post('/plan', async (req, res, next) => {
  try {
    const plan = registrationPlan({
      companyName: req.body?.companyName,
      activity: req.body?.activity,
      lang: req.body?.lang ?? req.body?.language,
      region: req.body?.region,
      currency: req.body?.currency,
    });
    res.json({ ok: true, plan });
  } catch (err) { next(err); }
});

/** Options for the assistant's pickers (activities + regions), localised. */
localRouter.get('/options', async (req, res, next) => {
  try {
    const lang = req.query.lang === 'en' ? 'en' : 'ar';
    res.json({ ok: true, activities: activityOptions(lang), regions: regionOptions() });
  } catch (err) { next(err); }
});

/** Live availability check so the GUI can warn before submit. */
localRouter.get('/username-available', async (req, res, next) => {
  try {
    const ip = clientIp(req);
    await enforceRateLimit(`local:username:${ip}`, 60, 900);
    const v = validateUsername(req.query.username);
    if (!v.ok) return res.json({ ok: true, available: false, reason: v.code, message: v.en, messageAr: v.ar });
    const { rows } = await query(
      'SELECT 1 FROM app_user WHERE username_normalized = $1 LIMIT 1',
      [v.normalized],
    );
    res.json({ ok: true, available: !rows.length, reason: rows.length ? 'username_taken' : null });
  } catch (err) { next(err); }
});

/** Create the local account. Offline, atomic, active immediately. */
localRouter.post('/register', async (req, res, next) => {
  try {
    const ip = clientIp(req);
    await enforceRateLimit(`local:register:${ip}`, 10, 3600,
      'Too many registration attempts. Try again later.',
      'محاولات تسجيل كثيرة. حاول لاحقاً.');

    const fullName = validateName(req.body?.fullName);
    if (!fullName.ok) throw new ApiError(400, fullName.code, fullName.en, fullName.ar);

    const username = validateUsername(req.body?.username);
    if (!username.ok) throw new ApiError(400, username.code, username.en, username.ar);

    const companyName = String(req.body?.companyName ?? '').trim();
    if (companyName.length < 2 || companyName.length > 160) {
      throw bad('company_name_invalid', 'Enter a company name (2–160 characters).', 'أدخل اسم الشركة (من 2 إلى 160 حرفاً).');
    }

    const pw = validatePassword(req.body?.password);
    if (!pw.ok) throw new ApiError(400, pw.code, pw.en, pw.ar);
    if (String(req.body?.password) !== String(req.body?.passwordConfirm ?? '')) {
      throw bad('password_mismatch', 'The two passwords do not match.', 'كلمتا المرور غير متطابقتين.');
    }

    // Optional contact email: validated only when present.
    const rawEmail = String(req.body?.email ?? '').trim();
    let contactEmail = null;
    if (rawEmail) {
      const e = validateEmail(rawEmail);
      if (!e.ok) throw new ApiError(400, e.code, e.en, e.ar);
      contactEmail = e.email;
    }

    const lang = req.body?.lang === 'en' ? 'en' : 'ar';
    const plan = registrationPlan({
      companyName,
      activity: req.body?.activity,
      lang,
      region: req.body?.region,
      currency: req.body?.currency,
    });

    const userId = randomUUID();
    const companyId = randomUUID();
    const passwordHash = await hashPassword(req.body.password);
    // Sentinel keeps the legacy NOT NULL/UNIQUE email columns satisfied without
    // inventing an address the user never gave us.
    const identityEmail = contactEmail || `local+${userId}@daftar.local`;
    const identityNormalized = contactEmail ? normalizeEmail(contactEmail) : `local:${userId}`;

    let codes = [];
    try {
      await withTransaction(async (client) => {
        const taken = await client.query(
          'SELECT 1 FROM app_user WHERE username_normalized = $1 LIMIT 1',
          [username.normalized],
        );
        if (taken.rows.length) {
          throw conflict('username_taken', 'That username is already taken. Choose another.', 'اسم المستخدم مستخدم بالفعل. اختر اسماً آخر.');
        }
        if (contactEmail) {
          const emailTaken = await client.query(
            'SELECT 1 FROM app_user WHERE email_normalized = $1 LIMIT 1',
            [identityNormalized],
          );
          if (emailTaken.rows.length) {
            throw conflict('email_taken', 'That email already has an account. Sign in instead.', 'هذا البريد مرتبط بحساب. سجّل الدخول بدلاً من ذلك.');
          }
        }

        await client.query(
          `INSERT INTO app_user
             (id, full_name, email, email_normalized, email_verified_at, password_hash,
              locale, status, account_kind, username, username_normalized, contact_email,
              onboarding_plan, created_at, updated_at)
           VALUES ($1, $2, $3, $4, NULL, $5, $6, 'active', 'local', $7, $8, $9, $10, now(), now())`,
          [userId, fullName.name || String(req.body.fullName).trim(), identityEmail, identityNormalized,
            passwordHash, plan.language, username.username, username.normalized,
            contactEmail, JSON.stringify(plan)],
        );

        await client.query(
          `INSERT INTO company (id, name, slug, locale, currency, created_by, created_at,
                                activity, region, time_zone, settings_source)
           VALUES ($1, $2, $3, $4, $5, $6, now(), $7, $8, $9, 'local_registration_rules.v1')`,
          [companyId, companyName, slugify(companyName), plan.language, plan.currency,
            userId, plan.activity, plan.region, plan.timeZone],
        );

        // The initial owner seat: assigned here, inside the same transaction,
        // with no client-supplied role anywhere in this handler.
        await client.query(
          `INSERT INTO membership (company_id, user_id, role, status, created_at)
           VALUES ($1, $2, 'owner', 'active', now())`,
          [companyId, userId],
        );

        codes = await issueRecoveryCodes(client, userId);
      });
    } catch (err) {
      if (err instanceof ApiError) throw err;
      if (/UNIQUE constraint failed: app_user\.(username_normalized|email_normalized)/.test(String(err?.message))) {
        throw conflict('username_taken', 'That username or email is already in use.', 'اسم المستخدم أو البريد مستخدم بالفعل.');
      }
      throw err;
    }

    const { rows } = await query(
      `SELECT id, full_name, email, email_verified_at, mobile, locale, username, account_kind, contact_email
         FROM app_user WHERE id = $1`,
      [userId],
    );
    const companies = await companiesFor(userId);
    const activeCompanyId = companies[0]?.id || null;

    const session = await createSession({
      userId, companyId: activeCompanyId, label: deviceLabel(req), ip, remember: true,
    });
    await query('UPDATE app_user SET last_login_at = now() WHERE id = $1', [userId]);
    await audit('auth.local_register', {
      userId, companyId: activeCompanyId, ip,
      meta: { activity: plan.activity, region: plan.region, currency: plan.currency, recoveryCodes: codes.length },
    });

    res.status(201).json({
      ok: true,
      token: session.token,
      expiresAt: session.expiresAt,
      user: publicLocalUser(rows[0]),
      companies,
      activeCompanyId,
      company: {
        id: companyId,
        name: companyName,
        activity: plan.activity,
        activityLabel: plan.activityLabel,
        region: plan.region,
        timeZone: plan.timeZone,
        currency: plan.currency,
        locale: plan.language,
        plan,
      },
      recoveryCodes: codes,
      message: 'Your local account is ready. Save your recovery codes now — they are shown only once.',
      messageAr: 'حسابك المحلي جاهز. احفظ رموز الاستعادة الآن — تُعرض مرة واحدة فقط.',
    });
  } catch (err) { next(err); }
});

/**
 * Redeem a recovery code. Returns a short-lived reset token; the existing
 * /auth/reset-password endpoint then sets the new password with all of its
 * existing validation, hashing and session revocation. No bypass exists here:
 * knowing a code is equivalent to receiving the reset email.
 */
localRouter.post('/recover', async (req, res, next) => {
  try {
    const ip = clientIp(req);
    const username = validateUsername(req.body?.username);
    const code = normalizeRecoveryCode(req.body?.code);
    await enforceRateLimit(`local:recover:${ip}`, 15, 3600,
      'Too many recovery attempts. Try again later.', 'محاولات استعادة كثيرة. حاول لاحقاً.');
    if (username.ok) {
      await enforceRateLimit(`local:recover:acct:${username.normalized}`, 5, 3600,
        'Too many recovery attempts for this account.', 'محاولات استعادة كثيرة لهذا الحساب.');
    }
    if (!username.ok || code.length !== 10) {
      throw unauthorized('recovery_invalid', 'That username or recovery code is not valid.', 'اسم المستخدم أو رمز الاستعادة غير صالح.');
    }

    const { rows } = await query(
      `SELECT u.id, u.full_name, u.username, u.locale, rc.id AS code_id, rc.code_hash, rc.used_at
         FROM app_user u JOIN auth_recovery_code rc ON rc.user_id = u.id
        WHERE u.username_normalized = $1`,
      [username.normalized],
    );

    const wanted = codeHash(rows[0]?.id || 'none', code);
    const match = rows.find((r) => timingSafeEqualStr(r.code_hash, wanted));
    if (!match) {
      await audit('auth.recovery_failed', { meta: { username: username.normalized }, ip });
      throw unauthorized('recovery_invalid', 'That username or recovery code is not valid.', 'اسم المستخدم أو رمز الاستعادة غير صالح.');
    }

    const { rows: mem } = await query(
      "SELECT company_id FROM membership WHERE user_id = $1 AND status = 'active' ORDER BY created_at LIMIT 1",
      [match.id],
    );
    const recoveryCompanyId = mem[0]?.company_id || null;

    // Single use, enforced by the stored state rather than by the client. A
    // code that has already been redeemed is reported as such so the user is
    // not left guessing, and the attempt is audited against their company.
    if (match.used_at) {
      await audit('auth.recovery_reused', { userId: match.id, companyId: recoveryCompanyId, ip, meta: { codeId: match.code_id } });
      throw conflict('recovery_used', 'That recovery code was already used.', 'تم استخدام رمز الاستعادة هذا مسبقاً.');
    }

    // Same token shape as the email reset flow, so the existing
    // /auth/reset-password handler redeems it unchanged (30-minute expiry,
    // single use, hashed at rest).
    const token = randomToken(32);
    const expiresAt = new Date(Date.now() + RESET_TOKEN_MINUTES * 60_000).toISOString();
    await withTransaction(async (client) => {
      // Single use: the UPDATE is conditional, so two simultaneous redemptions
      // cannot both succeed.
      const used = await client.query(
        'UPDATE auth_recovery_code SET used_at = now(), used_ip = $2 WHERE id = $1 AND used_at IS NULL RETURNING id',
        [match.code_id, ip],
      );
      if (!used.rows.length) {
        throw conflict('recovery_used', 'That recovery code was already used.', 'تم استخدام رمز الاستعادة هذا مسبقاً.');
      }
      await client.query(
        `INSERT INTO auth_token (user_id, kind, token_hash, expires_at) VALUES ($1, 'reset', $2, $3)`,
        [match.id, sha256(token), expiresAt],
      );
      await client.query('UPDATE auth_session SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [match.id]);
    });

    await audit('auth.recovery_redeemed', { userId: match.id, companyId: recoveryCompanyId, ip, meta: { codeId: match.code_id } });

    const { rows: left } = await query(
      'SELECT COUNT(*) AS n FROM auth_recovery_code WHERE user_id = $1 AND used_at IS NULL',
      [match.id],
    );

    res.json({
      ok: true,
      token,
      expiresInMinutes: RESET_TOKEN_MINUTES,
      user: { id: match.id, fullName: match.full_name, username: match.username },
      remainingCodes: Number(left[0]?.n || 0),
      message: 'Code accepted. Set a new password to finish recovery.',
      messageAr: 'تم قبول الرمز. عيّن كلمة مرور جديدة لإكمال الاستعادة.',
    });
  } catch (err) { next(err); }
});

/** How many unused codes remain (dashboard nag / profile screen). */
localRouter.get('/recovery-codes', requireAuth(), async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT
         COUNT(*) FILTER (WHERE used_at IS NULL) AS remaining,
         COUNT(*) AS total,
         MAX(created_at) AS issued_at
       FROM auth_recovery_code WHERE user_id = $1`,
      [req.auth.user.id],
    );
    res.json({
      ok: true,
      remaining: Number(rows[0]?.remaining || 0),
      total: Number(rows[0]?.total || 0),
      issuedAt: rows[0]?.issued_at || null,
    });
  } catch (err) { next(err); }
});

/**
 * Rotate recovery codes. Requires the current password (a stolen session must
 * not be able to mint fresh codes), and invalidates every unused code.
 */
localRouter.post('/recovery-codes/rotate', requireAuth(), async (req, res, next) => {
  try {
    const ip = clientIp(req);
    const userId = req.auth.user.id;
    await enforceRateLimit(`local:recover-rotate:${userId}`, 5, 3600);

    const { rows } = await query('SELECT password_hash FROM app_user WHERE id = $1', [userId]);
    const ok = await verifyPassword(String(req.body?.password ?? ''), rows[0].password_hash);
    if (!ok) throw unauthorized('invalid_credentials', 'Password is incorrect.', 'كلمة المرور غير صحيحة.');

    let codes = [];
    await withTransaction(async (client) => {
      await client.query('DELETE FROM auth_recovery_code WHERE user_id = $1 AND used_at IS NULL', [userId]);
      codes = await issueRecoveryCodes(client, userId);
    });

    await audit('auth.recovery_codes_rotated', { userId, ip, meta: { count: codes.length } });
    res.json({ ok: true, recoveryCodes: codes, message: 'New recovery codes issued.', messageAr: 'تم إصدار رموز استعادة جديدة.' });
  } catch (err) { next(err); }
});
