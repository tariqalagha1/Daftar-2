/**
 * Company settings, per-user preferences and company-scoped mail configuration.
 *
 * Isolation rule: there is no installation-wide SMTP credential reachable from
 * the API. Mail configuration is stored per company (app_setting scope='mail',
 * company_id=<id>) and the password lives in OS-protected storage under
 * `smtp.password.<companyId>`. A company administrator can therefore only ever
 * read or write their own company's provider, satisfying the M01-02 correction
 * that company admins must not reach global email credentials. The installer's
 * env SMTP is used only for authentication mail and is reported as a boolean,
 * never as host/user/password.
 *
 * Historical integrity: no function here writes to c_invoice, c_invoice_line,
 * c_payment or c_journal_*. Company defaults apply to documents created later;
 * posted documents keep their own vat_rate_ppm/total_cents columns.
 */
import { query } from './db.js';
import { ApiError } from './util.js';
import { getSecret, putSecret, deleteSecret, hasSecret } from './secrets.js';

const bad = (en, ar) => { throw new ApiError(400, 'invalid_settings', en, ar); };

export const COMPANY_DEFAULTS = {
  locale: 'ar',
  currency: 'SAR',
  vat_rate_ppm: 150000,
  tax_inclusive: 0,
  fiscal_year_start: '01-01',
  date_format: 'dd/MM/yyyy',
  number_format: '1,234.56',
  low_stock_threshold_milli: 5000,
  invoice_due_days: 30,
  email_notifications: 1,
};

const TEXT_LIMITS = {
  name: 120, legal_name: 160, tax_number: 40, cr_number: 40, phone: 40,
  email: 160, website: 200, address: 400, locale: 5, currency: 3,
  fiscal_year_start: 5, date_format: 20, number_format: 20,
};
const ALLOWED_LOCALES = ['ar', 'en'];
const ALLOWED_DATE_FORMATS = ['dd/MM/yyyy', 'MM/dd/yyyy', 'yyyy-MM-dd', 'dd MMM yyyy'];
const MAX_LOGO_BYTES = 512 * 1024;

function normalise(patch) {
  const out = {};
  for (const [key, raw] of Object.entries(patch || {})) {
    if (raw === undefined) continue;
    if (key === 'logo') {
      // { mime, data } base64 — validated below.
      const mime = String(raw?.mime || '');
      const data = String(raw?.data || '');
      if (!mime || !data) { out.logo_mime = null; out.logo_data = null; continue; }
      if (!/^image\/(png|jpeg|jpg|webp|svg\+xml)$/i.test(mime)) bad('Unsupported logo type', 'صيغة الشعار غير مدعومة');
      const bytes = Buffer.from(data, 'base64');
      if (!bytes.length || bytes.length > MAX_LOGO_BYTES) bad('Logo must be between 1 byte and 512 KB', 'يجب أن يكون حجم الشعار بين ١ بايت و٥١٢ كيلوبايت');
      out.logo_mime = mime;
      out.logo_data = bytes.toString('base64');
      continue;
    }
    if (key in TEXT_LIMITS) {
      const v = raw === null ? null : String(raw).trim();
      if (v && v.length > TEXT_LIMITS[key]) bad(`${key} is too long`, `${key} طويل جدًا`);
      if ((key === 'name' || key === 'legal_name') && !v) bad('Company name is required', 'اسم الشركة مطلوب');
      if (key === 'locale' && !ALLOWED_LOCALES.includes(v)) bad('Unsupported language', 'اللغة غير مدعومة');
      if (key === 'currency' && !/^[A-Z]{3}$/.test(v || '')) bad('Currency must be a 3-letter code', 'العملة يجب أن تكون ثلاثة أحرف');
      if (key === 'date_format' && !ALLOWED_DATE_FORMATS.includes(v)) bad('Unsupported date format', 'صيغة التاريخ غير مدعومة');
      if (key === 'email' && v && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)) bad('Invalid email', 'بريد إلكتروني غير صالح');
      out[key] = v;
      continue;
    }
    if (key === 'vat_rate_ppm') {
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 0 || n > 1_000_000) bad('VAT rate out of range', 'نسبة الضريبة خارج النطاق');
      out.vat_rate_ppm = n;
      continue;
    }
    if (key === 'low_stock_threshold_milli') {
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 0 || n > 1_000_000_000) bad('Threshold out of range', 'الحد خارج النطاق');
      out.low_stock_threshold_milli = n;
      continue;
    }
    if (key === 'invoice_due_days') {
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 0 || n > 365) bad('Due days out of range', 'أيام الاستحقاق خارج النطاق');
      out.invoice_due_days = n;
      continue;
    }
    if (key === 'tax_inclusive' || key === 'email_notifications') {
      out[key] = raw ? 1 : 0;
      continue;
    }
    // Unknown keys are ignored rather than trusted into the UPDATE statement.
  }
  return out;
}

export async function getCompanySettings(companyId) {
  const { rows } = await query(
    `SELECT id, name, legal_name, tax_number, cr_number, phone, email, website, address,
            locale, currency, vat_rate_ppm, tax_inclusive, fiscal_year_start, date_format,
            number_format, low_stock_threshold_milli, invoice_due_days, email_notifications,
            logo_mime, logo_data, created_at, updated_at, updated_by
       FROM company WHERE id = $1`,
    [companyId],
  );
  const c = rows[0];
  if (!c) throw new ApiError(404, 'company_not_found', 'Company not found', 'الشركة غير موجودة');
  const { logo_data, logo_mime, ...rest } = c;
  return { ...rest, logo_mime: logo_mime || null, has_logo: Boolean(logo_data), logo_data };
}

export async function updateCompanySettings(companyId, patch, actorId) {
  const fields = normalise(patch);
  const keys = Object.keys(fields);
  if (!keys.length) return getCompanySettings(companyId);
  const sets = keys.map((k, i) => `${k} = $${i + 1}`).join(', ');
  const params = keys.map((k) => fields[k]);
  params.push(new Date().toISOString(), actorId || null, companyId);
  await query(
    `UPDATE company SET ${sets}, updated_at = $${keys.length + 1}, updated_by = $${keys.length + 2} WHERE id = $${keys.length + 3}`,
    params,
  );
  return getCompanySettings(companyId);
}

export async function getCompanyLogo(companyId) {
  const { rows } = await query('SELECT logo_mime, logo_data FROM company WHERE id = $1', [companyId]);
  const r = rows[0];
  if (!r || !r.logo_data) return null;
  return { mime: r.logo_mime, buffer: Buffer.from(r.logo_data, 'base64') };
}

// --- per-user preferences ---------------------------------------------------
export async function getUserPreferences(userId) {
  const { rows } = await query('SELECT preferences FROM app_user WHERE id = $1', [userId]);
  try {
    return JSON.parse(rows[0]?.preferences || '{}');
  } catch {
    return {};
  }
}

const PREF_KEYS = ['locale', 'theme', 'density', 'notification_email', 'notification_bell', 'default_company_id'];

export async function saveUserPreferences(userId, patch) {
  const current = await getUserPreferences(userId);
  const next = { ...current };
  for (const key of PREF_KEYS) {
    if (patch && Object.prototype.hasOwnProperty.call(patch, key)) {
      if (key === 'locale' && !ALLOWED_LOCALES.includes(String(patch.locale))) bad('Unsupported language', 'اللغة غير مدعومة');
      next[key] = patch[key];
    }
  }
  await query('UPDATE app_user SET preferences = $1 WHERE id = $2', [JSON.stringify(next), userId]);
  return next;
}

// --- company-scoped mail configuration --------------------------------------
const MAIL_TEXT = { host: 255, user: 255, from_email: 160, from_name: 120, reply_to: 160, provider: 40 };

export const MAIL_DEFAULTS = {
  host: '', port: 587, secure: 0, require_tls: 1, user: '', from_email: '', from_name: '',
  reply_to: '', provider: 'smtp',
};

export async function getMailConfig(companyId, { reveal = false } = {}) {
  const { rows } = await query("SELECT key, value FROM app_setting WHERE scope = 'mail' AND company_id = $1", [companyId]);
  const stored = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  const cfg = { ...MAIL_DEFAULTS };
  for (const [k, v] of Object.entries(stored)) {
    if (k in cfg) {
      cfg[k] = ['port', 'secure', 'require_tls'].includes(k) ? Number(v) : v;
    }
  }
  cfg.password_set = hasSecret(secretName(companyId));
  if (reveal) cfg.password = getSecret(secretName(companyId)) || '';
  return cfg;
}

export async function saveMailConfig(companyId, patch, actorId) {
  const allowed = Object.keys(MAIL_DEFAULTS);
  const updates = [];
  for (const key of allowed) {
    if (!patch || !Object.prototype.hasOwnProperty.call(patch, key)) continue;
    let v = patch[key];
    if (['port', 'secure', 'require_tls'].includes(key)) {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 0 || n > 65535) bad('Invalid port', 'منفذ غير صالح');
      v = String(n);
    } else {
      v = v === null ? '' : String(v).trim();
      if (v.length > (MAIL_TEXT[key] || 255)) bad(`${key} is too long`, `${key} طويل جدًا`);
      if (key === 'from_email' && v && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)) bad('Invalid from address', 'عنوان المرسل غير صالح');
    }
    updates.push([key, v]);
  }
  for (const [key, v] of updates) {
    await query(
      `INSERT INTO app_setting (scope, company_id, key, value, is_secret, updated_by)
       VALUES ('mail', $1, $2, $3, 0, $4)
       ON CONFLICT (scope, company_id, key) DO UPDATE SET value = excluded.value, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), updated_by = excluded.updated_by`,
      [companyId, key, v, actorId || null],
    );
  }
  // Password never enters app_setting: it goes to OS-protected storage only.
  if (patch && Object.prototype.hasOwnProperty.call(patch, 'password')) {
    if (patch.password === null || patch.password === '') deleteSecret(secretName(companyId));
    else putSecret(secretName(companyId), String(patch.password));
  }
  return getMailConfig(companyId);
}

export const secretName = (companyId) => `smtp.password.${companyId}`;

/** Transport shape consumed by src/mail.js. Null when nothing is configured. */
export async function resolveTransport(companyId) {
  if (!companyId) return null;
  const cfg = await getMailConfig(companyId, { reveal: true });
  if (!cfg.host || !cfg.from_email) return null;
  return {
    host: cfg.host,
    port: cfg.port || 587,
    secure: Boolean(cfg.secure),
    requireTls: Boolean(cfg.require_tls),
    user: cfg.user || cfg.from_email,
    pass: cfg.password || '',
    fromEmail: cfg.from_email,
    fromName: cfg.from_name || '',
    companyId,
  };
}
