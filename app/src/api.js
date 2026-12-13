// The one place the interface talks to the Daftar server.
// Nothing in the UI invents an account: every sign-in, sign-up, confirmation
// and password reset below is a real request to the API in app-auth/.

const TOKEN_KEY = 'daftar2:auth:token';
const ME_KEY = 'daftar2:auth:me';
const API_KEY = 'daftar2:auth:api';

function pickBase() {
  // 1. the desktop shell can inject the address (desktop/preload.cjs)
  const injected = typeof window !== 'undefined' && window.daftar2Auth && window.daftar2Auth.apiBase;
  if (injected) return String(injected).replace(/\/+$/, '');
  // 2. a saved override (useful when testing against a staging server)
  try {
    const saved = localStorage.getItem(API_KEY);
    if (saved) return saved.replace(/\/+$/, '');
  } catch (e) { /* storage may be blocked */ }
  // 3. `?api=http://host:port` for quick tests without rebuilding
  try {
    const q = new URLSearchParams(window.location.search).get('api');
    if (q) {
      localStorage.setItem(API_KEY, q.replace(/\/+$/, ''));
      return q.replace(/\/+$/, '');
    }
  } catch (e) { /* ignore */ }
  // 4. same origin when the app is served by a web server, else local API
  if (typeof window !== 'undefined' && /^https?:/.test(window.location.protocol)) {
    return window.location.origin.replace(/\/+$/, '');
  }
  return 'http://127.0.0.1:8788';
}

export const API_BASE = pickBase();

export class ApiError extends Error {
  constructor(status, code, message, messageAr, extra) {
    super(message || 'Request failed');
    this.status = status;
    this.code = code || 'error';
    this.messageAr = messageAr || '';
    this.extra = extra || {};
  }
  // Pick the message in the reader's language, falling back to the other one.
  text(lang) {
    return lang === 'ar' ? this.messageAr || this.message : this.message || this.messageAr;
  }
}

export function readToken() {
  try { return localStorage.getItem(TOKEN_KEY) || null; } catch (e) { return null; }
}

// Signing in or out has to be visible to the running app, not just to storage,
// otherwise the shell only notices on the next launch.
function announceSession() {
  try { window.dispatchEvent(new Event('daftar:session')); } catch (e) { /* no window (tests) */ }
}

export function saveSession(token, me) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    if (me) localStorage.setItem(ME_KEY, JSON.stringify(me));
  } catch (e) { /* storage may be full or blocked */ }
  if (token) announceSession();
}

export function cachedMe() {
  try {
    const raw = localStorage.getItem(ME_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (e) { return null; }
}

export function clearSession() {
  try {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(ME_KEY);
  } catch (e) { /* ignore */ }
  announceSession();
}

export async function request(method, path, { body, headers, timeout = 20000 } = {}) {
  const token = readToken();
  const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), timeout) : null;
  let res;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method,
      headers: {
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        'X-Daftar-Client': 'desktop',
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ctl ? ctl.signal : undefined,
      credentials: 'omit',
      cache: 'no-store',
    });
  } catch (err) {
    const offline = err && err.name === 'AbortError'
      ? { code: 'timeout', message: 'The server did not answer in time.', messageAr: 'لم يستجب الخادم في الوقت المحدد.' }
      : { code: 'offline', message: 'Cannot reach the Daftar server. Check your connection.', messageAr: 'تعذّر الوصول إلى خادم دفتر. تحقق من اتصالك.' };
    throw new ApiError(0, offline.code, offline.message, offline.messageAr);
  } finally {
    if (timer) clearTimeout(timer);
  }

  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (e) { json = null; }

  if (!res.ok) {
    if (res.status === 401 && json?.error?.code === 'session_expired') clearSession();
    const e = json?.error || {};
    throw new ApiError(res.status, e.code, e.message, e.messageAr, json || {});
  }
  return json;
}

/* ---- auth ---- */
export const api = {
  meta: () => request('GET', '/api/meta'),
  health: () => request('GET', '/api/health'),

  register: ({ fullName, email, password, mobile, locale, acceptedTerms }) =>
    request('POST', '/api/auth/register', {
      body: { fullName, email, password, mobile: mobile || null, locale, acceptedTerms },
    }),
  verify: (token) => request('POST', '/api/auth/verify', { body: { token } }),
  resendVerification: (email) => request('POST', '/api/auth/resend-verification', { body: { email } }),

  // Accepts a username or an email in the same field; the server decides which.
  login: ({ identifier, email, password, remember }) =>
    request('POST', '/api/auth/login', {
      body: { identifier: identifier || email, password, remember: remember !== false, device: 'Electron' },
    }),
  me: () => request('GET', '/api/auth/me'),
  logout: () => request('POST', '/api/auth/logout', { body: {} }),
  // Only restores an account its owner deactivated; admin suspensions refuse.
  restoreAccount: ({ email, password }) => request('POST', '/api/auth/restore', { body: { email, password } }),
  logoutAll: () => request('POST', '/api/auth/logout-all', { body: {} }),
  sessions: () => request('GET', '/api/auth/sessions'),
  revokeSession: (id) => request('DELETE', `/api/auth/sessions/${encodeURIComponent(id)}`),

  forgot: (email, locale) => request('POST', '/api/auth/forgot-password', { body: { email, locale } }),
  reset: ({ token, password }) => request('POST', '/api/auth/reset-password', { body: { token, password } }),

  /* ---- DAFTAR2-AUTH-002: offline local onboarding (no SMTP, no network) ---- */
  localOptions: (lang) => request('GET', `/api/local/options?lang=${encodeURIComponent(lang || 'ar')}`),
  localPlan: (body) => request('POST', '/api/local/plan', { body }),
  usernameAvailable: (username) =>
    request('GET', `/api/local/username-available?username=${encodeURIComponent(username || '')}`),
  localRegister: (body) => request('POST', '/api/local/register', { body }),
  // Redeems a single-use recovery code for a short-lived reset token.
  recover: ({ username, code }) => request('POST', '/api/local/recover', { body: { username, code } }),
  recoveryCodes: () => request('GET', '/api/local/recovery-codes'),
  rotateRecoveryCodes: (password) =>
    request('POST', '/api/local/recovery-codes/rotate', { body: { password } }),
  changePassword: ({ currentPassword, newPassword }) =>
    request('POST', '/api/auth/change-password', { body: { currentPassword, newPassword } }),

  updateProfile: (patch) => request('PATCH', '/api/auth/profile', { body: patch }),
  switchCompany: (companyId) => request('POST', '/api/auth/switch-company', { body: { companyId } }),

  /* ---- notification centre: every row is derived server-side from real
     invoices, payments and stock, never invented in the interface ---- */
  notifications: ({ companyId, unread = false, limit = 30, before = null } = {}) =>
    request('GET', `/api/notifications${qs({ companyId, unread: unread ? 1 : undefined, limit, before })}`),
  notificationCount: (companyId) =>
    request('GET', `/api/notifications/count${qs({ companyId })}`),
  refreshNotifications: (companyId) =>
    request('POST', '/api/notifications/refresh', { body: { companyId } }),
  markNotifications: ({ companyId, ids = null, all = false }) =>
    request('POST', '/api/notifications/read', { body: { companyId, ids, all } }),

  /* ---- companies & business data ---- */
  companies: () => request('GET', '/api/companies'),
  createCompany: (body) => request('POST', '/api/companies', { body }),
  updateCompany: (id, patch) => request('PATCH', `/api/companies/${encodeURIComponent(id)}`, { body: patch }),
  companyMembers: (id) => request('GET', `/api/companies/${encodeURIComponent(id)}/members`),
  inviteMember: (id, body) => request('POST', `/api/companies/${encodeURIComponent(id)}/members`, { body }),

  /* ---- company administration (M01-02) ---- */
  adminOverview: (cid) => request('GET', `/api/companies/${encodeURIComponent(cid)}/admin/overview`),
  adminMembers: (cid) => request('GET', `/api/companies/${encodeURIComponent(cid)}/admin/members`),
  adminSetRole: (cid, userId, role) => request('PATCH', `/api/companies/${encodeURIComponent(cid)}/admin/members/${encodeURIComponent(userId)}`, { body: { role } }),
  adminSuspend: (cid, userId) => request('POST', `/api/companies/${encodeURIComponent(cid)}/admin/members/${encodeURIComponent(userId)}/suspend`, { body: {} }),
  adminReactivate: (cid, userId) => request('POST', `/api/companies/${encodeURIComponent(cid)}/admin/members/${encodeURIComponent(userId)}/reactivate`, { body: {} }),
  adminInvitations: (cid) => request('GET', `/api/companies/${encodeURIComponent(cid)}/admin/invitations`),
  adminRevokeInvitation: (cid, id) => request('DELETE', `/api/companies/${encodeURIComponent(cid)}/admin/invitations/${encodeURIComponent(id)}`),
  adminResendInvitation: (cid, id) => request('POST', `/api/companies/${encodeURIComponent(cid)}/admin/invitations/${encodeURIComponent(id)}/resend`, { body: {} }),
  adminSessions: (cid) => request('GET', `/api/companies/${encodeURIComponent(cid)}/admin/sessions`),
  adminRevokeSession: (cid, sid) => request('DELETE', `/api/companies/${encodeURIComponent(cid)}/admin/sessions/${encodeURIComponent(sid)}`),
  adminAudit: (cid, params = {}) => request('GET', `/api/companies/${encodeURIComponent(cid)}/admin/audit${qs(params)}`),

  /* ---- company settings, mail, preferences, own sessions (M01-02) ---- */
  settings: (cid) => request('GET', `/api/companies/${encodeURIComponent(cid)}/settings`),
  saveSettings: (cid, patch) => request('PATCH', `/api/companies/${encodeURIComponent(cid)}/settings`, { body: patch }),
  uploadLogo: (cid, dataUrl) => request('PUT', `/api/companies/${encodeURIComponent(cid)}/settings/logo`, { body: { dataUrl } }),
  mail: (cid) => request('GET', `/api/companies/${encodeURIComponent(cid)}/mail`),
  saveMail: (cid, patch) => request('PUT', `/api/companies/${encodeURIComponent(cid)}/mail`, { body: patch }),
  testMail: (cid) => request('POST', `/api/companies/${encodeURIComponent(cid)}/mail/test`, { body: {} }),
  sendTestMail: (cid, to) => request('POST', `/api/companies/${encodeURIComponent(cid)}/mail/send-test`, { body: { to } }),
  mailQueue: (cid) => request('GET', `/api/companies/${encodeURIComponent(cid)}/mail/queue`),
  retryMailQueue: (cid) => request('POST', `/api/companies/${encodeURIComponent(cid)}/mail/queue/retry`, { body: {} }),
  preferences: () => request('GET', '/api/me/preferences'),
  savePreferences: (patch) => request('PATCH', '/api/me/preferences', { body: patch }),
  mySessions: () => request('GET', '/api/me/sessions'),
  revokeMySession: (sid) => request('DELETE', `/api/me/sessions/${encodeURIComponent(sid)}`),
  revokeOtherSessions: () => request('POST', '/api/me/sessions/revoke-others', { body: {} }),
  deactivateAccount: (password) => request('POST', '/api/me/deactivate', { body: { password } }),

  /* ---- data protection: snapshots, restore, schedule (M01-03) ---- */
  backups: (cid) => request('GET', `/api/companies/${encodeURIComponent(cid)}/backups`),
  createBackup: (cid) => request('POST', `/api/companies/${encodeURIComponent(cid)}/backups`, { body: {} }),
  verifyBackup: (cid, name) => request('POST', `/api/companies/${encodeURIComponent(cid)}/backups/verify`, { body: { name } }),
  deleteBackup: (cid, name) => request('DELETE', `/api/companies/${encodeURIComponent(cid)}/backups/${encodeURIComponent(name)}`),
  restoreBackup: (cid, { name, password }) =>
    request('POST', `/api/companies/${encodeURIComponent(cid)}/backups/restore`, { body: { name, password, confirm: 'RESTORE' }, timeout: 60000 }),
  backupSchedule: (cid) => request('GET', `/api/companies/${encodeURIComponent(cid)}/backups/schedule/state`),
  saveBackupSchedule: (cid, patch) => request('PUT', `/api/companies/${encodeURIComponent(cid)}/backups/schedule`, { body: patch }),
  runBackupSchedule: (cid) => request('POST', `/api/companies/${encodeURIComponent(cid)}/backups/schedule/run`, { body: {} }),
  // The download endpoint is authenticated by header, so a plain href cannot
  // reach it; fetch the bytes and hand the browser a local object URL.
  downloadBackup: async (cid, name) => {
    const token = readToken();
    const res = await fetch(`${API_BASE}/api/companies/${encodeURIComponent(cid)}/backups/${encodeURIComponent(name)}/download`, {
      headers: { 'X-Daftar-Client': 'desktop', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      credentials: 'omit',
      cache: 'no-store',
    });
    if (!res.ok) throw new ApiError(res.status, 'download_failed', 'The snapshot could not be downloaded.', 'تعذّر تنزيل النسخة.');
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    return true;
  },

  state: () => request('GET', '/api/state'),
  saveRecords: (entity, records) => request('POST', '/api/state/records', { body: { entity, records } }),
  deleteRecord: (entity, id) => request('DELETE', `/api/state/records/${encodeURIComponent(entity)}/${encodeURIComponent(id)}`),

  /* ---- financial reports (the certified engine, read-only) ---- */
  reports: () => request('GET', '/api/reports'),
  // `name` is one of: trial-balance, income-statement, balance-sheet, vat-return,
  // ar-aging, ap-aging, stock-on-hand, sales-summary, customer-statement, ledger.
  report: (name, params = {}) => request('GET', `/api/reports/${encodeURIComponent(name)}${qs(params)}`),
  ledgerStatus: () => request('GET', '/api/reports/ledger/status'),
  reportCsv: (name, params = {}) => requestText(`/api/reports/${encodeURIComponent(name)}.csv${qs(params)}`),
};

function qs(params) {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v !== null && v !== undefined && v !== '') sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
}

// The CSV download is the server's own text, not a second renderer: what the
// screen shows and what the file holds come from the same report function.
async function requestText(path, timeout = 30000) {
  const token = readToken();
  const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), timeout) : null;
  let res;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method: 'GET',
      headers: {
        Accept: 'text/csv, text/plain',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        'X-Daftar-Client': 'desktop',
      },
      signal: ctl ? ctl.signal : undefined,
      credentials: 'omit',
      cache: 'no-store',
    });
  } catch (err) {
    throw new ApiError(0, 'offline', 'Cannot reach the Daftar server. Check your connection.', 'تعذّر الوصول إلى خادم دفتر. تحقق من اتصالك.');
  } finally {
    if (timer) clearTimeout(timer);
  }
  const text = await res.text();
  if (!res.ok) {
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch (e) { json = null; }
    const e = json?.error || {};
    throw new ApiError(res.status, e.code, e.message || 'Export failed', e.messageAr, json || {});
  }
  return text;
}

export default api;
