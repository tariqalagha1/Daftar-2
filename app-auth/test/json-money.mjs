/**
 * Money and quantity discipline on the JSON storage path.
 *
 *   DAFTAR_DB=sqlite node test/json-money.mjs
 *
 * The desktop app writes whole records through POST /api/state/records into a
 * JSON column. This test proves that path refuses amounts it cannot store
 * exactly instead of rounding them, and that what it accepts reads back
 * unchanged — the same guarantee the typed relational tables give.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const { freePort, acquireLock } = await import('./_ports.mjs');
const PORT = await freePort(Number(process.env.TEST_PORT || 8795));
acquireLock('json-money');
const BASE = `http://127.0.0.1:${PORT}`;
const OUTBOX = process.env.TEST_OUTBOX || path.join(root, 'data', 'outbox-money');
const DBFILE = process.env.DAFTAR_SQLITE_PATH || path.join(root, 'data', 'money.sqlite');

let pass = 0;
let fail = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log(`PASS  ${name}`); } else {
    fail += 1; failures.push(name); console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

async function api(method, url, { token, body } = {}) {
  const res = await fetch(BASE + url, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json, text };
}

function latestMail(toFragment) {
  if (!fs.existsSync(OUTBOX)) return null;
  const files = fs.readdirSync(OUTBOX).map((f) => path.join(OUTBOX, f))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  for (const f of files) {
    const raw = fs.readFileSync(f, 'utf8');
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch { /* html */ }
    if (raw.includes(toFragment)) return parsed || { html: raw };
  }
  return null;
}

function tokenFrom(url) {
  const m = /[?&]token=([A-Za-z0-9_-]{16,})/.exec(url || '');
  return m ? m[1] : null;
}

async function waitForHealth() {
  for (let i = 0; i < 80; i += 1) {
    try {
      const r = await api('GET', '/api/health');
      if (r.status === 200) return r.json;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('server did not become healthy');
}

fs.mkdirSync(path.dirname(DBFILE), { recursive: true });
for (const f of [DBFILE, `${DBFILE}-wal`, `${DBFILE}-shm`]) fs.rmSync(f, { force: true });
fs.rmSync(OUTBOX, { recursive: true, force: true });

const child = spawn(process.execPath, [path.join(root, 'src', 'server.js')], {
  cwd: root,
  env: { ...process.env, PORT: String(PORT), DAFTAR_DB: 'sqlite', DAFTAR_SQLITE_PATH: DBFILE, OUTBOX_DIR: OUTBOX },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
child.stdout.on('data', (d) => { serverLog += d; });
child.stderr.on('data', (d) => { serverLog += d; });

const email = `money${Date.now()}@daftar-test.local`;
const password = 'Money!2026';

try {
  const health = await waitForHealth();
  check('server boots on SQLite', health.ok === true && health.db === 'ok', JSON.stringify(health));

  await api('POST', '/api/auth/register', { body: { fullName: 'Money Tester', email, password, locale: 'en' } });
  const mail = latestMail(email.split('@')[0]);
  const verify = tokenFrom(mail?.vars?.url || mail?.meta?.url || '');
  const verified = await api('POST', '/api/auth/verify', { body: { token: verify } });
  check('account verified', verified.status === 200, `${verified.status} ${verified.text.slice(0, 120)}`);

  const login = await api('POST', '/api/auth/login', { body: { email, password } });
  const session = login.json?.token;
  check('login returns a session', !!session, login.text.slice(0, 140));

  const co = await api('POST', '/api/companies', { token: session, body: { name: 'Money Co', locale: 'en', currency: 'SAR' } });
  const companyId = co.json?.company?.id;
  const sw = await api('POST', '/api/auth/switch-company', { token: session, body: { companyId } });
  check('company ready', co.status === 201 && sw.status === 200, `${co.status}/${sw.status}`);

  /* ---- values that are exact and must be accepted -------------------- */
  const good = await api('POST', '/api/state/records', {
    token: session,
    body: {
      entity: 'invoices',
      records: [
        { id: 'ok-int', data: { number: 'A-1', total: 1150 } },
        { id: 'ok-str', data: { number: 'A-2', total: '0.25' } },
        { id: 'ok-neg', data: { number: 'A-3', total: -12.34 } },
        { id: 'ok-pad', data: { number: 'A-4', total: '1.500' } },
        { id: 'ok-max', data: { number: 'A-5', total: '999999999999.99' } },
        { id: 'ok-frac', data: { number: 'A-6', total: 0.1 } },
      ],
    },
  });
  check('exact amounts are accepted', good.status === 200 && good.json?.saved === 6, `${good.status} ${good.text.slice(0, 200)}`);

  /* ---- values that cannot be stored exactly must be refused ---------- */
  const cases = [
    ['3 decimal places', { total: 19.999 }],
    ['thousands separator', { total: '1,234.50' }],
    ['exponent notation', { total: '1e3' }],
    ['non-numeric text', { total: 'abc' }],
    ['object instead of amount', { total: { amount: 5 } }],
    ['float drift 0.1+0.2', { total: 0.1 + 0.2 }],
    ['above supported range', { total: '1000000000000.50' }],
    ['non-integer minor units', { total_cents: 1.5 }],
  ];
  for (const [label, data] of cases) {
    const r = await api('POST', '/api/state/records', {
      token: session,
      body: { entity: 'invoices', records: [{ id: `bad-${label.replace(/\W+/g, '-')}`, data: { number: 'B', ...data } }] },
    });
    const code = r.json?.error?.code;
    check(`rejects ${label}`, r.status === 422 && typeof code === 'string', `${r.status} ${r.text.slice(0, 140)}`);
  }

  const batch = await api('POST', '/api/state/records', {
    token: session,
    body: { entity: 'invoices', records: [
      { id: 'batch-good', data: { number: 'C-1', total: 10 } },
      { id: 'batch-bad', data: { number: 'C-2', total: 10.001 } },
    ] },
  });
  const snapshot = await api('GET', '/api/state', { token: session });
  const ids = (snapshot.json?.data?.invoices || []).map((r) => r.id);
  check('a rejected batch writes nothing (all-or-nothing)',
    batch.status === 422 && !ids.includes('batch-good') && !ids.includes('batch-bad'),
    `${batch.status} ids=${ids.join(',')}`);

  /* ---- what was accepted must read back unchanged -------------------- */
  const rows = Object.fromEntries((snapshot.json?.data?.invoices || []).map((r) => [r.id, r.data]));
  check('integer amount round-trips', rows['ok-int']?.total === 1150, JSON.stringify(rows['ok-int']));
  check('string amount round-trips exactly', rows['ok-str']?.total === 0.25, JSON.stringify(rows['ok-str']));
  check('negative amount round-trips', rows['ok-neg']?.total === -12.34, JSON.stringify(rows['ok-neg']));
  check('trailing zeros canonicalised, not rejected', rows['ok-pad']?.total === 1.5, JSON.stringify(rows['ok-pad']));
  check('largest supported amount survives storage', rows['ok-max']?.total === 999999999999.99, JSON.stringify(rows['ok-max']));
  check('single decimal amount keeps its cent', rows['ok-frac']?.total === 0.1, JSON.stringify(rows['ok-frac']));

  /* ---- fractional quantities ---------------------------------------- */
  const qty = await api('POST', '/api/state/records', {
    token: session,
    body: { entity: 'inventory', records: [
      { id: 'q-ok', data: { diff: 2.5 } },
      { id: 'q-ok3', data: { diff: '0.125' } },
      { id: 'q-bad', data: { diff: 2.5001 } },
    ] },
  });
  check('fractional quantity beyond thousandths is refused', qty.status === 422, `${qty.status} ${qty.text.slice(0, 140)}`);

  const qtyOk = await api('POST', '/api/state/records', {
    token: session,
    body: { entity: 'inventory', records: [
      { id: 'q-ok', data: { diff: 2.5 } },
      { id: 'q-ok3', data: { diff: '0.125' } },
    ] },
  });
  check('fractional quantities accepted', qtyOk.status === 200 && qtyOk.json?.saved === 2, `${qtyOk.status} ${qtyOk.text.slice(0, 140)}`);
  const snap2 = await api('GET', '/api/state', { token: session });
  const inv = Object.fromEntries((snap2.json?.data?.inventory || []).map((r) => [r.id, r.data]));
  check('half unit persists through JSON', inv['q-ok']?.diff === 2.5, JSON.stringify(inv['q-ok']));
  check('eighth unit persists through JSON', inv['q-ok3']?.diff === 0.125, JSON.stringify(inv['q-ok3']));

  /* ---- import quarantines instead of coercing ----------------------- */
  const imp = await api('POST', '/api/state/import', {
    token: session,
    body: { merge: true, data: {
      invoices: [
        { id: 'imp-ok', data: { number: 'D-1', total: 500.75 } },
        { id: 'imp-bad', data: { number: 'D-2', total: 500.755 } },
      ],
      inventory: [{ id: 'imp-qty', data: { diff: 1.5 } }],
    } },
  });
  check('import saves the good record', imp.status === 200 && imp.json?.imported === 2, `${imp.status} ${imp.text.slice(0, 200)}`);
  check('import quarantines the imprecise record by id',
    Array.isArray(imp.json?.quarantined) && imp.json.quarantined.length === 1 && imp.json.quarantined[0].id === 'imp-bad'
      && imp.json.quarantined[0].code === 'money_precision',
    JSON.stringify(imp.json?.quarantined));

  const snap3 = await api('GET', '/api/state', { token: session });
  const impIds = (snap3.json?.data?.invoices || []).map((r) => r.id);
  check('quarantined record is absent from storage', !impIds.includes('imp-bad'), impIds.join(','));

  /* ---- money never appears as a float artefact ---------------------- */
  const exported = await api('GET', '/api/state/export', { token: session });
  const body = exported.text;
  // Money carries at most two decimals; quantities at most three. Anything
  // longer is a float artefact, not a stored value.
  const moneyVals = (body.match(/"(total|subtotal|tax|amount|price|balance|cost|salary|debit|credit)":[^,}]+/g) || []).join(' ');
  const qtyVals = (body.match(/"(diff|qty|quantity)":[^,}]+/g) || []).join(' ');
  check('export contains no float artefacts in money fields',
    !/\d\.\d{3,}/.test(moneyVals) && !/e[+-]?\d/i.test(moneyVals),
    moneyVals.slice(0, 240));
  check('export quantities stay within thousandths',
    !/\d\.\d{4,}/.test(qtyVals),
    qtyVals.slice(0, 240));
} catch (err) {
  fail += 1; failures.push('harness');
  console.log(`FAIL  harness — ${err.message}`);
  if (serverLog) console.log(`--- server log ---\n${serverLog.slice(-2000)}`);
} finally {
  child.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 300));
  child.kill('SIGKILL');
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) { console.log(`failures: ${failures.join(' | ')}`); process.exit(1); }