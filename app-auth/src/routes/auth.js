import express from 'express';
import { query, withTransaction } from '../db.js';
import { config } from '../config.js';
import {
  ApiError, bad, unauthorized, conflict, notFound,
  hashPassword, verifyPassword, validatePassword, validateEmail, validateName,
  validateMobile, normalizeEmail, normalizeLocale, randomToken, sha256,
  enforceRateLimit, audit, clientIp, timingSafeEqualStr,
} from '../util.js';
import { sendEmail } from '../mail.js';
import {
  createSession, revokeSession, revokeAllSessions, listSessions,
  setSessionCompany, bearerFrom, findSession, requireAuth,
} from '../sessions.js';
import { ROLE_PERMISSIONS, ROLE_LABELS } from '../permissions.js';
import { validateUsername } from '../local-registration.js';

export const authRouter = express.Router();

const DEVICE_LABEL_RE = /^[\w .·()\/,+-]{0,80}$/u;
function deviceLabel(req, explicit) {
  if (typeof explicit === 'string' && DEVICE_LABEL_RE.test(explicit)) return explicit.trim();
  const ua = req.headers['user-agent'] || '';
  if (/Electron/i.test(ua)) return 'Electron';
  if (/iPhone|iPad/i.test(ua)) return 'iOS Safari';
  if (/Android/i.test(ua)) return 'Android';
  if (/Macintosh/i.test(ua)) return 'macOS · Safari/Chrome';
  if (/Windows/i.test(ua)) return 'Windows';
  return 'Browser';
}

function publicUser(u) {
  // A local account keeps a sentinel value in the legacy NOT NULL email column
  // so old queries keep working. It must never reach the client as if it were
  // the user's address, and a local account is never reported as verified.
  const isLocal = u.account_kind === 'local';
  return {
    id: u.id, fullName: u.full_name,
    email: isLocal ? (u.contact_email || null) : u.email,
    emailVerified: isLocal ? false : Boolean(u.email_verified_at),
    mobile: u.mobile, locale: u.locale,
    username: u.username || null,
    accountKind: u.account_kind || 'email',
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
  return rows.map((r) => ({
    id: r.id, name: r.name, locale: r.locale, currency: r.currency,
    role: r.role, roleLabel: ROLE_LABELS[r.role], permissions: [...(ROLE_PERMISSIONS[r.role] || [])],
  }));
}

/* ------------------------------------------------------------------ */
/* Registration                                                        */
/* ------------------------------------------------------------------ */
authRouter.post('/register', async (req, res, next) => {
  try {
    const ip = clientIp(req);
    await enforceRateLimit(`register:ip:${ip}`, 10, 3600,
      'Too many sign-up attempts from this network. Try again later.',
      'محاولات تسجيل كثيرة من هذه الشبكة. حاول لاحقاً.');

    const name = validateName(req.body?.fullName ?? req.body?.name);
    const email = validateEmail(req.body?.email);
    const pw = validatePassword(req.body?.password);
    const mobile = validateMobile(req.body?.mobile);
    const locale = normalizeLocale(req.body?.locale);
    const acceptedTerms = req.body?.acceptedTerms !== false;

    for (const v of [name, email, pw, mobile]) {
      if (!v.ok) throw new ApiError(400, v.code, v.en, v.ar);
    }
    if (!acceptedTerms) {
      throw bad('terms_required', 'Please accept the terms to continue.', 'يرجى الموافقة على الشروط للمتابعة.');
    }

    const existing = await query('SELECT id, status, email_verified_at FROM app_user WHERE email_normalized = $1', [email.email]);
    if (existing.rows.length) {
      const row = existing.rows[0];
      // Do not reveal whether an account is active, but do resend verification
      // to a pending account so a legitimate user is never stuck.
      if (row.status === 'pending') {
        await issueVerification(row.id, email.email, name.name, locale);
        await audit('register.duplicate_pending', { userId: row.id, meta: { email: email.email }, ip });
        return res.status(201).json({ ok: true, requiresVerification: true, resent: true });
      }
      await audit('register.duplicate', { meta: { email: email.email }, ip });
      throw conflict('email_taken',
        'An account with this email already exists. Sign in or reset your password.',
        'يوجد حساب بهذا البريد الإلكتروني بالفعل. سجّل الدخول أو أعد تعيين كلمة المرور.');
    }

    const passwordHash = await hashPassword(pw.ok ? req.body.password : '');
    const { rows } = await query(
      `INSERT INTO app_user (full_name, email, email_normalized, password_hash, mobile, locale, status)
       VALUES ($1,$2,$3,$4,$5,$6,'pending') RETURNING id`,
      [name.name, String(req.body.email).trim(), email.email, passwordHash, mobile.mobile, locale],
    );
    const userId = rows[0].id;

    const mail = await issueVerification(userId, email.email, name.name, locale);
    await audit('register.created', { userId, meta: { email: email.email }, ip });

    res.status(201).json({
      ok: true,
      requiresVerification: true,
      email: email.email,
      delivery: mail.status,
      message: 'Check your inbox to activate your account.',
      messageAr: 'تحقق من بريدك لتفعيل حسابك.',
    });
  } catch (err) { next(err); }
});

async function issueVerification(userId, email, name, locale) {
  await query('UPDATE auth_token SET used_at = now() WHERE user_id = $1 AND kind = $2 AND used_at IS NULL', [userId, 'verify']);
  const token = randomToken(32);
  const expiresAt = new Date(Date.now() + config.verifyTtlHours * 3600_000).toISOString();
  await query(
    'INSERT INTO auth_token (user_id, kind, token_hash, expires_at) VALUES ($1,$2,$3,$4)',
    [userId, 'verify', sha256(token), expiresAt],
  );
  const url = `${config.apiUrl}/v/verify?token=${encodeURIComponent(token)}`;
  return sendEmail({
    to: email, template: 'verify', locale, userId,
    vars: { name, url, hours: config.verifyTtlHours },
    meta: { flow: 'registration' },
  });
}

/* ------------------------------------------------------------------ */
/* Email verification                                                  */
/* ------------------------------------------------------------------ */

// Branded landing page reached from the email link. Works in a plain browser,
// inside Electron, and on mobile — no app install required.
authRouter.get('/verify-page', async (req, res, next) => {
  try {
    const token = String(req.query.token || '');
    const locale = normalizeLocale(req.query.lang);
    const html = verifyLandingPage(token, locale);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'");
    res.send(html);
  } catch (err) { next(err); }
});

function verifyLandingPage(token, locale) {
  const C = config.brand;
  const rtl = locale !== 'en';
  const t = rtl
    ? { title: 'تفعيل حسابك', btn: 'تفعيل الحساب', ok: 'تم تفعيل حسابك بنجاح', open: 'فتح دفتر', bad: 'الرابط غير صالح أو منتهي الصلاحية', retry: 'المساعدة' }
    : { title: 'Activate your account', btn: 'Activate account', ok: 'Your account is activated', open: 'Open Daftar', bad: 'This link is invalid or expired', retry: 'Get help' };
  return `<!doctype html><html lang="${rtl ? 'ar' : 'en'}" dir="${rtl ? 'rtl' : 'ltr'}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${t.title} · ${C.name}</title>
<style>
:root{color-scheme:light}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f1f5f4;font-family:'Segoe UI',Tahoma,system-ui,sans-serif;color:#0f3b36;padding:24px}
.card{width:100%;max-width:440px;background:#fff;border-radius:18px;box-shadow:0 10px 40px rgba(15,59,54,.12);overflow:hidden}
.head{background:${C.color};padding:24px 28px;color:#fff}
.brand{font-size:22px;font-weight:700}
.sub{font-size:12px;opacity:.85;margin-top:4px}
.body{padding:28px}
h1{font-size:20px;margin:0 0 12px}
p{font-size:14px;line-height:1.7;color:#3f4b49;margin:0 0 18px}
button,a.btn{width:100%;display:block;text-align:center;border:0;border-radius:10px;background:${C.color};color:#fff;font-size:15px;font-weight:600;padding:14px;cursor:pointer;text-decoration:none}
button:disabled{opacity:.6;cursor:default}
.hide{display:none}
.note{font-size:12px;color:#6b7a78;margin-top:14px}
</style></head><body>
<div class="card">
  <div class="head"><div class="brand">${rtl ? C.nameAr : C.name}</div><div class="sub">${rtl ? C.name : C.nameAr}</div></div>
  <div class="body">
    <h1 id="h">${t.title}</h1>
    <p id="p">${rtl ? 'اضغط الزر لتفعيل حسابك وبدء استخدام دفتر.' : 'Press the button to activate your account and start using Daftar.'}</p>
    <button id="go" ${token ? '' : 'disabled'}>${t.btn}</button>
    <a id="open" class="btn hide" href="${C.supportEmail ? config.appUrl : config.appUrl}">${t.open}</a>
    <div class="note" id="note"></div>
  </div>
</div>
<script>
const token = ${JSON.stringify(token)};
document.getElementById('go').addEventListener('click', async (e) => {
  const b = e.target; b.disabled = true; b.textContent = '…';
  try {
    const r = await fetch('${config.apiUrl}/api/auth/verify', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token })
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j?.error?.messageAr || j?.error?.message || 'error');
    document.getElementById('h').textContent = ${JSON.stringify(t.ok)};
    document.getElementById('p').textContent = j.messageAr || j.message;
    b.classList.add('hide');
    document.getElementById('open').classList.remove('hide');
  } catch (err) {
    document.getElementById('h').textContent = ${JSON.stringify(t.bad)};
    document.getElementById('p').textContent = String(err.message || '');
    b.disabled = false; b.textContent = ${JSON.stringify(t.btn)};
  }
});
</script></body></html>`;
}

authRouter.post('/verify', async (req, res, next) => {
  try {
    const token = String(req.body?.token || '');
    const ip = clientIp(req);
    await enforceRateLimit(`verify:ip:${ip}`, 30, 900,
      'Too many attempts. Try again in a few minutes.', 'محاولات كثيرة. حاول بعد دقائق.');

    if (!token) throw bad('token_required', 'Verification token is required.', 'رمز التفعيل مطلوب.');

    const { rows } = await query(
      `SELECT t.id, t.user_id, t.expires_at, t.used_at, u.email, u.email_normalized, u.full_name, u.locale, u.status, u.email_verified_at
         FROM auth_token t JOIN app_user u ON u.id = t.user_id
        WHERE t.token_hash = $1 AND t.kind = 'verify'`,
      [sha256(token)],
    );
    if (!rows.length) throw bad('token_invalid', 'This link is invalid. Request a new one.', 'الرابط غير صالح. اطلب رابطاً جديداً.');
    const row = rows[0];
    if (row.used_at) {
      // Idempotent double-click: treat as success if the account is active.
      if (row.email_verified_at) {
        return res.json({ ok: true, alreadyVerified: true, message: 'Your email is already confirmed.', messageAr: 'بريدك مؤكد بالفعل.' });
      }
      throw bad('token_used', 'This link was already used. Request a new one.', 'تم استخدام الرابط مسبقاً. اطلب رابطاً جديداً.');
    }
    if (new Date(row.expires_at).getTime() < Date.now()) {
      throw bad('token_expired', 'This link has expired. Request a new one.', 'انتهت صلاحية الرابط. اطلب رابطاً جديداً.');
    }

    const company = await withTransaction(async (client) => {
      await client.query('UPDATE auth_token SET used_at = now() WHERE id = $1', [row.id]);
      await client.query(
        `UPDATE app_user SET email_verified_at = COALESCE(email_verified_at, now()), status = 'active', updated_at = now()
          WHERE id = $1`,
        [row.user_id],
      );
      // Redeem invitations that were waiting for this address before the
      // account existed; they define the person's first company.
      // Portable across PostgreSQL and SQLite: both support UPDATE ... RETURNING,
      // but SQLite has no data-modifying CTEs, so redeem then insert explicitly.
      const { rows: redeemed } = await client.query(
        `UPDATE invitation SET accepted_at = now()
          WHERE email_normalized = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()
        RETURNING company_id, role`,
        [row.email_normalized],
      );
      for (const inv of redeemed) {
        await client.query(
          `INSERT INTO membership (company_id, user_id, role, status)
           VALUES ($1,$2,$3,'active')
           ON CONFLICT (company_id, user_id) DO UPDATE SET role = EXCLUDED.role, status = 'active'`,
          [inv.company_id, row.user_id, inv.role],
        );
      }
      const { rows: existing } = await client.query('SELECT company_id FROM membership WHERE user_id = $1 LIMIT 1', [row.user_id]);
      let companyId = existing[0]?.company_id;
      if (!companyId) {
        const first = String(row.full_name).trim().split(/\s+/)[0] || 'Daftar';
        const name = row.locale === 'en' ? `${first}'s Company` : `شركة ${first}`;
        const { rows: c } = await client.query(
          'INSERT INTO company (name, locale, created_by) VALUES ($1,$2,$3) RETURNING id, name',
          [name, row.locale, row.user_id],
        );
        companyId = c[0].id;
        await client.query(
          "INSERT INTO membership (company_id, user_id, role, status) VALUES ($1,$2,'owner','active')",
          [companyId, row.user_id],
        );
        return c[0];
      }
      const { rows: c } = await client.query('SELECT id, name FROM company WHERE id = $1', [companyId]);
      return c[0];
    });

    const session = await createSession({
      userId: row.user_id, companyId: company.id, label: deviceLabel(req, req.body?.device), ip, remember: true,
    });
    await audit('auth.email_verified', { userId: row.user_id, companyId: company.id, ip });

    sendEmail({
      to: row.email, template: 'welcome', locale: row.locale, userId: row.user_id,
      vars: { name: row.full_name, company: company.name, url: config.appUrl },
    }).catch(() => {});

    res.json({
      ok: true,
      token: session.token,
      expiresAt: session.expiresAt,
      user: { id: row.user_id, fullName: row.full_name, email: row.email, emailVerified: true, locale: row.locale },
      companies: await companiesFor(row.user_id),
      activeCompanyId: company.id,
      message: 'Email confirmed. Welcome to Daftar.',
      messageAr: 'تم تأكيد البريد. أهلاً بك في دفتر.',
    });
  } catch (err) { next(err); }
});

authRouter.post('/resend-verification', async (req, res, next) => {
  try {
    const ip = clientIp(req);
    const email = validateEmail(req.body?.email);
    await enforceRateLimit(`resend:ip:${ip}`, 5, 3600,
      'Too many requests. Try again later.', 'طلبات كثيرة. حاول لاحقاً.');
    if (email.ok) {
      const { rows } = await query(
        "SELECT id, full_name, locale, status, email_verified_at FROM app_user WHERE email_normalized = $1",
        [email.email],
      );
      const u = rows[0];
      if (u && !u.email_verified_at) {
        const { rows: recent } = await query(
          `SELECT 1 FROM auth_token WHERE user_id = $1 AND kind='verify' AND created_at > now() - interval '60 seconds'`,
          [u.id],
        );
        if (!recent.length) await issueVerification(u.id, email.email, u.full_name, u.locale);
      }
    }
    // Always the same answer — never disclose whether an address is registered.
    res.json({ ok: true, message: 'If that email needs confirmation, a new link is on its way.', messageAr: 'إذا كان البريد بحاجة لتأكيد، فسيصلك رابط جديد.' });
  } catch (err) { next(err); }
});

/* ------------------------------------------------------------------ */
/* Login / logout                                                      */
/* ------------------------------------------------------------------ */
authRouter.post('/login', async (req, res, next) => {
  try {
    const ip = clientIp(req);
    // Sign-in accepts an email address or a local username. Whether the value
    // contains '@' decides which column is used, so no username can ever shadow
    // an email address (usernames cannot contain '@' by construction).
    const identifier = String(req.body?.identifier ?? req.body?.email ?? req.body?.username ?? '').trim();
    const emailForm = identifier.includes('@');
    const email = emailForm ? validateEmail(identifier) : { ok: false };
    const usernameForm = emailForm ? { ok: false } : validateUsername(identifier);
    const identity = email.ok
      ? { kind: 'email', value: email.email, label: email.email }
      : (usernameForm.ok ? { kind: 'username', value: usernameForm.normalized, label: usernameForm.username } : null);
    const byUsername = identity?.kind === 'username';
    const badCredentials = () => unauthorized('invalid_credentials',
      byUsername ? 'Username or password is incorrect.' : 'Email or password is incorrect.',
      byUsername ? 'اسم المستخدم أو كلمة المرور غير صحيحة.' : 'البريد الإلكتروني أو كلمة المرور غير صحيحة.');
    const password = String(req.body?.password ?? '');
    const remember = req.body?.remember !== false;

    await enforceRateLimit(`login:ip:${ip}`, 30, 900);
    if (identity) {
      await enforceRateLimit(`login:account:${identity.label}`, 10, 900,
        'Too many failed attempts for this account. Try again in 15 minutes, or reset your password.',
        'محاولات دخول كثيرة لهذا الحساب. حاول بعد 15 دقيقة أو أعد تعيين كلمة المرور.');
    }

    if (!identity || !password) throw badCredentials();

    const { rows } = await query(
      `SELECT id, full_name, email, email_verified_at, password_hash, status, mobile, locale,
              deactivated_at, deactivated_reason, account_kind, username, contact_email
         FROM app_user WHERE ${identity.kind === 'email' ? 'email_normalized' : 'username_normalized'} = $1`,
      [identity.value],
    );
    if (!rows.length) {
      const { dummyVerify } = await import('../util.js');
      await dummyVerify();
      await audit('auth.login_failed', { meta: { email: identity.label, reason: 'no_user' }, ip });
      throw badCredentials();
    }

    const u = rows[0];
    const okPw = await verifyPassword(password, u.password_hash);
    if (!okPw) {
      await audit('auth.login_failed', { userId: u.id, meta: { reason: 'bad_password' }, ip });
      throw badCredentials();
    }
    if (u.status === 'suspended') {
      // A self-service deactivation is reversible by its owner; an
      // administrative suspension is not. The distinction is carried by
      // deactivated_at, never by guessing from the error message.
      if (u.deactivated_at) {
        throw new ApiError(403, 'account_deactivated',
          'This account was deactivated. Use “Reactivate account” with your password to restore it.',
          'تم تعطيل هذا الحساب. استخدم «إعادة تنشيط الحساب» مع كلمة المرور لاستعادته.',
          { restorable: true });
      }
      throw new ApiError(403, 'account_suspended', 'This account is suspended. Contact support.', 'تم إيقاف هذا الحساب. تواصل مع الدعم.', { restorable: false });
    }
    if (!u.email_verified_at && u.account_kind !== 'local') {
      // Only mint a fresh link when the previous one has expired or been used.
      // Re-issuing on every sign-in attempt would silently invalidate the mail
      // already sitting in the user's inbox (and read as "link already used").
      const { rows: live } = await query(
        `SELECT 1 FROM auth_token
          WHERE user_id = $1 AND kind = 'verify' AND used_at IS NULL AND expires_at > now()
          LIMIT 1`,
        [u.id],
      );
      let delivery = 'existing';
      if (!live.length) delivery = (await issueVerification(u.id, u.email, u.full_name, u.locale)).status;
      throw new ApiError(403, 'email_unverified',
        'Confirm your email to continue — the link is in your inbox.', 'أكد بريدك للمتابعة — الرابط في بريدك.',
        { delivery });
    }

    const companies = await companiesFor(u.id);
    let activeCompanyId = companies[0]?.id || null;
    const session = await createSession({
      userId: u.id, companyId: activeCompanyId, label: deviceLabel(req, req.body?.device), ip, remember,
    });
    await query('UPDATE app_user SET last_login_at = now() WHERE id = $1', [u.id]);
    await audit('auth.login', { userId: u.id, companyId: activeCompanyId, ip });

    res.json({
      ok: true,
      token: session.token,
      expiresAt: session.expiresAt,
      user: publicUser(u),
      companies,
      activeCompanyId,
    });
  } catch (err) { next(err); }
});

/**
 * Reactivate a self-deactivated account.
 *
 * Deliberately separate from login: the account row still exists with all its
 * financial history and audit trail, only `status` and the membership rows were
 * flipped. An administrative suspension (no deactivated_at) can never be undone
 * here — that is a support decision, not a self-service action. Rate-limited on
 * the same buckets as login so it cannot be used to probe passwords.
 */
authRouter.post('/restore', async (req, res, next) => {
  try {
    const ip = clientIp(req);
    const email = validateEmail(req.body?.email);
    const password = String(req.body?.password ?? '');

    await enforceRateLimit(`restore:ip:${ip}`, 20, 900);
    if (email.ok) {
      await enforceRateLimit(`login:account:${email.email}`, 10, 900,
        'Too many failed attempts for this account. Try again in 15 minutes, or reset your password.',
        'محاولات دخول كثيرة لهذا الحساب. حاول بعد 15 دقيقة أو أعد تعيين كلمة المرور.');
    }
    if (!email.ok || !password) throw unauthorized('invalid_credentials', 'Email or password is incorrect.', 'البريد الإلكتروني أو كلمة المرور غير صحيحة.');

    const { rows } = await query(
      `SELECT id, full_name, email, email_verified_at, password_hash, status, mobile, locale,
              deactivated_at, deactivated_reason
         FROM app_user WHERE email_normalized = $1`,
      [email.email],
    );
    if (!rows.length) { await audit('auth.restore_failed', { meta: { reason: 'no_user' }, ip }); throw unauthorized('invalid_credentials', 'Email or password is incorrect.', 'البريد الإلكتروني أو كلمة المرور غير صحيحة.'); }
    const u = rows[0];
    if (!(await verifyPassword(password, u.password_hash))) {
      await audit('auth.restore_failed', { userId: u.id, meta: { reason: 'bad_password' }, ip });
      throw unauthorized('invalid_credentials', 'Email or password is incorrect.', 'البريد الإلكتروني أو كلمة المرور غير صحيحة.');
    }
    if (u.status !== 'suspended') {
      // Already active — idempotent success, no new session.
      return res.json({ ok: true, restored: false, alreadyActive: true });
    }
    if (!u.deactivated_at) {
      throw new ApiError(403, 'account_suspended',
        'This account was suspended by an administrator and cannot be reactivated here.',
        'أوقف مسؤول هذا الحساب ولا يمكن إعادة تنشيطه من هنا.', { restorable: false });
    }

    await withTransaction(async () => {
      await query(
        "UPDATE app_user SET status = 'active', deactivated_at = NULL, deactivated_reason = NULL WHERE id = $1",
        [u.id],
      );
      // Only memberships the owner disabled themselves come back. A member
      // suspended by an administrator stays suspended.
      await query(
        `UPDATE membership
            SET status = 'active', disabled_reason = NULL, disabled_at = NULL
          WHERE user_id = $1
            AND disabled_reason = 'account_deactivated'`,
        [u.id],
      );
      await audit('account.restore', { userId: u.id, ip, meta: { previousReason: u.deactivated_reason || 'self_service' } });
    });

    // Also revoke anything minted before the restore window, then hand out a
    // fresh session only if the caller asked for one.
    await revokeAllSessions(u.id);
    const companies = await companiesFor(u.id);
    const activeCompanyId = companies[0]?.id || null;
    const session = await createSession({
      userId: u.id, companyId: activeCompanyId, label: deviceLabel(req, req.body?.device), ip, remember: req.body?.remember !== false,
    });
    await query('UPDATE app_user SET last_login_at = now() WHERE id = $1', [u.id]);

    res.json({
      ok: true,
      restored: true,
      token: session.token,
      expiresAt: session.expiresAt,
      user: publicUser(u),
      companies,
      activeCompanyId,
    });
  } catch (err) { next(err); }
});

authRouter.post('/logout', async (req, res, next) => {
  try {
    const token = bearerFrom(req);
    if (token) {
      const s = await findSession(token);
      if (s) {
        await revokeSession(s.id);
        await audit('auth.logout', { userId: s.user_id, ip: clientIp(req) });
      }
    }
    res.json({ ok: true });
  } catch (err) { next(err); }
});

authRouter.post('/logout-all', requireAuth(), async (req, res, next) => {
  try {
    await revokeAllSessions(req.auth.user.id);
    await audit('auth.logout_all', { userId: req.auth.user.id, ip: clientIp(req) });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

/* ------------------------------------------------------------------ */
/* Session inspection                                                  */
/* ------------------------------------------------------------------ */
authRouter.get('/me', requireAuth(), async (req, res, next) => {
  try {
    res.json({
      ok: true,
      user: req.auth.user,
      role: req.auth.role,
      activeCompanyId: req.auth.companyId,
      companies: await companiesFor(req.auth.user.id),
      session: req.auth.session,
    });
  } catch (err) { next(err); }
});

authRouter.get('/sessions', requireAuth(), async (req, res, next) => {
  try {
    const rows = await listSessions(req.auth.user.id);
    res.json({ ok: true, sessions: rows.map((s) => ({ ...s, current: s.id === req.auth.session.id })) });
  } catch (err) { next(err); }
});

authRouter.delete('/sessions/:id', requireAuth(), async (req, res, next) => {
  try {
    const { rows } = await query('SELECT id, user_id FROM auth_session WHERE id = $1', [req.params.id]);
    if (!rows.length || rows[0].user_id !== req.auth.user.id) throw notFound();
    await revokeSession(rows[0].id);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

authRouter.post('/switch-company', requireAuth(), async (req, res, next) => {
  try {
    const companyId = String(req.body?.companyId || '');
    const { rows } = await query(
      "SELECT company_id, role FROM membership WHERE user_id = $1 AND company_id = $2 AND status = 'active'",
      [req.auth.user.id, companyId],
    );
    if (!rows.length) throw new ApiError(403, 'not_a_member', 'You are not a member of that company.', 'أنت لست عضواً في هذه الشركة.');
    await setSessionCompany(req.auth.session.id, companyId);
    res.json({
      ok: true, activeCompanyId: companyId, role: rows[0].role,
      roleLabel: ROLE_LABELS[rows[0].role],
      permissions: [...(ROLE_PERMISSIONS[rows[0].role] || [])],
    });
  } catch (err) { next(err); }
});

/* ------------------------------------------------------------------ */
/* Password recovery                                                   */
/* ------------------------------------------------------------------ */
authRouter.post('/forgot-password', async (req, res, next) => {
  try {
    const ip = clientIp(req);
    await enforceRateLimit(`forgot:ip:${ip}`, 6, 3600,
      'Too many reset requests. Try again later.', 'طلبات إعادة تعيين كثيرة. حاول لاحقاً.');

    const email = validateEmail(req.body?.email);
    let delivery = 'none';
    if (email.ok) {
      await enforceRateLimit(`forgot:account:${email.email}`, 4, 3600);
      const { rows } = await query(
        "SELECT id, full_name, locale, status FROM app_user WHERE email_normalized = $1",
        [email.email],
      );
      const u = rows[0];
      if (u && u.status !== 'suspended') {
        await query("UPDATE auth_token SET used_at = now() WHERE user_id = $1 AND kind = 'reset' AND used_at IS NULL", [u.id]);
        const token = randomToken(32);
        await query(
          "INSERT INTO auth_token (user_id, kind, token_hash, expires_at) VALUES ($1,'reset',$2,$3)",
          [u.id, sha256(token), new Date(Date.now() + config.resetTtlMinutes * 60_000).toISOString()],
        );
        const url = `${config.apiUrl}/v/reset?token=${encodeURIComponent(token)}`;
        const mail = await sendEmail({
          to: email.email, template: 'reset', locale: u.locale, userId: u.id,
          vars: { name: u.full_name, url, minutes: config.resetTtlMinutes },
          meta: { flow: 'password_reset' },
        });
        delivery = mail.status;
        await audit('auth.password_reset_requested', { userId: u.id, ip });
      }
    }
    res.json({
      ok: true, delivery,
      message: 'If an account exists for that email, a reset link has been sent.',
      messageAr: 'إذا كان هناك حساب بهذا البريد، فقد أُرسل رابط إعادة التعيين.',
    });
  } catch (err) { next(err); }
});

authRouter.get('/reset-page', async (req, res) => {
  const token = String(req.query.token || '');
  const locale = normalizeLocale(req.query.lang);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.send(resetLandingPage(token, locale));
});

function resetLandingPage(token, locale) {
  const C = config.brand;
  const rtl = locale !== 'en';
  const t = rtl
    ? { title: 'كلمة مرور جديدة', pw: 'كلمة المرور الجديدة', pw2: 'تأكيد كلمة المرور', btn: 'حفظ كلمة المرور', ok: 'تم تغيير كلمة المرور', open: 'تسجيل الدخول', mismatch: 'كلمتا المرور غير متطابقتين', short: 'كلمة المرور يجب أن تكون 8 أحرف على الأقل مع حرف ورقم' }
    : { title: 'Choose a new password', pw: 'New password', pw2: 'Confirm password', btn: 'Save password', ok: 'Password updated', open: 'Sign in', mismatch: 'Passwords do not match', short: 'Use at least 8 characters with a letter and a number' };
  return `<!doctype html><html lang="${rtl ? 'ar' : 'en'}" dir="${rtl ? 'rtl' : 'ltr'}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${t.title} · ${C.name}</title>
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f1f5f4;font-family:'Segoe UI',Tahoma,system-ui,sans-serif;color:#0f3b36;padding:24px}
.card{width:100%;max-width:440px;background:#fff;border-radius:18px;box-shadow:0 10px 40px rgba(15,59,54,.12);overflow:hidden}
.head{background:${C.color};padding:24px 28px;color:#fff}
.brand{font-size:22px;font-weight:700}.sub{font-size:12px;opacity:.85;margin-top:4px}
.body{padding:28px}h1{font-size:20px;margin:0 0 16px}
label{display:block;font-size:13px;font-weight:600;margin:14px 0 6px}
input{width:100%;padding:13px;border:1px solid #dfe7e5;border-radius:10px;font-size:15px}
input:focus{outline:2px solid ${C.color}33;border-color:${C.color}}
button,a.btn{width:100%;display:block;text-align:center;border:0;border-radius:10px;background:${C.color};color:#fff;font-size:15px;font-weight:600;padding:14px;margin-top:20px;cursor:pointer;text-decoration:none}
.hide{display:none}.err{color:#b42318;font-size:13px;margin-top:10px;min-height:18px}
</style></head><body>
<div class="card">
  <div class="head"><div class="brand">${rtl ? C.nameAr : C.name}</div><div class="sub">${rtl ? C.name : C.nameAr}</div></div>
  <div class="body">
    <h1>${t.title}</h1>
    <form id="f">
      <label for="p1">${t.pw}</label><input id="p1" type="password" autocomplete="new-password" minlength="8" required>
      <label for="p2">${t.pw2}</label><input id="p2" type="password" autocomplete="new-password" minlength="8" required>
      <div class="err" id="e"></div>
      <button type="submit" id="b">${t.btn}</button>
    </form>
    <a class="btn hide" id="open" href="${config.appUrl}">${t.open}</a>
  </div>
</div>
<script>
const token = ${JSON.stringify(token)};
const e = document.getElementById('e');
document.getElementById('f').addEventListener('submit', async (ev) => {
  ev.preventDefault(); e.textContent = '';
  const p1 = document.getElementById('p1').value, p2 = document.getElementById('p2').value;
  if (p1 !== p2) { e.textContent = ${JSON.stringify(t.mismatch)}; return; }
  const b = document.getElementById('b'); b.disabled = true; b.textContent = '…';
  try {
    const r = await fetch('${config.apiUrl}/api/auth/reset-password', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token, password: p1 })
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j?.error?.messageAr || j?.error?.message || 'error');
    document.getElementById('f').classList.add('hide');
    document.querySelector('h1').textContent = ${JSON.stringify(t.ok)};
    document.getElementById('open').classList.remove('hide');
  } catch (err) {
    e.textContent = String(err.message || ${JSON.stringify(t.short)});
    b.disabled = false; b.textContent = ${JSON.stringify(t.btn)};
  }
});
</script></body></html>`;
}

authRouter.post('/reset-password', async (req, res, next) => {
  try {
    const ip = clientIp(req);
    const token = String(req.body?.token || '');
    const pw = validatePassword(req.body?.password);
    await enforceRateLimit(`reset:ip:${ip}`, 20, 3600);

    if (!token) throw bad('token_required', 'Reset token is required.', 'رمز إعادة التعيين مطلوب.');
    if (!pw.ok) throw new ApiError(400, pw.code, pw.en, pw.ar);

    const { rows } = await query(
      `SELECT t.id, t.user_id, t.expires_at, t.used_at, u.email, u.full_name, u.locale
         FROM auth_token t JOIN app_user u ON u.id = t.user_id
        WHERE t.token_hash = $1 AND t.kind = 'reset'`,
      [sha256(token)],
    );
    if (!rows.length) throw bad('token_invalid', 'This reset link is invalid. Request a new one.', 'رابط إعادة التعيين غير صالح. اطلب رابطاً جديداً.');
    const row = rows[0];
    if (row.used_at) throw bad('token_used', 'This link was already used. Request a new one.', 'تم استخدام الرابط مسبقاً. اطلب رابطاً جديداً.');
    if (new Date(row.expires_at).getTime() < Date.now()) {
      throw bad('token_expired', 'This link has expired. Request a new one.', 'انتهت صلاحية الرابط. اطلب رابطاً جديداً.');
    }

    const hash = await hashPassword(req.body.password);
    await withTransaction(async (client) => {
      await client.query('UPDATE auth_token SET used_at = now() WHERE id = $1', [row.id]);
      await client.query(
        "UPDATE app_user SET password_hash = $2, updated_at = now(), status = CASE WHEN status = 'pending' THEN 'active' ELSE status END, email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1",
        [row.user_id, hash],
      );
      // A password reset invalidates every existing session.
      await client.query('UPDATE auth_session SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [row.user_id]);
    });
    await audit('auth.password_reset_completed', { userId: row.user_id, ip });

    res.json({ ok: true, message: 'Password updated. Sign in with your new password.', messageAr: 'تم تحديث كلمة المرور. سجّل الدخول بكلمة المرور الجديدة.' });
  } catch (err) { next(err); }
});

authRouter.post('/change-password', requireAuth(), async (req, res, next) => {
  try {
    const current = String(req.body?.currentPassword ?? '');
    const pw = validatePassword(req.body?.newPassword);
    if (!pw.ok) throw new ApiError(400, pw.code, pw.en, pw.ar);

    const { rows } = await query('SELECT password_hash FROM app_user WHERE id = $1', [req.auth.user.id]);
    const okPw = await verifyPassword(current, rows[0].password_hash);
    if (!okPw) throw unauthorized('invalid_credentials', 'Current password is incorrect.', 'كلمة المرور الحالية غير صحيحة.');

    await query('UPDATE app_user SET password_hash = $2, updated_at = now() WHERE id = $1', [req.auth.user.id, await hashPassword(req.body.newPassword)]);
    await revokeAllSessions(req.auth.user.id, req.auth.session.id);
    await audit('auth.password_changed', { userId: req.auth.user.id, ip: clientIp(req) });
    res.json({ ok: true, message: 'Password updated. Other sessions were signed out.', messageAr: 'تم تحديث كلمة المرور. تم إنهاء الجلسات الأخرى.' });
  } catch (err) { next(err); }
});

/* ------------------------------------------------------------------ */
/* Profile (optional mobile, name, locale)                             */
/* ------------------------------------------------------------------ */
authRouter.patch('/profile', requireAuth(), async (req, res, next) => {
  try {
    const sets = [];
    const vals = [];
    let i = 1;

    if (req.body?.fullName !== undefined) {
      const n = validateName(req.body.fullName);
      if (!n.ok) throw new ApiError(400, n.code, n.en, n.ar);
      sets.push(`full_name = $${i++}`); vals.push(n.name);
    }
    if (req.body?.mobile !== undefined) {
      const m = validateMobile(req.body.mobile);
      if (!m.ok) throw new ApiError(400, m.code, m.en, m.ar);
      sets.push(`mobile = $${i++}`); vals.push(m.mobile);
    }
    if (req.body?.locale !== undefined) {
      sets.push(`locale = $${i++}`); vals.push(normalizeLocale(req.body.locale));
    }
    if (!sets.length) throw bad('nothing_to_update', 'No changes were provided.', 'لا توجد تغييرات.');

    sets.push('updated_at = now()');
    vals.push(req.auth.user.id);
    const { rows } = await query(
      `UPDATE app_user SET ${sets.join(', ')} WHERE id = $${i} RETURNING id, full_name, email, email_verified_at, mobile, locale`,
      vals,
    );
    await audit('profile.updated', { userId: req.auth.user.id, meta: { fields: Object.keys(req.body) }, ip: clientIp(req) });
    res.json({ ok: true, user: publicUser(rows[0]) });
  } catch (err) { next(err); }
});
