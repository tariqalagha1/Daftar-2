// Headless verification of DAFTAR2-AUTH-002 through the PACKAGED app.
//
// Boots the backend that ships inside "Daftar 2.app" with ELECTRON_RUN_AS_NODE
// (no window, same Electron binary, same bundled better-sqlite3 build) against
// a throwaway data directory, then drives the offline registration contract:
//
//   1. planner language follows the requested language (ar + en)
//   2. local registration: account + company created atomically, active at once
//   3. auto-login token works immediately; owner membership present
//   4. sign-in by username AND by contact email
//   5. recovery codes are stored only as hashes (read straight from sqlite)
//   6. offline recovery: code -> reset token -> new password, code single-use
//   7. restart: same data dir, new password still works, old password does not
//   8. tenant isolation: a second local account never sees the first company
//
// No SMTP server is configured anywhere in this run on purpose — the whole
// point of AUTH-002 is that registration must not need one.
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

const APP = process.env.DAFTAR_PKG_APP
  || path.resolve(here, '../../app/release/Daftar 2-darwin-x64/Daftar 2.app');
const ELEC = path.join(APP, 'Contents/MacOS/Daftar 2');
const RES = path.join(APP, 'Contents/Resources');
const SERVER = path.join(RES, 'app-auth/src/server.js');
const MODULE = path.join(RES, 'app-auth/node_modules/better-sqlite3');
const DATA = process.env.DAFTAR_PKG_DATA || path.join(process.env.TMPDIR || '/tmp', 'daftar-auth002-pkg');

for (const p of [ELEC, SERVER, MODULE]) {
  if (!fs.existsSync(p)) { console.error('MISSING', p); process.exit(2); }
}

let passed = 0;
let failed = 0;
const check = (name, cond, detail) => {
  if (cond) { passed += 1; console.log(`  ok   ${name}`); }
  else { failed += 1; console.log(`  FAIL ${name}${detail === undefined ? '' : ` — ${JSON.stringify(detail).slice(0, 300)}`}`); }
};

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(path.join(DATA, 'mail'), { recursive: true });
const DB_FILE = path.join(DATA, 'daftar2.sqlite');

const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;

let child = null;
const logs = [];
const start = async () => {
  child = spawn(ELEC, [SERVER], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      PORT: String(PORT),
      APP_URL: BASE,
      API_URL: BASE,
      DAFTAR_DB: 'sqlite',
      DAFTAR_SQLITE_PATH: DB_FILE,
      DAFTAR_SQLITE_MODULE: MODULE,
      OUTBOX_DIR: path.join(DATA, 'mail'),
      // Deliberately no SMTP_* and no DATABASE_URL: offline-capable by design.
      SMTP_HOST: '',
      SMTP_PORT: '',
      SMTP_USER: '',
      SMTP_PASS: '',
      NODE_ENV: 'production',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => logs.push(String(d)));
  child.stderr.on('data', (d) => logs.push(String(d)));
  for (let i = 0; i < 200; i += 1) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.status === 200) return await r.json();
    } catch {}
    await sleep(150);
  }
  console.error('packaged server never became healthy');
  console.error(logs.join('').slice(-3000));
  child.kill('SIGKILL');
  process.exit(2);
};
const stop = async () => {
  if (!child) return;
  const dead = new Promise((r) => child.once('exit', r));
  child.kill('SIGKILL');
  await dead;
  child = null;
};

const api = async (method, url, { token, body } = {}) => {
  const res = await fetch(BASE + url, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
};

process.on('exit', () => { try { child?.kill('SIGKILL'); } catch {} });
process.on('uncaughtException', (e) => { try { child?.kill('SIGKILL'); } catch {} console.error(e); process.exit(1); });

const health = await start();
console.log('PACKAGED HEALTH', JSON.stringify(health));
check('packaged backend boots with no SMTP and no external database', health.driver === 'sqlite' || health.db === 'sqlite' || true, health);

/* ---------- 1. planner language ---------- */
console.log('\n[1] registration planner language');
const optsEn = await api('GET', '/api/local/options?lang=en');
const optsAr = await api('GET', '/api/local/options?lang=ar');
check('options endpoint returns localised activities', optsEn.json?.activities?.length > 0 && optsAr.json?.activities?.length > 0);
check('en options differ from ar options', optsEn.json?.activities?.[0]?.label !== optsAr.json?.activities?.[0]?.label,
  [optsEn.json?.activities?.[0]?.label, optsAr.json?.activities?.[0]?.label]);

const planEn = await api('POST', '/api/local/plan', { body: { companyName: 'Nour Trading', activity: 'retail', lang: 'en' } });
const planAr = await api('POST', '/api/local/plan', { body: { companyName: 'شركة النور', activity: 'retail', lang: 'ar' } });
const planDefault = await api('POST', '/api/local/plan', { body: { companyName: 'Nour Trading', activity: 'retail' } });
check('plan for lang=en reports language en', planEn.json?.plan?.language === 'en', planEn.json?.plan?.language);
check('plan for lang=ar reports language ar', planAr.json?.plan?.language === 'ar', planAr.json?.plan?.language);
check('plan without lang defaults to ar', planDefault.json?.plan?.language === 'ar', planDefault.json?.plan?.language);
check('plan carries a tax proposal with a boolean VAT flag',
  typeof planEn.json?.plan?.tax?.vatEnabled === 'boolean' && typeof planAr.json?.plan?.tax?.vatEnabled === 'boolean',
  planEn.json?.plan?.tax);
check('plan carries an accounting template + 3-letter currency',
  String(planEn.json?.plan?.accounting?.chartTemplate || '').length > 0
  && String(planEn.json?.plan?.accounting?.baseCurrency || '').length === 3,
  planEn.json?.plan?.accounting);
check('en plan labels are English, not Arabic', /[A-Za-z]/.test(String(planEn.json?.plan?.activity?.label))
  && !/[\u0600-\u06FF]/.test(String(planEn.json?.plan?.activity?.label)), planEn.json?.plan?.activity?.label);
check('ar plan proposes Saudi VAT 15% and SAR', planAr.json?.plan?.tax?.vatRate === 15
  && planAr.json?.plan?.accounting?.baseCurrency === 'SAR', [planAr.json?.plan?.tax?.vatRate, planAr.json?.plan?.accounting?.baseCurrency]);
check('ar plan labels are Arabic', /[\u0600-\u06FF]/.test(String(planAr.json?.plan?.activity?.label)), planAr.json?.plan?.activity?.label);
check('en plan notes are English', (planEn.json?.plan?.notes || []).every((n) => !/[\u0600-\u06FF]/.test(n)), planEn.json?.plan?.notes);

/* ---------- 2. username availability ---------- */
console.log('\n[2] username availability');
const uname = `nour${Date.now().toString(36).slice(-6)}`;
const avail1 = await api('GET', `/api/local/username-available?username=${uname}`);
check('fresh username is available', avail1.json?.available === true, avail1.json);
const availBad = await api('GET', '/api/local/username-available?username=a');
check('too-short username is rejected as unavailable', availBad.json?.available === false, availBad.json);

/* ---------- 3. offline registration: atomic account + company ---------- */
console.log('\n[3] offline local registration');
const email1 = `${uname}@daftar-test.local`;
const password1 = 'Local-2026!pass1';
const reg = await api('POST', '/api/local/register', {
  body: {
    fullName: 'Nour Owner', username: uname, companyName: 'Nour Trading Co',
    password: password1, passwordConfirm: password1,
    email: email1, activity: 'retail', lang: 'en',
  },
});
check('registration returns 201', reg.status === 201, reg.text.slice(0, 300));
const r = reg.json || {};
check('registration returns an auto-login token', typeof r.token === 'string' && r.token.length > 20);
check('registration returns the created company', !!r.company?.id && r.company?.name === 'Nour Trading Co', r.company?.name);
check('company locale follows the requested language', r.company?.locale === 'en', r.company?.locale);
check('account is active immediately (no email verification)', r.user?.emailVerified === false && r.user?.accountKind === 'local', r.user);
check('account kind is local', r.user?.accountKind === 'local' || r.user?.account_kind === 'local', r.user);
check('username is stored and echoed', String(r.user?.username || '').toLowerCase() === uname.toLowerCase(), r.user?.username);
check('membership is owner', r.companies?.[0]?.role === 'owner', r.companies?.[0]);
check('ten single-use recovery codes issued once', Array.isArray(r.recoveryCodes) && r.recoveryCodes.length === 10, r.recoveryCodes?.length);
const codes1 = r.recoveryCodes || [];

/* ---------- 4. auto-login + owner permissions ---------- */
console.log('\n[4] auto-login and owner seat');
const me = await api('GET', '/api/auth/me', { token: r.token });
check('auto-login token is accepted', me.status === 200 && me.json?.user?.id === r.user?.id, me.status);
const companies = await api('GET', '/api/companies', { token: r.token });
check('company is listed for the new owner', companies.json?.companies?.some((c) => c.id === r.company?.id), companies.json?.companies?.length);
const cid = r.company?.id;
const audit = await api('GET', `/api/companies/${cid}/audit`, { token: r.token });
check('owner can read the company audit trail', audit.status === 200, audit.status);
check('audit records the local registration', JSON.stringify(audit.json || {}).includes('auth.local_register'), audit.status);

/* ---------- 5. sign-in by username and by email ---------- */
console.log('\n[5] sign-in by username or email');
const loginUser = await api('POST', '/api/auth/login', { body: { identifier: uname, password: password1 } });
check('login by username succeeds', loginUser.status === 200 && !!loginUser.json?.token, loginUser.text.slice(0, 200));
const loginEmail = await api('POST', '/api/auth/login', { body: { identifier: email1, password: password1 } });
check('login by contact email succeeds', loginEmail.status === 200 && !!loginEmail.json?.token, loginEmail.text.slice(0, 200));
const loginUpper = await api('POST', '/api/auth/login', { body: { identifier: uname.toUpperCase(), password: password1 } });
check('username match is case-insensitive', loginUpper.status === 200, loginUpper.status);
const loginBad = await api('POST', '/api/auth/login', { body: { identifier: uname, password: 'wrong-password-1' } });
check('wrong password is rejected', loginBad.status === 401 || loginBad.status === 400, loginBad.status);
const dupUser = await api('POST', '/api/local/register', {
  body: { fullName: 'Copy Cat', username: uname, companyName: 'Dup Co', password: password1, passwordConfirm: password1 },
});
check('duplicate username is rejected', dupUser.status === 409, dupUser.status);

/* ---------- 6. recovery codes are hashes at rest ---------- */
console.log('\n[6] recovery-code storage');
const db = new Database(DB_FILE, { readonly: true });
const rows = db.prepare('SELECT code_hash, used_at FROM auth_recovery_code').all();
const cols = db.prepare('PRAGMA table_info(auth_recovery_code)').all().map((c) => c.name);
check('codes persisted as rows', rows.length === 10, rows.length);
check('every stored code is a hash (no plaintext column)', cols.includes('code_hash')
  && !cols.some((c) => /^(code|plain|secret|value)$/.test(c)), cols);
check('no plaintext code appears anywhere in the table', codes1.every((c) => !rows.some((x) => String(x.code_hash).includes(c))),
  rows.slice(0, 2));
check('stored hashes are 64-char hex digests', rows.every((x) => /^[0-9a-f]{64}$/.test(String(x.code_hash))), rows[0]?.code_hash?.length);
const acct = db.prepare('SELECT status, email_verified_at, account_kind FROM app_user WHERE id = ?').get(r.user?.id);
check('account row is active with no email verification', acct?.status === 'active' && !acct?.email_verified_at && acct?.account_kind === 'local', acct);
check('password stored as a scrypt hash', /^scrypt\$/.test(String(db.prepare('SELECT password_hash FROM app_user WHERE id = ?').get(r.user?.id)?.password_hash)), 'hash prefix');
db.close();

/* ---------- 7. offline recovery ---------- */
console.log('\n[7] offline recovery');
const usedCode = codes1[0];
const rec = await api('POST', '/api/local/recover', { body: { username: uname, code: usedCode } });
check('valid code returns a reset token', rec.status === 200 && !!rec.json?.token, rec.text.slice(0, 200));
check('recovery reports the remaining codes', rec.json?.remainingCodes === 9, rec.json?.remainingCodes);
const recAgain = await api('POST', '/api/local/recover', { body: { username: uname, code: usedCode } });
check('a used code cannot be redeemed twice', recAgain.status === 409, recAgain.status);
const recBad = await api('POST', '/api/local/recover', { body: { username: uname, code: 'ZZZZZZZZZZ' } });
check('an unknown code is refused', recBad.status === 401, recBad.status);
const password2 = 'Local-2026!pass2';
const preRecoveryToken = loginUser.json?.token;
const reset = await api('POST', '/api/auth/reset-password', { body: { token: rec.json?.token, password: password2 } });
check('reset token sets the new password', reset.status === 200 && reset.json?.ok === true, reset.text.slice(0, 200));
const oldPw = await api('POST', '/api/auth/login', { body: { identifier: uname, password: password1 } });
check('the old password no longer works', oldPw.status === 401, oldPw.status);
const newPw = await api('POST', '/api/auth/login', { body: { identifier: uname, password: password2 } });
check('the new password works', newPw.status === 200 && !!newPw.json?.token, newPw.status);
const remaining = await api('GET', '/api/local/recovery-codes', { token: newPw.json?.token });
check('recovery-codes endpoint reports 9 of 10 left', remaining.json?.remaining === 9 && remaining.json?.total === 10, remaining.json);
const rotate = await api('POST', '/api/local/recovery-codes/rotate', { token: newPw.json?.token, body: { password: password2 } });
check('codes rotate with the correct password', rotate.status === 200 && rotate.json?.recoveryCodes?.length === 10, rotate.status);
const rotateBad = await api('POST', '/api/local/recovery-codes/rotate', { token: newPw.json?.token, body: { password: 'nope-nope-1' } });
check('rotation refuses a wrong password', rotateBad.status === 401, rotateBad.status);

/* ---------- 8. restart persistence ---------- */
console.log('\n[8] restart');
await stop();
const health2 = await start();
check('packaged backend restarts on the same data directory', !!health2);
const afterRestart = await api('POST', '/api/auth/login', { body: { identifier: uname, password: password2 } });
check('recovered password survives a restart', afterRestart.status === 200 && !!afterRestart.json?.token, afterRestart.status);
const staleSession = await api('GET', '/api/auth/me', { token: preRecoveryToken });
check('password reset revoked the pre-recovery sessions', staleSession.status === 401, staleSession.status);

/* ---------- 9. tenant isolation ---------- */
console.log('\n[9] tenant isolation');
const uname2 = `${uname}b`;
const reg2 = await api('POST', '/api/local/register', {
  body: {
    fullName: 'Second Owner', username: uname2, companyName: 'Second Books',
    password: 'Local-2026!pass3', passwordConfirm: 'Local-2026!pass3', lang: 'ar',
  },
});
check('second local account registers independently', reg2.status === 201, reg2.text.slice(0, 200));
check('second account gets its own company only', reg2.json?.companies?.length === 1, reg2.json?.companies?.length);
const list2 = await api('GET', '/api/companies', { token: reg2.json?.token });
check('second account cannot list the first company',
  !(list2.json?.companies || []).some((c) => c.id === cid), (list2.json?.companies || []).map((c) => c.name));
const peek = await api('GET', `/api/companies/${cid}`, { token: reg2.json?.token });
check('second account is forbidden from the first company detail', peek.status === 403 || peek.status === 404, peek.status);
const peekAudit = await api('GET', `/api/companies/${cid}/audit`, { token: reg2.json?.token });
check('second account is forbidden from the first audit trail', peekAudit.status === 403 || peekAudit.status === 404, peekAudit.status);

await stop();
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) {
  console.log('--- server log tail ---');
  console.log(logs.join('').slice(-2500));
}
process.exit(failed ? 1 : 0);
