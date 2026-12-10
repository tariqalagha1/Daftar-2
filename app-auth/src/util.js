import crypto from 'node:crypto';
import { query } from './db.js';
import { config } from './config.js';

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------
export class ApiError extends Error {
  constructor(status, code, message, messageAr, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.messageAr = messageAr;
    this.extra = extra;
  }
}

export const bad = (code, message, messageAr, extra) => new ApiError(400, code, message, messageAr, extra);
export const unauthorized = (code = 'unauthorized', m = 'Please sign in again.', ma = 'يرجى تسجيل الدخول مرة أخرى.') =>
  new ApiError(401, code, m, ma);
export const forbidden = (code = 'forbidden', m = 'You do not have permission for this action.', ma = 'لا تملك صلاحية لهذا الإجراء.') =>
  new ApiError(403, code, m, ma);
export const notFound = (m = 'Not found.', ma = 'غير موجود.') => new ApiError(404, 'not_found', m, ma);
export const conflict = (code, m, ma) => new ApiError(409, code, m, ma);

// ---------------------------------------------------------------------------
// Passwords — scrypt with per-password salt, constant-time verification.
// ---------------------------------------------------------------------------
const SCRYPT = { N: 1 << 15, r: 8, p: 1, keylen: 32 };
// OpenSSL refuses scrypt calls whose working set exceeds maxmem, and its
// default cap (32 MiB) sits just under N=2^15/r=8 (32 MiB + key). State the
// budget explicitly so registration works on a stock Node build.
const SCRYPT_MAXMEM = 192 * 1024 * 1024;

const COMMON_PASSWORDS = new Set([
  'password', 'password1', 'password123', '12345678', '123456789', '1234567890',
  'qwerty123', 'iloveyou', 'admin123', 'welcome1', 'letmein1', 'daftar123',
  'arabic12', 'football', 'abcd1234', 'a1234567', 'passw0rd', 'p@ssw0rd',
]);

export function validatePassword(pw) {
  if (typeof pw !== 'string') return { ok: false, code: 'password_required', en: 'Password is required.', ar: 'كلمة المرور مطلوبة.' };
  if (pw.length < 8) return { ok: false, code: 'password_too_short', en: 'Password must be at least 8 characters.', ar: 'كلمة المرور يجب أن تكون 8 أحرف على الأقل.' };
  if (pw.length > 128) return { ok: false, code: 'password_too_long', en: 'Password is too long (128 characters max).', ar: 'كلمة المرور طويلة جداً (128 حرفاً كحد أقصى).' };
  if (!/[A-Za-z\u0600-\u06FF]/.test(pw)) return { ok: false, code: 'password_needs_letter', en: 'Password must contain a letter.', ar: 'كلمة المرور يجب أن تحتوي على حرف.' };
  if (!/[0-9]/.test(pw)) return { ok: false, code: 'password_needs_digit', en: 'Password must contain a number.', ar: 'كلمة المرور يجب أن تحتوي على رقم.' };
  if (COMMON_PASSWORDS.has(pw.toLowerCase())) return { ok: false, code: 'password_too_common', en: 'That password is too common. Choose another.', ar: 'كلمة المرور شائعة جداً، اختر غيرها.' };
  return { ok: true };
}

export function hashPassword(pw) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16);
    crypto.scrypt(pw.normalize('NFKC'), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: SCRYPT_MAXMEM }, (err, key) => {
      if (err) return reject(err);
      resolve(`scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('hex')}$${key.toString('hex')}`);
    });
  });
}

export function verifyPassword(pw, stored) {
  return new Promise((resolve) => {
    try {
      const [algo, N, r, p, saltHex, hashHex] = String(stored).split('$');
      if (algo !== 'scrypt') return resolve(false);
      const salt = Buffer.from(saltHex, 'hex');
      const expected = Buffer.from(hashHex, 'hex');
      crypto.scrypt(String(pw).normalize('NFKC'), salt, expected.length, { N: Number(N), r: Number(r), p: Number(p), maxmem: SCRYPT_MAXMEM }, (err, key) => {
        if (err) return resolve(false);
        resolve(key.length === expected.length && crypto.timingSafeEqual(key, expected));
      });
    } catch {
      resolve(false);
    }
  });
}

// Burn comparable CPU for unknown accounts so login timing does not disclose
// whether an email is registered.
let DUMMY_HASH = null;
export async function dummyVerify() {
  if (!DUMMY_HASH) DUMMY_HASH = await hashPassword('not-a-real-password-1');
  await verifyPassword('wrong-password-1', DUMMY_HASH);
  return false;
}

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------
export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
export const sha256 = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
export const timingSafeEqualStr = (a, b) => {
  const A = Buffer.from(String(a));
  const B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
};

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------
const EMAIL_RE = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;

export function normalizeEmail(email) {
  if (typeof email !== 'string') return '';
  return email.trim().toLowerCase();
}

export function validateEmail(email) {
  const e = normalizeEmail(email);
  if (!e) return { ok: false, code: 'email_required', en: 'Email is required.', ar: 'البريد الإلكتروني مطلوب.' };
  if (e.length > 254) return { ok: false, code: 'email_too_long', en: 'Email is too long.', ar: 'البريد الإلكتروني طويل جداً.' };
  if (!EMAIL_RE.test(e)) return { ok: false, code: 'email_invalid', en: 'Enter a valid email address.', ar: 'أدخل بريداً إلكترونياً صحيحاً.' };
  return { ok: true, email: e };
}

// NOTE: plus-addressing is intentionally preserved (not stripped) — stripping it
// would merge accounts that users consider distinct.
export function displayEmail(email) {
  return String(email || '').trim();
}

export function validateName(name) {
  const n = String(name || '').replace(/\s+/g, ' ').trim();
  if (n.length < 2) return { ok: false, code: 'name_required', en: 'Enter your full name.', ar: 'أدخل اسمك الكامل.' };
  if (n.length > 120) return { ok: false, code: 'name_too_long', en: 'Name is too long.', ar: 'الاسم طويل جداً.' };
  return { ok: true, name: n };
}

/** Mobile is optional profile data. Accepts digits, spaces, +, -, parentheses. */
export function validateMobile(mobile) {
  if (mobile === undefined || mobile === null || String(mobile).trim() === '') return { ok: true, mobile: null };
  const raw = String(mobile).trim();
  if (!/^[+()\-\s\d]{6,24}$/.test(raw)) {
    return { ok: false, code: 'mobile_invalid', en: 'Enter a valid mobile number.', ar: 'أدخل رقم جوال صحيحاً.' };
  }
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) {
    return { ok: false, code: 'mobile_invalid', en: 'Enter a valid mobile number.', ar: 'أدخل رقم جوال صحيحاً.' };
  }
  return { ok: true, mobile: raw };
}

/**
 * Build a Content-Disposition header that survives non-Latin-1 names.
 *
 * Node rejects any character above 0xFF in a header value, so an Arabic company
 * name in `filename="..."` throws ERR_INVALID_CHAR and the download 500s. RFC 6266/
 * 5987 lets us keep a plain ASCII fallback for old clients and carry the real name
 * percent-encoded in `filename*`, which every current browser honours.
 */
export function attachmentHeader(filename, fallback = 'download') {
  const raw = String(filename || fallback);
  const ascii = raw.replace(/[^\w.-]+/g, '_').replace(/_{2,}/g, '_').slice(0, 120) || fallback;
  const encoded = encodeURIComponent(raw).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export const normalizeLocale = (l) => (String(l || '').toLowerCase().startsWith('en') ? 'en' : 'ar');

// ---------------------------------------------------------------------------
// Fixed-window rate limiting backed by PostgreSQL (survives restarts and works
// across multiple API processes).
// ---------------------------------------------------------------------------
export async function rateLimit(bucket, limit, windowSeconds) {
  const { rows } = await query(
    `INSERT INTO rate_limit (bucket, count, window_start)
     VALUES ($1, 1, now())
     ON CONFLICT (bucket) DO UPDATE
       SET count = CASE
             WHEN rate_limit.window_start < now() - ($2 || ' seconds')::interval THEN 1
             ELSE rate_limit.count + 1 END,
           window_start = CASE
             WHEN rate_limit.window_start < now() - ($2 || ' seconds')::interval THEN now()
             ELSE rate_limit.window_start END
     RETURNING count, window_start`,
    [bucket, String(windowSeconds)],
  );
  const count = rows[0].count;
  const resetAt = new Date(new Date(rows[0].window_start).getTime() + windowSeconds * 1000);
  return { allowed: count <= limit, count, remaining: Math.max(0, limit - count), resetAt };
}

export async function enforceRateLimit(bucket, limit, windowSeconds, messageEn, messageAr) {
  // RATE_LIMIT_SCALE lets an automated suite (or a load test) raise the ceiling
  // without weakening the shipped defaults; production runs at scale 1.
  const effective = Math.max(1, Math.round(limit * (config.rateLimitScale || 1)));
  const r = await rateLimit(bucket, effective, windowSeconds);
  if (!r.allowed) {
    const secs = Math.max(1, Math.ceil((r.resetAt.getTime() - Date.now()) / 1000));
    throw new ApiError(429, 'rate_limited',
      messageEn || `Too many attempts. Try again in ${secs} seconds.`,
      messageAr || `محاولات كثيرة. حاول بعد ${secs} ثانية.`,
      { retryAfter: secs });
  }
  return r;
}

export async function audit(action, { userId = null, companyId = null, meta = {}, ip = null } = {}) {
  try {
    await query('INSERT INTO audit_log (user_id, company_id, action, meta, ip) VALUES ($1,$2,$3,$4,$5)',
      [userId, companyId, action, meta, ip]);
  } catch (err) {
    console.error('[audit] failed:', err.message);
  }
}

export const clientIp = (req) => {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) return String(fwd).split(',')[0].trim();
  return req.socket?.remoteAddress || null;
};
