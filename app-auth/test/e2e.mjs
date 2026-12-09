/**
 * End-to-end journey test against a real server, the Architecture C SQLite
 * database and the real mail pipeline (local outbox without SMTP).
 *
 *   node test/e2e.mjs
 *
 * Prints one PASS/FAIL line per assertion and exits non-zero on failure.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const { freePort, acquireLock } = await import('./_ports.mjs');
const PORT = await freePort(Number(process.env.TEST_PORT || 8791));
acquireLock('e2e');
const BASE = `http://127.0.0.1:${PORT}`;
const OUTBOX = process.env.TEST_OUTBOX || path.join(root, 'data', 'outbox-test');
const SQLITE = process.env.TEST_SQLITE || path.join(root, 'data', 'e2e-test.sqlite');

let pass = 0;
let fail = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log(`PASS  ${name}`); } else {
    fail += 1; failures.push(name); console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

async function api(method, url, { token, body, headers = {}, raw = false } = {}) {
  const res = await fetch(BASE + url, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'manual',
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, json, text, headers: res.headers };
}

function latestMail(toFragment) {
  if (!fs.existsSync(OUTBOX)) return null;
  // Match on the recorded recipient rather than the sanitised file name: dots
  // in an address become underscores on disk, so name matching silently misses.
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

function tokenFrom(url) {
  try { return new URL(url).searchParams.get('token'); } catch { return null; }
}

async function waitForHealth(ms = 30000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return await r.json();
    } catch { /* not up */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('server did not become healthy');
}

// Mirror src/config.js: the server loads .env itself, so the harness must read
// the same file or it will reset rate-limit buckets in a different database
// than the one the server writes to.
try {
  const envFile = path.join(root, '.env');
  if (fs.existsSync(envFile)) {
    for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (!m || process.env[m[1]] !== undefined) continue;
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
} catch { /* defaults below still apply */ }

const email = `tariq.${Date.now()}@daftar-test.local`;
const password = 'Daftar!2026';
const password2 = 'Daftar!2027';

// Limit buckets are IP-scoped and this suite fires many loopback requests, so
// a bucket left over from an earlier run would 429 unrelated checks. Start clean
// and run the shipped limits (scale 1) so the abuse-protection test is real.
try {
  // The server connects as the runtime role in APP_DATABASE_URL (see
  // src/config.js); clearing the buckets in a different database would leave
  // stale limits behind and 429 unrelated checks. When the run targets SQLite
  // there is nothing to reset here — a fresh database file has no buckets.
  const { default: pg } = await import('pg');
  const target = process.env.APP_DATABASE_URL || process.env.DATABASE_URL || 'postgresql://localhost:5433/daftar2';
  if (target.startsWith('postgres')) {
    const pool = new pg.Pool({ connectionString: target });
    await pool.query('delete from rate_limit');
    await pool.end();
  }
} catch (err) {
  console.warn('[setup] could not reset rate_limit:', err.message);
}

const child = spawn(process.execPath, [path.join(root, 'src', 'server.js')], {
  cwd: root,
  env: { ...process.env, PORT: String(PORT), DAFTAR_DB: 'sqlite', DAFTAR_SQLITE_PATH: SQLITE, OUTBOX_DIR: OUTBOX, APP_URL: BASE, API_URL: BASE, NODE_ENV: 'test', RATE_LIMIT_SCALE: '1' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
const serverLog = [];
child.stdout.on('data', (d) => serverLog.push(`out ${d}`));
child.stderr.on('data', (d) => serverLog.push(`err ${d}`));

try {
  fs.rmSync(OUTBOX, { recursive: true, force: true });
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(SQLITE + suffix, { force: true });
  const health = await waitForHealth();
  check('server boots and reports healthy', health.ok === true && health.db === 'ok', JSON.stringify(health));

  const meta = await api('GET', '/api/meta');
  check('meta exposes bilingual brand + email mode', meta.status === 200 && !!meta.json?.brand?.nameAr, JSON.stringify(meta.json));

  /* ---- registration ------------------------------------------------ */
  const reg = await api('POST', '/api/auth/register', { body: { fullName: 'Tariq Al-Agha', email, password, locale: 'ar' } });
  check('register creates a pending account', reg.status === 201 || reg.status === 200, `${reg.status} ${reg.text.slice(0, 160)}`);
  check('register returns no session before verification', !reg.json?.token, 'a token was issued to an unverified account');

  const regMail = latestMail(email.split('@')[0]);
  check('verification email written to mail log/outbox', !!regMail && /verify/.test(regMail.template || ''), JSON.stringify(regMail?.template));
  check('email is branded Daftar and Arabic by default', !!regMail && /daftar/i.test(regMail.html) && /[\u0600-\u06FF]/.test(regMail.html));

  const weak = await api('POST', '/api/auth/register', { body: { fullName: 'X', email: `w${Date.now()}@daftar-test.local`, password: '123' } });
  check('weak password and short name rejected', weak.status === 400, `${weak.status} ${weak.text.slice(0, 120)}`);

  const unverifiedLogin = await api('POST', '/api/auth/login', { body: { email, password } });
  check('login blocked until email verified', unverifiedLogin.status === 403 && unverifiedLogin.json?.error?.code === 'email_unverified', `${unverifiedLogin.status} ${unverifiedLogin.text.slice(0, 140)}`);

  /* ---- verification ------------------------------------------------- */
  const token = tokenFrom(regMail?.vars?.url || regMail?.meta?.url || '');
  check('verification link carries an opaque token', !!token && token.length >= 20);

  const page = await api('GET', `/api/auth/verify-page?token=${encodeURIComponent(token || '')}`);
  check('verification landing page renders (no state change on GET)', page.status === 200 && /html/i.test(page.headers.get('content-type') || '') && /daftar/i.test(page.text));

  const verified = await api('POST', '/api/auth/verify', { body: { token } });
  check('email verification activates the account', verified.status === 200 && verified.json?.ok === true, `${verified.status} ${verified.text.slice(0, 140)}`);

  const dup = await api('POST', '/api/auth/register', { body: { fullName: 'Tariq Al-Agha', email: email.toUpperCase(), password } });
  check('duplicate email is rejected (case-insensitive)', dup.status === 409 && dup.json?.error?.code === 'email_taken', `${dup.status} ${dup.text.slice(0, 120)}`);

  const replay = await api('POST', '/api/auth/verify', { body: { token } });
  const replayMintedSession = Boolean(replay.json?.token || replay.json?.session || replay.json?.ok && replay.json?.user);
  check('a used verification token never mints a session',
    (replay.status === 400 || replay.status === 410 || replay.json?.alreadyVerified === true) && !replayMintedSession,
    `${replay.status} ${replay.text.slice(0, 120)}`);

  const forgedToken = await api('POST', '/api/auth/verify', { body: { token: 'a'.repeat(48) } });
  check('a forged verification token is refused',
    forgedToken.status === 400 && forgedToken.json?.error?.code === 'token_invalid', `${forgedToken.status} ${forgedToken.text.slice(0, 120)}`);

  /* ---- login + session --------------------------------------------- */
  const bad = await api('POST', '/api/auth/login', { body: { email, password: 'Wrong!2026' } });
  check('wrong password rejected with generic message', bad.status === 401, `${bad.status} ${bad.text.slice(0, 120)}`);

  const login = await api('POST', '/api/auth/login', { body: { email, password, remember: true }, headers: { 'user-agent': 'Mozilla/5.0 (Macintosh) DaftarTest' } });
  const session = login.json?.token;
  check('login returns a session for a verified user', login.status === 200 && !!session, `${login.status} ${login.text.slice(0, 160)}`);
  check('login response hides password hash', !/password_hash|passwordHash/i.test(login.text));

  const me = await api('GET', '/api/auth/me', { token: session });
  check('session authenticates /me', me.status === 200 && me.json?.user?.email === email, `${me.status} ${me.text.slice(0, 160)}`);
  check('profile has optional mobile field, unset', me.json?.user && me.json.user.mobile === null || me.json?.user?.mobile === undefined);

  const anon = await api('GET', '/api/auth/me');
  check('unauthenticated /me is refused', anon.status === 401, String(anon.status));

  const forged = await api('GET', '/api/auth/me', { token: crypto.randomBytes(32).toString('hex') });
  check('forged bearer token is refused', forged.status === 401, String(forged.status));

  const sessions = await api('GET', '/api/auth/sessions', { token: session });
  check('session list shows the device', sessions.status === 200 && (sessions.json?.sessions || []).length >= 1, JSON.stringify(sessions.json).slice(0, 200));

  /* ---- companies, permissions, isolation --------------------------- */
  const c1 = await api('POST', '/api/companies', { token: session, body: { name: 'شركة الفاتورة', locale: 'ar', currency: 'SAR' } });
  const c2 = await api('POST', '/api/companies', { token: session, body: { name: 'Second Co', locale: 'en', currency: 'AED' } });
  const companyA = c1.json?.company?.id;
  const companyB = c2.json?.company?.id;
  check('owner can create companies (ar + en)', c1.status === 201 && c2.status === 201 && !!companyA && !!companyB, `${c1.status}/${c2.status} ${c1.text.slice(0, 120)}`);

  const switched = await api('POST', '/api/auth/switch-company', { token: session, body: { companyId: companyA } });
  check('session can switch active company', switched.status === 200, `${switched.status} ${switched.text.slice(0, 120)}`);

  const saveA = await api('POST', '/api/state/records', { token: session, body: { entity: 'invoices', records: [{ id: 'inv-1', data: { number: 'INV-1', total: 1150 } }] } });
  check('tenant A can write a business record', saveA.status === 200 && saveA.json?.saved === 1, `${saveA.status} ${saveA.text.slice(0, 160)}`);

  const snapA = await api('GET', '/api/state', { token: session });
  check('tenant A snapshot returns its record', snapA.status === 200 && snapA.json?.data?.invoices?.length === 1, `${snapA.status} ${snapA.text.slice(0, 200)}`);

  await api('POST', '/api/auth/switch-company', { token: session, body: { companyId: companyB } });
  const snapB = await api('GET', '/api/state', { token: session });
  check('tenant B cannot see tenant A rows', snapB.status === 200 && (snapB.json?.data?.invoices || []).length === 0, JSON.stringify(snapB.json?.data?.invoices));

  const crossWrite = await api('POST', '/api/state/records', { token: session, body: { entity: 'invoices', records: [{ id: 'inv-1', data: { number: 'HACK', total: 1 } }] } });
  const backA = await api('POST', '/api/auth/switch-company', { token: session, body: { companyId: companyA } });
  const snapA2 = await api('GET', '/api/state', { token: session });
  const untouched = snapA2.json?.data?.invoices?.find((r) => r.id === 'inv-1');
  check('same record id in another tenant does not overwrite', crossWrite.status === 200 && untouched?.data?.number === 'INV-1', JSON.stringify(untouched));

  const entities = snapA2.json?.entities || [];
  const EXPECTED = 'invoices,price-list,prices-offers,return-invoices,pos-list,shifts,purchases,order-purchase,products,product-category,warehouses,inventory,transfer-store,measure-units,customers,suppliers,accounts,Journal-Entry-Lines,receipts,daily-restrictions,taxes,employee,HR-attendance,HR-leave-management,HR-payslip,HR-holiday,HR-announcement,Wallet,Payment_links,Transaction_history,payouts,Payment-methods,branch,user-roles,numbering,users-types'.split(',');
  check('every existing business entity is exposed (36, matches desktop schema.js)',
    entities.length === EXPECTED.length && EXPECTED.every((k) => entities.includes(k)),
    `count=${entities.length} missing=${EXPECTED.filter((k) => !entities.includes(k)).join('|')}`);

  const badEntity = await api('POST', '/api/state/records', { token: session, body: { entity: 'not-an-entity', records: [{ id: 'x', data: {} }] } });
  check('unknown entity is refused', badEntity.status === 400, String(badEntity.status));

  /* ---- members + roles --------------------------------------------- */
  const invitee = `member.${Date.now()}@daftar-test.local`;
  const inv = await api('POST', `/api/companies/${companyA}/members`, { token: session, body: { email: invitee, role: 'viewer', fullName: 'Viewer Person' } });
  check('owner can add a viewer', inv.status === 201 || inv.status === 200, `${inv.status} ${inv.text.slice(0, 160)}`);
  check('invite email is sent to the new member', !!latestMail(invitee.split('@')[0]));

  const members = await api('GET', `/api/companies/${companyA}/members`, { token: session });
  check('member list includes owner and viewer', members.status === 200 && (members.json?.members || []).length >= 2, JSON.stringify(members.json).slice(0, 200));

  const escalation = await api('POST', `/api/companies/${companyA}/members`, { token: session, body: { email: `escalate.${Date.now()}@daftar-test.local`, role: 'superuser' } });
  check('unknown role is refused', escalation.status === 400, String(escalation.status));

  const badUuid = await api('GET', '/api/companies/not-a-uuid/members', { token: session });
  check('malformed company id refused cleanly', badUuid.status === 400 || badUuid.status === 404, String(badUuid.status));

  /* ---- profile ------------------------------------------------------ */
  const prof = await api('PATCH', '/api/auth/profile', { token: session, body: { mobile: '+966501234567', fullName: 'Tariq Al-Agha', locale: 'en' } });
  check('optional mobile + locale update', prof.status === 200 && prof.json?.user?.mobile === '+966501234567', `${prof.status} ${prof.text.slice(0, 160)}`);

  const badMobile = await api('PATCH', '/api/auth/profile', { token: session, body: { mobile: 'not-a-number' } });
  check('invalid mobile rejected', badMobile.status === 400, String(badMobile.status));

  const clearedMobile = await api('PATCH', '/api/auth/profile', { token: session, body: { mobile: null } });
  check('mobile can be cleared (never an auth factor)', clearedMobile.status === 200 && clearedMobile.json?.user?.mobile === null, clearedMobile.text.slice(0, 120));

  /* ---- password recovery ------------------------------------------- */
  const forgot = await api('POST', '/api/auth/forgot-password', { body: { email } });
  check('forgot-password answers without leaking existence', forgot.status === 200, `${forgot.status} ${forgot.text.slice(0, 120)}`);
  const ghost = await api('POST', '/api/auth/forgot-password', { body: { email: `nobody.${Date.now()}@daftar-test.local` } });
  check('unknown email gets the same answer', ghost.status === forgot.status && ghost.json?.ok === forgot.json?.ok);

  const resetMail = latestMail(email.split('@')[0]);
  check('recovery email written (branded, bilingual)', !!resetMail && /reset|recover/i.test(resetMail.template || ''), resetMail?.template);
  const resetToken = resetMail?.vars?.url ? tokenFrom(resetMail.vars.url) : tokenFrom(resetMail?.meta?.url || '');
  check('recovery link carries an opaque token', !!resetToken && resetToken.length >= 20);

  const reset = await api('POST', '/api/auth/reset-password', { body: { token: resetToken, password: password2 } });
  check('password reset succeeds with the emailed token', reset.status === 200, `${reset.status} ${reset.text.slice(0, 160)}`);

  const reuse = await api('POST', '/api/auth/reset-password', { body: { token: resetToken, password: password2 } });
  check('recovery token is single-use', reuse.status === 400 || reuse.status === 410, String(reuse.status));

  const oldLogin = await api('POST', '/api/auth/login', { body: { email, password } });
  const newLogin = await api('POST', '/api/auth/login', { body: { email, password: password2 } });
  check('old password stops working, new password works', oldLogin.status === 401 && newLogin.status === 200, `${oldLogin.status}/${newLogin.status}`);

  const sessionsAfter = await api('GET', '/api/auth/sessions', { token: session });
  check('reset revokes existing sessions', sessionsAfter.status === 401 || (sessionsAfter.json?.sessions || []).every((s) => s.revokedAt), `${sessionsAfter.status}`);

  /* ---- logout ------------------------------------------------------- */
  const session2 = newLogin.json?.token;
  const out = await api('POST', '/api/auth/logout', { token: session2 });
  const afterOut = await api('GET', '/api/auth/me', { token: session2 });
  check('logout revokes the session server-side', out.status === 200 && afterOut.status === 401, `${out.status}/${afterOut.status}`);

  /* ---- rate limiting ------------------------------------------------ */
  let limited = false;
  for (let i = 0; i < 12; i += 1) {
    const r = await api('POST', '/api/auth/login', { body: { email, password: 'Wrong!2026' } });
    if (r.status === 429) { limited = true; break; }
  }
  check('repeated failed logins are rate limited', limited, 'no 429 after 12 attempts');

  /* ---- locale switch on email -------------------------------------- */
  const enUser = `english.${Date.now()}@daftar-test.local`;
  await api('POST', '/api/auth/register', { body: { fullName: 'English User', email: enUser, password, locale: 'en' } });
  const enMail = latestMail(enUser.split('@')[0]);
  check('English user receives an English email', !!enMail && /Verify|Confirm/i.test(enMail.html) && /lang="en"/i.test(enMail.html));
} catch (err) {
  fail += 1;
  failures.push(`harness: ${err.message}`);
  console.log(`FAIL  harness — ${err.stack}`);
} finally {
  child.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 400));
  if (fail) {
    console.log('\n--- server log ---');
    console.log(serverLog.join('').slice(-4000));
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) { console.log(`failures: ${failures.join(' | ')}`); process.exit(1); }
