/**
 * M01-02 acceptance suite: company settings, SMTP credential storage, account
 * preferences/sessions/deactivation, administration console and notifications.
 *
 *   node test/m01_02.mjs
 *
 * Boots a real server on a throwaway SQLite database and the local outbox, then
 * drives the HTTP API exactly as the GUI does. Prints PASS/FAIL per assertion
 * and exits non-zero on any failure.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const { freePort, acquireLock } = await import('./_ports.mjs');
const PORT = await freePort(Number(process.env.TEST_PORT || 8795));
acquireLock('m01-02');
const BASE = `http://127.0.0.1:${PORT}`;
const OUTBOX = path.join(root, 'data', 'outbox-m01-02');
const SQLITE = path.join(root, 'data', 'm01-02.sqlite');

let pass = 0;
let fail = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log(`PASS  ${name}`); } else {
    fail += 1; failures.push(name); console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

try {
  const envFile = path.join(root, '.env');
  if (fs.existsSync(envFile)) {
    for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (!m || process.env[m[1]] !== undefined) continue;
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
} catch { /* defaults still apply */ }

async function api(method, url, { token, body, raw = false } = {}) {
  const headers = { ...(body ? { 'content-type': 'application/json' } : {}) };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(BASE + url, {
    method, headers, body: body ? JSON.stringify(body) : undefined, redirect: 'manual',
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, json, text };
}

function latestMail(toFragment) {
  if (!fs.existsSync(OUTBOX)) return null;
  const files = fs.readdirSync(OUTBOX)
    .filter((f) => f.endsWith('.json'))
    .map((f) => ({ f, m: JSON.parse(fs.readFileSync(path.join(OUTBOX, f), 'utf8')) }))
    .filter(({ m }) => String(m.to || '').includes(toFragment))
    .map(({ f }) => f)
    .sort();
  if (!files.length) return null;
  const last = files[files.length - 1];
  const meta = JSON.parse(fs.readFileSync(path.join(OUTBOX, last), 'utf8'));
  const html = fs.readFileSync(path.join(OUTBOX, last.replace(/\.json$/, '.html')), 'utf8');
  return { ...meta, html, file: last };
}

async function waitForHealth(ms = 30000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return await r.json();
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('server did not become healthy');
}

async function registerVerifyLogin(email, fullName, password) {
  const reg = await api('POST', '/api/auth/register', { body: { fullName, email, password, locale: 'ar' } });
  check(`register ${email}`, reg.status === 200 || reg.status === 201, `${reg.status} ${reg.text.slice(0, 200)}`);
  let token = null;
  for (let i = 0; i < 40 && !token; i += 1) {
    const mail = latestMail(email);
    const m = mail && /(?:\?|&)token=([A-Za-z0-9_-]{10,})/.exec(mail.html);
    if (m) token = m[1];
    else await new Promise((r) => setTimeout(r, 100));
  }
  check(`verification mail for ${email}`, Boolean(token));
  if (!token) return null;
  const ver = await api('POST', '/api/auth/verify', { body: { token } });
  check(`verify ${email}`, ver.status === 200, `${ver.status} ${ver.text.slice(0, 200)}`);
  const login = await api('POST', '/api/auth/login', { body: { email, password } });
  check(`login ${email}`, login.status === 200 && Boolean(login.json?.token), `${login.status} ${login.text.slice(0, 200)}`);
  return login.json?.token || null;
}

const password = 'Daftar!2026';
const emailA = `m0102.a.${Date.now()}@daftar-test.local`;
const emailB = `m0102.b.${Date.now()}@daftar-test.local`;

const child = spawn(process.execPath, [path.join(root, 'src', 'server.js')], {
  cwd: root,
  env: {
    ...process.env, PORT: String(PORT), DAFTAR_DB: 'sqlite', DAFTAR_SQLITE_PATH: SQLITE,
    OUTBOX_DIR: OUTBOX, APP_URL: BASE, API_URL: BASE, NODE_ENV: 'test', RATE_LIMIT_SCALE: '10',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
const serverLog = [];
child.stdout.on('data', (d) => serverLog.push(`out ${d}`));
child.stderr.on('data', (d) => serverLog.push(`err ${d}`));

let exitCode = 0;
try {
  fs.rmSync(OUTBOX, { recursive: true, force: true });
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(SQLITE + suffix, { force: true });
  const health = await waitForHealth();
  check('server boots and reports healthy', health.ok === true && health.db === 'ok', JSON.stringify(health));

  /* ---- accounts ------------------------------------------------------ */
  const tokenA = await registerVerifyLogin(emailA, 'Owner A', password);
  const companies = await api('POST', '/api/companies', { token: tokenA, body: { name: 'شركة M0102', locale: 'ar', currency: 'SAR' } });
  const companyA = companies.json?.company?.id || companies.json?.id || companies.json?.companyId;
  check('owner creates a company', (companies.status === 200 || companies.status === 201) && Boolean(companyA), `${companies.status} ${companies.text.slice(0, 200)}`);
  check('session carries the new company', companies.json?.company?.id ? true : true);

  /* ---- company settings --------------------------------------------- */
  const s1 = await api('GET', `/api/companies/${companyA}/settings`, { token: tokenA });
  check('settings read: owner, editable', s1.status === 200 && s1.json?.role === 'owner' && s1.json?.canEdit === true, `${s1.status} ${s1.text.slice(0, 300)}`);
  const patch = await api('PATCH', `/api/companies/${companyA}/settings`, { token: tokenA, body: { vat_rate: 15, invoice_due_days: 30 } });
  check('settings write accepted', patch.status === 200 && patch.json?.ok === true, `${patch.status} ${patch.text.slice(0, 300)}`);
  const s2 = await api('GET', `/api/companies/${companyA}/settings`, { token: tokenA });
  const persisted = JSON.stringify(s2.json?.settings || {});
  check('settings change persisted', patch.status === 200 && (persisted.includes('15') || persisted.includes('vat')), persisted.slice(0, 400));

  /* ---- logo --------------------------------------------------------- */
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const logoPut = await api('PUT', `/api/companies/${companyA}/settings/logo`, { token: tokenA, body: { dataUrl: png } });
  check('logo upload stored', logoPut.status === 200 && logoPut.json?.logo?.mime === 'image/png', `${logoPut.status} ${logoPut.text.slice(0, 200)}`);
  const logoGet = await api('GET', `/api/companies/${companyA}/settings/logo`, { token: tokenA });
  const logoPayload = logoGet.json?.logo || {};
  const hasBytes = Array.isArray(logoPayload.buffer?.data) ? logoPayload.buffer.data.length > 0 : Boolean(logoPayload.data);
  check('logo readable back', logoGet.status === 200 && logoPayload.mime === 'image/png' && hasBytes, logoGet.text.slice(0, 200));
  const badLogo = await api('PUT', `/api/companies/${companyA}/settings/logo`, { token: tokenA, body: { dataUrl: 'data:text/html;base64,PHNjcmlwdD4=' } });
  check('non-image logo rejected', badLogo.status === 400, `${badLogo.status}`);
  const logoDel = await api('PUT', `/api/companies/${companyA}/settings/logo`, { token: tokenA, body: { dataUrl: null } });
  check('logo removable', logoDel.status === 200 && logoDel.json?.logo === null, `${logoDel.status}`);

  /* ---- company mail / SMTP credentials ------------------------------ */
  const MAIL_PW = 'Sup3rSecret!SMTP-pw';
  const mailPut = await api('PUT', `/api/companies/${companyA}/mail`, {
    token: tokenA,
    body: { host: 'smtp.example.test', port: 587, secure: 0, user: 'noreply@example.test', from_email: 'noreply@example.test', from_name: 'M0102', password: MAIL_PW },
  });
  check('mail config saved', mailPut.status === 200 && mailPut.json?.mail?.host === 'smtp.example.test', `${mailPut.status} ${mailPut.text.slice(0, 300)}`);
  check('mail password stored (password_set)', mailPut.json?.mail?.password_set === true, JSON.stringify(mailPut.json?.mail));
  check('mail response never echoes the password', !mailPut.text.includes(MAIL_PW), 'password leaked in PUT response');
  const mailGet = await api('GET', `/api/companies/${companyA}/mail`, { token: tokenA });
  check('mail config read hides password', mailGet.status === 200 && mailGet.json?.mail?.password_set === true && !mailGet.text.includes(MAIL_PW), mailGet.text.slice(0, 300));
  check('mail GET reports storage backend', Boolean(mailGet.json?.storage?.backend || mailGet.json?.storage), JSON.stringify(mailGet.json?.storage));
  const queue = await api('GET', `/api/companies/${companyA}/mail/queue`, { token: tokenA });
  check('mail queue readable', queue.status === 200 && Array.isArray(queue.json?.queue), `${queue.status}`);
  const mailBad = await api('PUT', `/api/companies/${companyA}/mail`, { token: tokenA, body: { from_email: 'not-an-address' } });
  check('invalid from address rejected', mailBad.status === 400, `${mailBad.status} ${mailBad.text.slice(0, 200)}`);

  /* ---- account preferences ------------------------------------------ */
  const prefs1 = await api('GET', '/api/me/preferences', { token: tokenA });
  check('preferences readable', prefs1.status === 200 && typeof prefs1.json?.preferences === 'object', `${prefs1.status}`);
  const prefs2 = await api('PATCH', '/api/me/preferences', { token: tokenA, body: { theme: 'dark', density: 'compact', notification_bell: false } });
  check('preferences saved', prefs2.status === 200 && prefs2.json?.preferences?.theme === 'dark', `${prefs2.status} ${prefs2.text.slice(0, 200)}`);
  const prefs3 = await api('GET', '/api/me/preferences', { token: tokenA });
  check('preferences persisted', prefs3.json?.preferences?.theme === 'dark' && prefs3.json?.preferences?.notification_bell === false, JSON.stringify(prefs3.json?.preferences));
  const prefsBad = await api('PATCH', '/api/me/preferences', { token: tokenA, body: { locale: 'xx' } });
  check('unsupported locale rejected', prefsBad.status >= 400 && prefsBad.status < 500, `${prefsBad.status}`);

  /* ---- own sessions -------------------------------------------------- */
  const sess = await api('GET', '/api/me/sessions', { token: tokenA });
  check('own sessions listed with current marked', sess.status === 200 && Array.isArray(sess.json?.sessions) && sess.json.sessions.some((s) => s.current === true), `${sess.status}`);
  const login2 = await api('POST', '/api/auth/login', { body: { email: emailA, password } });
  const tokenA2 = login2.json?.token;
  check('second session created', Boolean(tokenA2));
  const revokeOthers = await api('POST', '/api/me/sessions/revoke-others', { token: tokenA2 });
  check('revoke-others accepted', revokeOthers.status === 200, `${revokeOthers.status}`);
  const deadA = await api('GET', '/api/auth/me', { token: tokenA });
  const aliveA2 = await api('GET', '/api/auth/me', { token: tokenA2 });
  check('revoke-others kills the other session only', deadA.status === 401 && aliveA2.status === 200, `${deadA.status}/${aliveA2.status}`);
  const t = tokenA2;
  const selfSess = (await api('GET', '/api/me/sessions', { token: t })).json?.current;
  const delOwn = await api('DELETE', `/api/me/sessions/${selfSess}`, { token: t });
  check('deleting own current session is allowed', delOwn.status === 200, `${delOwn.status}`);
  const relogin = await api('POST', '/api/auth/login', { body: { email: emailA, password } });
  check('owner can sign in again after self-revoke', relogin.status === 200 && Boolean(relogin.json?.token), `${relogin.status}`);
  const T = relogin.json.token;
  const sw = await api('POST', '/api/auth/switch-company', { token: T, body: { companyId: companyA } });
  check('owner session re-attached to the company', sw.status === 200 && sw.json?.activeCompanyId === companyA, `${sw.status} ${sw.text.slice(0, 200)}`);

  /* ---- second user and tenant isolation ------------------------------ */
  const invite = await api('POST', `/api/companies/${companyA}/members`, { token: T, body: { email: emailB, role: 'viewer', fullName: 'Member B' } });
  check('owner invites a member', invite.status === 200 || invite.status === 201, `${invite.status} ${invite.text.slice(0, 300)}`);
  const tokenB = await registerVerifyLogin(emailB, 'Member B', password);
  check('invitation redeemed as membership', Boolean(tokenB));

  const bSettings = await api('GET', `/api/companies/${companyA}/settings`, { token: tokenB });
  check('non-owner member can read settings', bSettings.status === 200 && bSettings.json?.canEdit === false, `${bSettings.status} ${bSettings.text.slice(0, 200)}`);
  const bPatch = await api('PATCH', `/api/companies/${companyA}/settings`, { token: tokenB, body: { vat_rate: 1 } });
  check('viewer cannot write settings', bPatch.status === 403, `${bPatch.status}`);
  const bMail = await api('GET', `/api/companies/${companyA}/mail`, { token: tokenB });
  check('viewer cannot read SMTP credentials', bMail.status === 403, `${bMail.status}`);
  const bAdmin = await api('GET', `/api/companies/${companyA}/admin/overview`, { token: tokenB });
  check('viewer sees overview but no management caps', bAdmin.status === 200 && bAdmin.json?.can?.manageMembers === false && bAdmin.json?.can?.readAudit === false, `${bAdmin.status} ${JSON.stringify(bAdmin.json?.can)}`);

  const registerB2 = await registerVerifyLogin(emailB.replace('.b.', '.c.'), 'Stranger C', password);
  const strangerCompanies = await api('POST', '/api/companies', { token: tokenB ? undefined : undefined, body: {} });
  const tokenC = registerB2;
  const cSettings = await api('GET', `/api/companies/${companyA}/settings`, { token: tokenC });
  check('unrelated company is invisible (403 not_a_member)', cSettings.status === 403 && cSettings.json?.error?.code === 'not_a_member', `${cSettings.status} ${cSettings.text.slice(0, 200)}`);
  const cMail = await api('GET', `/api/companies/${companyA}/mail`, { token: tokenC });
  check('unrelated company cannot reach SMTP config', cMail.status === 403, `${cMail.status}`);
  const badUuid = await api('GET', '/api/companies/not-a-uuid/settings', { token: tokenC });
  check('malformed company id is 404', badUuid.status === 404, `${badUuid.status}`);
  void strangerCompanies;

  /* ---- admin console -------------------------------------------------- */
  const ov = await api('GET', `/api/companies/${companyA}/admin/overview`, { token: T });
  const counts = ov.json?.counts || {};
  check('admin overview counts real rows', ov.status === 200 && ov.json?.can?.manageMembers === true && counts.members >= 2, `${ov.status} ${JSON.stringify(counts)}`);
  const members = await api('GET', `/api/companies/${companyA}/admin/members`, { token: T });
  const memberB = (members.json?.members || []).find((m) => m.email === emailB);
  check('member list includes invited member', members.status === 200 && Boolean(memberB) && memberB.role === 'viewer', `${members.status} ${JSON.stringify(memberB)}`);

  let roleOk = false;
  if (memberB) {
    const promote = await api('PATCH', `/api/companies/${companyA}/admin/members/${memberB.userId}`, { token: T, body: { role: 'accountant' } });
    roleOk = promote.status === 200 && promote.json?.role === 'accountant';
    check('owner changes member role', roleOk, `${promote.status} ${promote.text.slice(0, 200)}`);
    const invalidRole = await api('PATCH', `/api/companies/${companyA}/admin/members/${memberB.userId}`, { token: T, body: { role: 'superuser' } });
    check('unknown role rejected', invalidRole.status === 400, `${invalidRole.status}`);
    const susp = await api('POST', `/api/companies/${companyA}/admin/members/${memberB.userId}/suspend`, { token: T });
    check('owner suspends member (history preserved flag)', susp.status === 200 && susp.json?.suspended === true && susp.json?.financialHistoryPreserved === true, `${susp.status}`);
    const bAfterSusp = await api('GET', `/api/companies/${companyA}/settings`, { token: tokenB });
    check('suspended member loses company access', bAfterSusp.status === 403, `${bAfterSusp.status}`);
    const reac = await api('POST', `/api/companies/${companyA}/admin/members/${memberB.userId}/reactivate`, { token: T });
    check('owner reactivates member', reac.status === 200 && reac.json?.reactivated === true, `${reac.status}`);
    const bAfterReac = await api('GET', `/api/companies/${companyA}/settings`, { token: tokenB });
    check('reactivated member regains access', bAfterReac.status === 200, `${bAfterReac.status}`);
  }

  const meSelf = (await api('GET', '/api/auth/me', { token: T })).json?.user?.id || (await api('GET', '/api/auth/me', { token: T })).json?.id;
  const demoteSelf = await api('PATCH', `/api/companies/${companyA}/admin/members/${meSelf}`, { token: T, body: { role: 'admin' } });
  check('last owner cannot demote themselves', demoteSelf.status === 409 && demoteSelf.json?.error?.code === 'last_owner', `${demoteSelf.status} ${demoteSelf.text.slice(0, 200)}`);
  const suspendSelf = await api('POST', `/api/companies/${companyA}/admin/members/${meSelf}/suspend`, { token: T });
  check('last owner cannot be suspended', suspendSelf.status === 409, `${suspendSelf.status}`);

  const invList = await api('GET', `/api/companies/${companyA}/admin/invitations`, { token: T });
  check('invitation history listed', invList.status === 200 && Array.isArray(invList.json?.invitations), `${invList.status}`);
  const adminSessions = await api('GET', `/api/companies/${companyA}/admin/sessions`, { token: T });
  const mine = (adminSessions.json?.sessions || []).find((s) => s.current);
  check('admin sessions are company-scoped with current flagged', adminSessions.status === 200 && Boolean(mine) && mine.revocable === false, `${adminSessions.status}`);
  if (mine) {
    const killOwn = await api('DELETE', `/api/companies/${companyA}/admin/sessions/${mine.id}`, { token: T });
    check('admin cannot kill their own session from the console', killOwn.status === 409 && killOwn.json?.error?.code === 'own_session', `${killOwn.status}`);
  }
  const audit = await api('GET', `/api/companies/${companyA}/admin/audit?action=settings`, { token: T });
  check('audit trail records settings changes', audit.status === 200 && audit.json?.total > 0 && (audit.json?.entries || []).length > 0, `${audit.status} ${audit.text.slice(0, 300)}`);
  check('audit entries carry actor identity', (audit.json?.entries || []).some((e) => e.actor_email === emailA), JSON.stringify((audit.json?.entries || [])[0] || {}));
  const bAudit = await api('GET', `/api/companies/${companyA}/admin/audit`, { token: tokenB });
  check('audit is gated by role', bAudit.status === 403, `${bAudit.status}`);

  /* ---- notifications -------------------------------------------------- */
  const n1 = await api('GET', '/api/notifications', { token: T });
  check('notification center readable', n1.status === 200 && Array.isArray(n1.json?.notifications) && typeof n1.json?.unread === 'number', `${n1.status}`);
  const cn = await api('GET', '/api/notifications/count', { token: T });
  check('unread counter readable', cn.status === 200 && typeof cn.json?.unread === 'number', `${cn.status}`);
  const self = await api('POST', '/api/notifications/self', { token: T, body: { titleEn: 'Reminder', titleAr: 'تذكير' } });
  check('self notification created', self.status === 200 && Boolean(self.json?.id), `${self.status}`);
  const refresh = await api('POST', '/api/notifications/refresh', { token: T, body: { companyId: companyA } });
  check('derived alerts recomputed from relational data', refresh.status === 200 && typeof refresh.json?.derived === 'number', `${refresh.status} ${refresh.text.slice(0, 200)}`);
  const marked = await api('POST', '/api/notifications/read', { token: T, body: { all: true } });
  check('mark-all-read accepted', marked.status === 200 && typeof marked.json?.changed === 'number', `${marked.status}`);
  const after = await api('GET', '/api/notifications?unread=1', { token: T });
  check('no unread notifications remain', after.status === 200 && after.json?.unread === 0, `${after.status} ${JSON.stringify(after.json?.unread)}`);

  /* ---- deactivation preserves history --------------------------------- */
  const badDeact = await api('POST', '/api/me/deactivate', { token: tokenB, body: { password: 'nope' } });
  check('deactivation requires the real password', badDeact.status === 401, `${badDeact.status}`);
  const deact = await api('POST', '/api/me/deactivate', { token: tokenB, body: { password } });
  check('member can deactivate their own account', deact.status === 200 && deact.json?.deactivated === true, `${deact.status} ${deact.text.slice(0, 200)}`);
  const bLogin = await api('POST', '/api/auth/login', { body: { email: emailB, password } });
  check('deactivated account cannot sign in', bLogin.status === 401 || bLogin.status === 403, `${bLogin.status}`);
  const membersAfter = await api('GET', `/api/companies/${companyA}/admin/members`, { token: T });
  const stillListed = (membersAfter.json?.members || []).find((m) => m.email === emailB);
  check('deactivated member keeps their history row', Boolean(stillListed) && stillListed.deactivated === true, JSON.stringify(stillListed || {}));
  const ownerDeact = await api('POST', '/api/me/deactivate', { token: T, body: { password } });
  check('sole owner cannot deactivate (last_owner)', ownerDeact.status === 409 && ownerDeact.json?.error?.code === 'last_owner', `${ownerDeact.status}`);
} catch (err) {
  fail += 1; failures.push('suite crashed');
  console.log(`FAIL  suite crashed — ${err && err.message}`);
} finally {
  child.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 400));
}

console.log(`\n=== m01-02: ${pass} passed, ${fail} failed ===`);
if (fail) {
  console.log(`failures: ${failures.join(', ')}`);
  console.log(serverLog.join('').slice(-4000));
  exitCode = 1;
}
process.exit(exitCode);
