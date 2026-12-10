import fs from 'node:fs';
import path from 'node:path';
import nodemailer from 'nodemailer';
import { config, smtpConfigured } from './config.js';
import { query } from './db.js';

const transports = new Map();

function buildTransport(cfg) {
  const key = `${cfg.host}:${cfg.port}:${cfg.secure ? 1 : 0}:${cfg.user}`;
  if (transports.has(key)) return transports.get(key);
  const t = nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: Boolean(cfg.secure),
    requireTLS: cfg.requireTls !== false,
    auth: { user: cfg.user, pass: cfg.pass },
    pool: true,
    maxConnections: 3,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 20_000,
  });
  transports.set(key, t);
  return t;
}

/** Installation transport (env SMTP) — used for authentication mail only. */
function getTransport() {
  if (!smtpConfigured) return null;
  return buildTransport({ ...config.smtp, requireTls: config.smtp.requireTls });
}

/**
 * Verify either the installation transport or a caller-supplied company
 * transport. Never logs or returns the password.
 */
export async function verifySmtp(override = null) {
  const t = override ? buildTransport({ ...override, requireTls: override.requireTls !== false }) : getTransport();
  if (!t) return { ok: false, reason: 'smtp_not_configured' };
  const target = override ? { host: override.host, port: override.port } : { host: config.smtp.host, port: config.smtp.port };
  try {
    await t.verify();
    return { ok: true, ...target };
  } catch (err) {
    return { ok: false, reason: err.message, ...target };
  }
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/**
 * Branded, bilingual (Arabic + English), table-based HTML email.
 * Kept dependency-free and inline-styled so it renders in Gmail, Outlook and Apple Mail.
 */
export function renderEmail({ locale = 'ar', heading, body, action, url, footnote, preheader }) {
  const C = config.brand;
  const dir = locale === 'en' ? 'ltr' : 'rtl';
  const align = locale === 'en' ? 'left' : 'right';
  return `<!doctype html>
<html lang="${locale}" dir="${dir}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(heading)}</title>
</head>
<body style="margin:0;padding:0;background:#f1f5f4;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${esc(preheader || '')}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f1f5f4;padding:28px 12px;">
  <tr><td align="center">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;background:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 8px 28px rgba(15,59,54,.10);font-family:'Segoe UI',Tahoma,'Helvetica Neue',Arial,sans-serif;">
      <tr>
        <td style="background:${C.color};padding:26px 32px;" align="${align}">
          <div style="font-size:24px;font-weight:700;color:#ffffff;letter-spacing:.5px;">${esc(locale === 'en' ? C.name : C.nameAr)}</div>
          <div style="font-size:12px;color:#d1fae5;margin-top:4px;">${esc(locale === 'en' ? C.nameAr : C.name)} · ${esc(locale === 'en' ? 'Accounting, simply' : 'محاسبة ببساطة')}</div>
        </td>
      </tr>
      <tr>
        <td style="padding:32px;" align="${align}">
          <h1 style="margin:0 0 14px;font-size:21px;color:#0f3b36;font-weight:700;">${esc(heading)}</h1>
          <div style="font-size:15px;line-height:1.75;color:#3f4b49;">${body}</div>
          ${url ? `
          <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:26px 0 8px;">
            <tr>
              <td align="center" style="border-radius:10px;background:${C.color};">
                <a href="${esc(url)}" target="_blank" rel="noopener"
                   style="display:inline-block;padding:14px 30px;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:10px;">${esc(action || 'Continue')}</a>
              </td>
            </tr>
          </table>
          <p dir="ltr" style="margin:18px 0 0;font-size:12px;color:#6b7a78;line-height:1.7;word-break:break-all;">
            ${esc(url)}
          </p>` : ''}
          <div style="margin-top:26px;padding-top:18px;border-top:1px solid #e6ecea;font-size:12px;color:#6b7a78;line-height:1.8;">
            ${footnote || ''}
          </div>
        </td>
      </tr>
      <tr>
        <td style="background:#f7faf9;padding:18px 32px;font-size:11px;color:#849492;line-height:1.8;" align="${align}">
          ${esc(C.nameAr)} · ${esc(C.name)} — ${esc(C.address)}<br>
          <a href="mailto:${esc(C.supportEmail)}" style="color:${C.color};text-decoration:none;">${esc(C.supportEmail)}</a>
        </td>
      </tr>
    </table>
  </td></tr>
</table>
</body>
</html>`;
}

const T = {
  verify: (locale, { name, url, hours }) => ({
    subject: locale === 'en'
      ? `Confirm your email – ${config.brand.name}`
      : `تأكيد بريدك الإلكتروني – ${config.brand.nameAr}`,
    html: renderEmail({
      locale,
      preheader: locale === 'en' ? 'One click to activate your account.' : 'خطوة واحدة لتفعيل حسابك.',
      heading: locale === 'en' ? 'Confirm your email' : 'تأكيد البريد الإلكتروني',
      body: locale === 'en'
        ? `<p>Hello ${esc(name)},</p><p>Welcome to ${esc(config.brand.name)}. Tap the button below to activate your account and start working.</p><p>This link expires in ${hours} hours and can be used once.</p>`
        : `<p>مرحباً ${esc(name)}،</p><p>أهلاً بك في ${esc(config.brand.nameAr)}. اضغط الزر أدناه لتفعيل حسابك والبدء بالعمل.</p><p>تنتهي صلاحية الرابط بعد ${hours} ساعة، ويُستخدم مرة واحدة.</p>`,
      action: locale === 'en' ? 'Activate my account' : 'تفعيل حسابي',
      url,
      footnote: locale === 'en'
        ? 'If you did not create this account, you can ignore this email — nothing will be activated.'
        : 'إذا لم تُنشئ هذا الحساب، تجاهل هذه الرسالة — لن يتم تفعيل أي شيء.',
    }),
    text: locale === 'en'
      ? `Confirm your ${config.brand.name} email: ${url}`
      : `تأكيد بريد ${config.brand.nameAr}: ${url}`,
  }),

  reset: (locale, { name, url, minutes }) => ({
    subject: locale === 'en'
      ? `Reset your password – ${config.brand.name}`
      : `إعادة تعيين كلمة المرور – ${config.brand.nameAr}`,
    html: renderEmail({
      locale,
      preheader: locale === 'en' ? 'Choose a new password.' : 'اختر كلمة مرور جديدة.',
      heading: locale === 'en' ? 'Reset your password' : 'إعادة تعيين كلمة المرور',
      body: locale === 'en'
        ? `<p>Hello ${esc(name)},</p><p>We received a request to reset the password for your ${esc(config.brand.name)} account.</p><p>Choose a new password using the button below. The link expires in ${minutes} minutes.</p><p>If this wasn't you, no action is needed — your current password still works.</p>`
        : `<p>مرحباً ${esc(name)}،</p><p>وصلنا طلب لإعادة تعيين كلمة المرور لحسابك في ${esc(config.brand.nameAr)}.</p><p>اختر كلمة مرور جديدة من خلال الزر أدناه. تنتهي صلاحية الرابط بعد ${minutes} دقيقة.</p><p>إذا لم تكن أنت، لا حاجة لأي إجراء — كلمة مرورك الحالية تعمل كما هي.</p>`,
      action: locale === 'en' ? 'Choose a new password' : 'اختيار كلمة مرور جديدة',
      url,
      footnote: locale === 'en'
        ? 'All other sessions stay signed in. You can sign them out from your account settings.'
        : 'تبقى الجلسات الأخرى مفتوحة. يمكنك إنهاؤها من إعدادات حسابك.',
    }),
    text: locale === 'en' ? `Reset your ${config.brand.name} password: ${url}` : `إعادة تعيين كلمة مرور ${config.brand.nameAr}: ${url}`,
  }),

  welcome: (locale, { name, company, url }) => ({
    subject: locale === 'en' ? `Your account is active – ${config.brand.name}` : `حسابك جاهز – ${config.brand.nameAr}`,
    html: renderEmail({
      locale,
      preheader: locale === 'en' ? 'You are all set.' : 'كل شيء جاهز.',
      heading: locale === 'en' ? 'Your account is active' : 'تم تفعيل حسابك',
      body: locale === 'en'
        ? `<p>Hello ${esc(name)},</p><p>Your email is confirmed and your workspace <strong>${esc(company)}</strong> is ready.</p><p>You can add teammates, switch companies and manage permissions any time.</p>`
        : `<p>مرحباً ${esc(name)}،</p><p>تم تأكيد بريدك الإلكتروني، ومساحة العمل <strong>${esc(company)}</strong> جاهزة.</p><p>يمكنك إضافة فريقك، والتنقل بين الشركات، وإدارة الصلاحيات في أي وقت.</p>`,
      action: locale === 'en' ? 'Open Daftar' : 'فتح دفتر',
      url,
      footnote: locale === 'en' ? 'This is a security notice about your account.' : 'هذا إشعار أمني يخص حسابك.',
    }),
    text: locale === 'en' ? `Your ${config.brand.name} account is active.` : `تم تفعيل حسابك في ${config.brand.nameAr}.`,
  }),

  invite: (locale, { name, company, inviter, url, role }) => ({
    subject: locale === 'en'
      ? `${inviter} invited you to ${company} – ${config.brand.name}`
      : `${inviter} دعاك للانضمام إلى ${company} – ${config.brand.nameAr}`,
    html: renderEmail({
      locale,
      preheader: locale === 'en' ? `You have access to ${company}.` : `لديك وصول إلى ${company}.`,
      heading: locale === 'en' ? 'You have been invited' : 'تمت دعوتك',
      body: locale === 'en'
        ? `<p>Hello ${esc(name)},</p><p><strong>${esc(inviter)}</strong> added you to <strong>${esc(company)}</strong> as <strong>${esc(role)}</strong>.</p><p>Sign in to see the workspace.</p>`
        : `<p>مرحباً ${esc(name)}،</p><p>أضافك <strong>${esc(inviter)}</strong> إلى <strong>${esc(company)}</strong> بصلاحية <strong>${esc(role)}</strong>.</p><p>سجّل الدخول للاطلاع على مساحة العمل.</p>`,
      action: locale === 'en' ? 'Open workspace' : 'فتح مساحة العمل',
      url,
      footnote: locale === 'en' ? 'You received this because an account already exists for this email.' : 'وصلتك هذه الرسالة لأن حساباً بهذا البريد موجود بالفعل.',
    }),
    text: `${inviter} → ${company}: ${url}`,
  }),
};

export function buildEmail(template, locale, vars) {
  const fn = T[template];
  if (!fn) throw new Error(`unknown email template: ${template}`);
  return fn(locale === 'en' ? 'en' : 'ar', vars);
}

/**
 * Send one email and always record the outcome in email_log so the delivery
 * status reported to the owner is evidence, not a guess.
 */
export async function sendEmail({ to, template, locale = 'ar', vars = {}, userId = null, meta = {}, transport = null, companyId = null }) {
  const msg = buildEmail(template, locale, vars);
  const active = transport || getTransport();
  const from = transport
    ? `"${transport.fromName || transport.fromEmail}" <${transport.fromEmail}>`
    : `"${config.smtp.fromName}" <${config.smtp.fromEmail}>`;
  const record = { status: 'failed', provider: active ? 'smtp' : 'outbox', messageId: null, error: null };

  if (active) {
    try {
      const info = await buildTransport({ ...(transport || config.smtp), requireTls: (transport || config.smtp).requireTls !== false }).sendMail({
        from,
        to,
        subject: msg.subject,
        text: msg.text,
        html: msg.html,
        headers: { 'X-Daftar-Template': template, 'X-Daftar-App': 'daftar2' },
      });
      record.status = info.accepted?.length ? 'sent' : 'failed';
      record.messageId = info.messageId || null;
      record.response = info.response || null;
      if (!info.accepted?.length) record.error = `rejected: ${JSON.stringify(info.rejected || [])}`;
    } catch (err) {
      record.status = 'failed';
      record.error = err.message;
      console.error(`[mail] ${template} → ${to} failed: ${err.message}`);
    }
  } else if (config.production) {
    // Never silently fall back to the development outbox in production.
    record.provider = 'none';
    record.error = 'email_not_configured: no SMTP credentials for this company; the development outbox is disabled in production';
    console.error(`[mail] ${template} → ${to} not sent: ${record.error}`);
  } else {
    // No credentials in this environment: persist the exact message so the flow
    // is inspectable and the owner can hand over SMTP credentials to go live.
    try {
      fs.mkdirSync(config.outboxDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const base = path.join(config.outboxDir, `${stamp}-${template}-${to.replace(/[^a-z0-9]/gi, '_')}`);
      fs.writeFileSync(`${base}.html`, msg.html);
      fs.writeFileSync(`${base}.json`, JSON.stringify({ to, template, locale, subject: msg.subject, vars, meta, at: new Date().toISOString() }, null, 2));
      record.status = 'queued_local';
      record.messageId = `${base}.html`;
    } catch (err) {
      record.error = `outbox write failed: ${err.message}`;
    }
  }

  try {
    await query(
      `INSERT INTO email_log (user_id, to_email, template, subject, status, provider, message_id, error, meta)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [userId, to, template, msg.subject, record.status, record.provider, record.messageId, record.error, meta],
    );
  } catch (err) {
    console.error('[mail] log failed:', err.message);
  }

  return { ...record, subject: msg.subject };
}
