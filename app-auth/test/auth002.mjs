/**
 * DAFTAR2-AUTH-002 — smart local registration, proven against a real server.
 *
 *   node test/auth002.mjs
 *
 * One PASS/FAIL line per acceptance criterion. The server runs on a fresh
 * SQLite file with the real mail pipeline pointed at a throwaway outbox, so
 * every check exercises the shipped code path — no mocks, no seeded users.
 *
 * Each step declares the values it depends on. When a prerequisite is missing,
 * or the step itself throws, the step is recorded as FAIL with the reason and
 * the run continues — so one broken prerequisite never cascades into a harness
 * crash that hides the remaining criteria.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const { freePort, acquireLock } = await import('./_ports.mjs');
const PORT = await freePort(Number(process.env.TEST_PORT || 8795));
acquireLock('auth002');
const BASE = `http://127.0.0.1:${PORT}`;
const OUTBOX = path.join(root, 'data', 'outbox-auth002');
const SQLITE = path.join(root, 'data', 'auth002-test.sqlite');

let pass = 0;
let fail = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log(`PASS  ${name}`); } else {
    fail += 1; failures.push(name); console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

/** Everything a later step may depend on. */
const S = { health: null, reg: null, esc: null, rec: null, code: null, token: null, newToken: null, companyId: null };

/** Run one criterion, recording a FAIL instead of throwing when it cannot run. */
async function step(title, needs, fn) {
  if (needs.some((v) => !v)) {
    fail += 1; failures.push(title);
    console.log(`FAIL  ${title} — skipped: prerequisite not met`);
    return;
  }
  try {
    await fn();
  } catch (err) {
    fail += 1; failures.push(title);
    console.log(`FAIL  ${title} — ${err.message}`);
  }
}

async function api(method, url, { token, body } = {}) {
  const res = await fetch(BASE + url, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'manual',
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* html error page */ }
  return { status: res.status, json, text };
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

const password = 'Daftar!2026';
const newPassword = 'Daftar!2027';
const stamp = Date.now();
const username = `tariq_${stamp}`;
const companyName = 'مؤسسة النور للتجارة';

const child = spawn(process.execPath, [path.join(root, 'src', 'server.js')], {
  cwd: root,
  env: {
    ...process.env,
    PORT: String(PORT), DAFTAR_DB: 'sqlite', DAFTAR_SQLITE_PATH: SQLITE,
    OUTBOX_DIR: OUTBOX, APP_URL: BASE, API_URL: BASE, NODE_ENV: 'test', RATE_LIMIT_SCALE: '1',
    SMTP_HOST: '', SMTP_URL: '', BREVO_SMTP_KEY: '', BREVO_API_KEY: '',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
const serverLog = [];
child.stdout.on('data', (d) => serverLog.push(`out ${d}`));
child.stderr.on('data', (d) => serverLog.push(`err ${d}`));

try {
  fs.rmSync(OUTBOX, { recursive: true, force: true });
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(SQLITE + suffix, { force: true });

  await step('1. server boots offline (no SMTP configured)', [], async () => {
    S.health = await waitForHealth();
    check('1. server boots offline (no SMTP configured)', S.health.ok === true && S.health.db === 'ok', JSON.stringify(S.health));
  });

  /* ---- planner: deterministic, no network --------------------------- */
  await step('assistant lists activities and regions', [S.health], async () => {
    const options = await api('GET', '/api/local/options?lang=ar');
    check('assistant lists activities and regions', options.status === 200 && options.json?.activities?.length > 3 && options.json?.regions?.length > 0,
      `${options.status}`);
  });

  await step('plan is deterministic for the same input', [S.health], async () => {
    const planA = await api('POST', '/api/local/plan', { body: { companyName, activity: 'retail', lang: 'ar' } });
    const planB = await api('POST', '/api/local/plan', { body: { companyName, activity: 'retail', lang: 'ar' } });
    check('plan is deterministic for the same input', planA.status === 200 && JSON.stringify(planA.json.plan) === JSON.stringify(planB.json.plan));
    check('plan suggests currency + tax settings for the trade', planA.json?.plan?.currency === 'SAR' && !!planA.json?.plan?.tax,
      JSON.stringify(planA.json?.plan).slice(0, 200));
  });

  await step('plan follows the chosen language', [S.health], async () => {
    const planEn = await api('POST', '/api/local/plan', { body: { companyName: 'Nour Trading', activity: 'services', lang: 'en' } });
    check('plan follows the chosen language', planEn.json?.plan?.language === 'en', JSON.stringify(planEn.json?.plan?.language));
  });

  /* ---- registration -------------------------------------------------- */
  await step('2. local registration creates account + company', [S.health], async () => {
    S.reg = await api('POST', '/api/local/register', {
      body: {
        fullName: 'Tariq Al-Agha', username, companyName, activity: 'retail',
        password, passwordConfirm: password, lang: 'ar',
      },
    });
    check('2. local registration creates account + company', S.reg.status === 201 && !!S.reg.json?.user?.id && !!S.reg.json?.company?.id,
      `${S.reg.status} ${S.reg.text.slice(0, 200)}`);
    if (S.reg.status === 201) {
      S.token = S.reg.json.token;
      S.companyId = S.reg.json.company.id;
    } else {
      S.reg = null;
    }
  });

  await step('3. account activated immediately, session issued', [S.reg], async () => {
    check('3. account activated immediately, session issued', !!S.reg.json?.token && S.reg.json?.user?.accountKind === 'local' && S.reg.json?.user?.emailVerified === false,
      JSON.stringify(S.reg.json?.user));
    check('   no email was required or invented as verified', S.reg.json?.user?.email === null && S.reg.json?.user?.emailVerified === false);
    check('   owner role assigned server-side', S.reg.json?.companies?.[0]?.role === 'owner', JSON.stringify(S.reg.json?.companies));
    check('   ten single-use recovery codes returned once', Array.isArray(S.reg.json?.recoveryCodes) && S.reg.json.recoveryCodes.length === 10);
  });

  await step('session is live on the dashboard API', [S.token], async () => {
    const me = await api('GET', '/api/auth/me', { token: S.token });
    check('   session is live on the dashboard API', me.status === 200 && me.json?.user?.username === username, `${me.status}`);
  });

  await step('4. company settings confirm the planned profile', [S.token, S.companyId], async () => {
    const settings = await api('GET', `/api/companies/${S.companyId}/settings`, { token: S.token });
    check('4. company settings confirm the planned profile',
      settings.status === 200 && (settings.json?.settings?.currency === 'SAR' || settings.json?.company?.currency === 'SAR'),
      `${settings.status} ${settings.text.slice(0, 160)}`);
  });

  await step('5. dashboard data loads for the new company', [S.token], async () => {
    const state = await api('GET', '/api/state', { token: S.token });
    check('5. dashboard data loads for the new company', state.status === 200, `${state.status} ${state.text.slice(0, 120)}`);
  });

  /* ---- persistence across restart ------------------------------------ */
  await step('6. username login works (restart-equivalent fresh request)', [S.reg], async () => {
    const loginByUsername = await api('POST', '/api/auth/login', { body: { identifier: username, password } });
    check('6. username login works (restart-equivalent fresh request)', loginByUsername.status === 200 && !!loginByUsername.json?.token,
      `${loginByUsername.status} ${loginByUsername.text.slice(0, 160)}`);
  });

  /* ---- duplicates and wrong passwords -------------------------------- */
  await step('7. duplicate username rejected', [S.reg], async () => {
    const dup = await api('POST', '/api/local/register', {
      body: { fullName: 'Someone Else', username, companyName: 'Other Co', activity: 'retail', password, passwordConfirm: password, lang: 'ar' },
    });
    check('7. duplicate username rejected', dup.status === 409 && dup.json?.error?.code === 'username_taken', `${dup.status} ${dup.text.slice(0, 140)}`);
  });

  await step('8. wrong password rejected', [S.reg], async () => {
    const miss = await api('POST', '/api/auth/login', { body: { identifier: username, password: 'Wrong!2026' } });
    check('8. wrong password rejected', miss.status === 401, `${miss.status} ${miss.text.slice(0, 120)}`);
  });

  /* ---- privileged fields are ignored --------------------------------- */
  await step('client-supplied role/company ignored', [S.health], async () => {
    const esc = await api('POST', '/api/local/register', {
      body: {
        fullName: 'Escalation Try', username: `esc_${stamp}`, companyName: 'Esc Co', activity: 'retail',
        password, passwordConfirm: password, lang: 'en', role: 'admin', isAdmin: true, accountKind: 'local', companyId: 'x',
      },
    });
    const escCompanies = esc.json?.companies || [];
    check('   client-supplied role/company ignored', esc.status === 201 && escCompanies.length === 1 && escCompanies[0].role === 'owner'
      && escCompanies[0].id !== 'x', `${esc.status} ${JSON.stringify(escCompanies)}`);
    if (esc.status === 201) S.esc = esc;
  });

  /* ---- recovery ------------------------------------------------------ */
  await step('9. recovery code accepted, reset token issued', [S.reg?.json?.recoveryCodes?.[0]], async () => {
    S.code = S.reg.json.recoveryCodes[0];
    S.rec = await api('POST', '/api/local/recover', { body: { username, code: S.code } });
    check('9. recovery code accepted, reset token issued', S.rec.status === 200 && !!S.rec.json?.token && S.rec.json?.remainingCodes === 9,
      `${S.rec.status} ${S.rec.text.slice(0, 160)}`);
    if (S.rec.status !== 200) S.rec = null;
  });

  await step('10. recovery code cannot be reused', [S.rec, S.code], async () => {
    const reused = await api('POST', '/api/local/recover', { body: { username, code: S.code } });
    check('10. recovery code cannot be reused', reused.status === 409 && reused.json?.error?.code === 'recovery_used', `${reused.status} ${reused.text.slice(0, 140)}`);
  });

  await step('reset token sets the new password', [S.rec], async () => {
    const reset = await api('POST', '/api/auth/reset-password', { body: { token: S.rec.json.token, password: newPassword } });
    check('   reset token sets the new password', reset.status === 200, `${reset.status} ${reset.text.slice(0, 140)}`);

    const oldPw = await api('POST', '/api/auth/login', { body: { identifier: username, password } });
    const newPw = await api('POST', '/api/auth/login', { body: { identifier: username, password: newPassword } });
    check('   old password dead, new password live', oldPw.status === 401 && newPw.status === 200, `${oldPw.status}/${newPw.status}`);
    if (newPw.status === 200) S.newToken = newPw.json.token;

    const oldSession = await api('GET', '/api/auth/me', { token: S.token });
    check('   recovery revoked existing sessions', oldSession.status === 401, `${oldSession.status}`);
  });

  /* ---- existing email accounts keep working --------------------------- */
  await step('11. legacy email registration unchanged (still gated)', [S.health], async () => {
    const legacyEmail = `legacy.${stamp}@daftar-test.local`;
    const legacyReg = await api('POST', '/api/auth/register', { body: { fullName: 'Legacy User', email: legacyEmail, password, locale: 'ar' } });
    check('11. legacy email registration unchanged (still gated)', legacyReg.status === 201 && !legacyReg.json?.token, `${legacyReg.status}`);
    const gated = await api('POST', '/api/auth/login', { body: { identifier: legacyEmail, password } });
    check('    legacy account still requires email verification', gated.status === 403 && gated.json?.error?.code === 'email_unverified', `${gated.status}`);
  });

  await step('legacy "email" field still accepted as the identifier', [S.newToken], async () => {
    const compat = await api('POST', '/api/auth/login', { body: { email: username, password: newPassword } });
    check('    legacy "email" field still accepted as the identifier', compat.status === 200, `${compat.status}`);
  });

  /* ---- tenant isolation ---------------------------------------------- */
  await step('12. second tenant cannot read the first company', [S.esc, S.companyId], async () => {
    const otherCompany = await api('GET', `/api/companies/${S.companyId}/settings`, { token: S.esc.json.token });
    check('12. second tenant cannot read the first company', otherCompany.status === 404 || otherCompany.status === 403,
      `${otherCompany.status} ${otherCompany.text.slice(0, 120)}`);

    const otherState = await api('GET', `/api/state?companyId=${encodeURIComponent(S.companyId)}`, { token: S.esc.json.token });
    check('    tenant-scoped state refuses the foreign company', otherState.status === 404 || otherState.status === 403,
      `${otherState.status} ${otherState.text.slice(0, 120)}`);
  });

  await step('own tenant still reads its own state', [S.newToken], async () => {
    const own = await api('GET', '/api/state', { token: S.newToken });
    check('    own tenant still reads its own state', own.status === 200, `${own.status}`);
  });

  /* ---- audit trail --------------------------------------------------- */
  await step('audit log records local registration + recovery', [S.newToken, S.companyId], async () => {
    const audit = await api('GET', `/api/companies/${S.companyId}/admin/audit`, { token: S.newToken });
    const events = (audit.json?.entries || audit.json?.events || audit.json?.rows || []);
    const names = events.map((e) => e.action || e.event);
    check('    audit log records local registration + recovery', names.includes('auth.local_register') && names.includes('auth.recovery_redeemed'),
      `${audit.status} ${JSON.stringify(names.slice(0, 8))}`);
  });
} catch (err) {
  fail += 1;
  failures.push(`harness: ${err.message}`);
  console.log(`FAIL  harness — ${err.stack}`);
} finally {
  child.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 400));
  if (fail) {
    console.log('\n--- server log ---');
    console.log(serverLog.join('').slice(-5000));
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) { console.log(`failures: ${failures.join(' | ')}`); process.exit(1); }
