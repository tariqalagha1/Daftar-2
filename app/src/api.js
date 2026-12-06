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

export function saveSession(token, me) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    if (me) localStorage.setItem(ME_KEY, JSON.stringify(me));
  } catch (e) { /* storage may be full or blocked */ }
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

  login: ({ email, password, remember }) =>
    request('POST', '/api/auth/login', { body: { email, password, remember: remember !== false, device: 'Electron' } }),
  me: () => request('GET', '/api/auth/me'),
  logout: () => request('POST', '/api/auth/logout', { body: {} }),
  logoutAll: () => request('POST', '/api/auth/logout-all', { body: {} }),
  sessions: () => request('GET', '/api/auth/sessions'),
  revokeSession: (id) => request('DELETE', `/api/auth/sessions/${encodeURIComponent(id)}`),

  forgot: (email, locale) => request('POST', '/api/auth/forgot-password', { body: { email, locale } }),
  reset: ({ token, password }) => request('POST', '/api/auth/reset-password', { body: { token, password } }),
  changePassword: ({ currentPassword, newPassword }) =>
    request('POST', '/api/auth/change-password', { body: { currentPassword, newPassword } }),

  updateProfile: (patch) => request('PATCH', '/api/auth/profile', { body: patch }),
  switchCompany: (companyId) => request('POST', '/api/auth/switch-company', { body: { companyId } }),

  /* ---- companies & business data ---- */
  companies: () => request('GET', '/api/companies'),
  createCompany: (body) => request('POST', '/api/companies', { body }),
  updateCompany: (id, patch) => request('PATCH', `/api/companies/${encodeURIComponent(id)}`, { body: patch }),
  companyMembers: (id) => request('GET', `/api/companies/${encodeURIComponent(id)}/members`),
  inviteMember: (id, body) => request('POST', `/api/companies/${encodeURIComponent(id)}/members`, { body }),

  state: () => request('GET', '/api/state'),
  saveRecords: (entity, records) => request('POST', '/api/state/records', { body: { entity, records } }),
  deleteRecord: (entity, id) => request('DELETE', `/api/state/records/${encodeURIComponent(entity)}/${encodeURIComponent(id)}`),
};

export default api;
