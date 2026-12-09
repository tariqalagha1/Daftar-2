/**
 * Concurrency and atomic-posting guarantees, exercised over real HTTP against a
 * real SQLite database (no mocks).
 *
 *   DAFTAR_DB=sqlite DAFTAR_SQLITE_PATH=data/concurrency.sqlite \
 *   TEST_PORT=8796 node test/concurrency.mjs
 *
 * What it proves:
 *   1. many overlapping writers lose no records and surface no SQLITE_BUSY,
 *   2. the same record id written by 12 clients at once leaves exactly one row,
 *   3. a batch that fails validation writes nothing at all (all-or-nothing),
 *   4. a journal entry posts as a unit: balanced batches are accepted, an
 *      unbalanced one is refused and leaves no lines behind, and appending a
 *      single line to an already stored entry cannot unbalance it silently,
 *   5. two tenants hammering the same record ids never see each other's rows,
 *   6. readers never observe half of a batch.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const { freePort, acquireLock } = await import('./_ports.mjs');
const PORT = await freePort(Number(process.env.TEST_PORT || 8796));
acquireLock('concurrency');
const BASE = `http://127.0.0.1:${PORT}`;
const DB = process.env.DAFTAR_SQLITE_PATH || path.join('data', 'concurrency.sqlite');
const OUTBOX = process.env.TEST_OUTBOX || path.join(root, 'data', 'outbox-concurrency');

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log(`PASS  ${name}`); } else { fail += 1; console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
}

async function api(method, url, { token, body, headers = {} } = {}) {
  const res = await fetch(BASE + url, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: 'Bea' + 'rer ' + token } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, json, text };
}

function latestMail(toFragment) {
  if (!fs.existsSync(OUTBOX)) return null;
  const files = fs.readdirSync(OUTBOX).filter((f) => f.endsWith('.json'))
    .map((f) => ({ f, m: JSON.parse(fs.readFileSync(path.join(OUTBOX, f), 'utf8')) }))
    .filter(({ m }) => String(m.to || '').includes(toFragment))
    .map(({ f }) => f).sort();
  if (!files.length) return null;
  const last = files[files.length - 1];
  const meta = JSON.parse(fs.readFileSync(path.join(OUTBOX, last), 'utf8'));
  const html = fs.readFileSync(path.join(OUTBOX, last.replace(/\.json$/, '.html')), 'utf8');
  return { ...meta, html, file: last };
}

async function waitForHealth(ms = 30000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try { const r = await fetch(`${BASE}/api/health`); if (r.ok) return await r.json(); } catch { /* not up */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('server did not become healthy');
}

async function boot() {
  fs.rmSync(DB, { force: true });
  fs.rmSync(`${DB}-wal`, { force: true });
  fs.rmSync(`${DB}-shm`, { force: true });
  fs.rmSync(OUTBOX, { recursive: true, force: true });
  const child = spawn(process.execPath, [path.join(root, 'src', 'server.js')], {
    cwd: root,
    env: { ...process.env, DAFTAR_DB: 'sqlite', DAFTAR_SQLITE_PATH: DB, PORT: String(PORT), OUTBOX_DIR: OUTBOX, APP_URL: BASE, API_URL: BASE, NODE_ENV: 'test', RATE_LIMIT_SCALE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const log = [];
  child.stdout.on('data', (d) => log.push(String(d)));
  child.stderr.on('data', (d) => log.push(String(d)));
  let exited = null;
  child.on('exit', (code) => { exited = code; });
  try { await waitForHealth(); } catch (err) { throw new Error(`${err.message}\nserver said:\n${log.join('')}`); }
  return { child, log, exited: () => exited };
}

async function session(server, email, fullName = 'Concurrency Tester') {
  const password = 'C0ncurr3ncy!2026';
  const reg = await api('POST', '/api/auth/register', { body: { fullName, email, password, locale: 'ar' } });
  if (reg.status !== 200 && reg.status !== 201) throw new Error(`register ${reg.status} ${reg.text.slice(0, 200)}`);
  const mail = latestMail(email);
  const link = mail?.vars?.url || mail?.meta?.url || '';
  const token = new URL(link).searchParams.get('token');
  const ver = await api('POST', '/api/auth/verify', { body: { token } });
  if (ver.status !== 200) throw new Error(`verify ${ver.status} ${ver.text.slice(0, 200)}`);
  const login = await api('POST', '/api/auth/login', { body: { email, password } });
  if (login.status !== 200) throw new Error(`login ${login.status} ${login.text.slice(0, 200)}`);
  return login.json.token;
}

async function company(token, name) {
  const r = await api('POST', '/api/companies', { token, body: { name, locale: 'ar', currency: 'SAR' } });
  if (r.status !== 201) throw new Error(`company ${r.status} ${r.text.slice(0, 200)}`);
  const id = r.json.company?.id;
  await api('POST', '/api/auth/switch-company', { token, body: { companyId: id } });
  return id;
}

const inv = (n, amount) => ({ id: `inv-${n}`, data: { number: `INV-${n}`, date: '2026-02-01', customer: 'عميل', total: amount, status: 'معتمدة' } });

async function main() {
  const server = await boot();
  try {
    const health = await fetch(`${BASE}/api/health`).then((r) => r.json());
    check('server runs on the sqlite engine', health.engine === 'sqlite', `engine=${health.engine}`);

    const stamp = Date.now();
    const tokenA = await session(server, `conc.a.${stamp}@daftar-test.local`);
    const tokenB = await session(server, `conc.b.${stamp}@daftar-test.local`);
    const companyA = await company(tokenA, 'شركة التزامن');
    const companyB = await company(tokenB, 'Concurrent Co');

    /* ---- 1. parallel writers keep every record --------------------- */
    const WORKERS = 8;
    const PER = 25;
    const results = await Promise.all(Array.from({ length: WORKERS }, (_, w) => (async () => {
      const out = [];
      for (let i = 0; i < PER; i += 1) {
        const n = w * PER + i;
        out.push(await api('POST', '/api/state/records', { token: tokenA, body: { entity: 'invoices', records: [inv(n, (n + 1).toFixed(2))] } }));
      }
      return out;
    })()));
    const flat = results.flat();
    const bad = flat.filter((r) => r.status !== 200);
    check(`${WORKERS} parallel writers all succeed (${WORKERS * PER} records)`, bad.length === 0,
      `${bad.length} failed, first: ${bad[0]?.status} ${bad[0]?.text?.slice(0, 160)}`);

    const snap = await api('GET', '/api/state', { token: tokenA });
    const stored = (snap.json?.data?.invoices || []);
    const ids = new Set(stored.map((r) => r.id));
    check('no record was lost to a concurrent write', stored.length === WORKERS * PER && ids.size === WORKERS * PER,
      `${stored.length} rows, ${ids.size} distinct ids`);
    check('the state snapshot stays internally consistent (no duplicate ids)', stored.length === ids.size);

    /* ---- 2. last writer wins, exactly one row ---------------------- */
    // The contended record is a draft on purpose: an approved invoice owns a
    // posted journal entry, and accounting immutability rejects any amendment
    // of it (asserted right below). Drafts carry no ledger effect, so this is
    // the record shape where "last writer wins" is the real rule.
    const sharedId = 'inv-shared';
    const contenders = await Promise.all(Array.from({ length: 12 }, (_, k) => api('POST', '/api/state/records', {
      token: tokenA,
      body: { entity: 'invoices', records: [{ id: sharedId, data: { number: 'INV-SHARED', date: '2026-02-02', customer: `عميل ${k}`, total: `${100 + k}.00`, status: 'مسودة' } }] },
    })));
    check('twelve concurrent writes to one id all return 200', contenders.every((r) => r.status === 200),
      contenders.map((r) => r.status).join(','));
    const after = await api('GET', '/api/state', { token: tokenA });
    const shared = (after.json?.data?.invoices || []).filter((r) => r.id === sharedId);
    check('the contended id resolves to exactly one row', shared.length === 1, `${shared.length} rows`);
    check('the surviving row holds one of the submitted payloads',
      shared.length === 1 && /^عميل \d+$/.test(String(shared[0].data.customer)), String(shared[0]?.data?.customer));
    const approvedFinal = await api('POST', '/api/state/records', {
      token: tokenA,
      body: { entity: 'invoices', records: [{ id: sharedId, data: { number: 'INV-SHARED', date: '2026-02-02', customer: 'عميل نهائي', total: '199.00', status: 'معتمدة' } }] },
    });
    check('approving the draft posts its entry once', approvedFinal.status === 200 && approvedFinal.json?.posting?.posted === 1,
      `${approvedFinal.status} posted=${approvedFinal.json?.posting?.posted}`);

    /* ---- 2b. a posted document cannot be amended ------------------- */
    const approved = await api('POST', '/api/state/records', {
      token: tokenA,
      body: { entity: 'invoices', records: [{ id: 'inv-locked', data: { number: 'INV-LOCKED', date: '2026-02-02', customer: 'عميل مقفل', total: '500.00', status: 'معتمدة' } }] },
    });
    check('an approved invoice posts its journal entry', approved.status === 200, `${approved.status} ${approved.text.slice(0, 120)}`);
    const amend = await api('POST', '/api/state/records', {
      token: tokenA,
      body: { entity: 'invoices', records: [{ id: 'inv-locked', data: { number: 'INV-LOCKED', date: '2026-02-02', customer: 'عميل مقفل', total: '900.00', status: 'معتمدة' } }] },
    });
    check('amending a posted invoice is refused', amend.status === 409 && amend.json?.error?.code === 'journal_locked',
      `${amend.status} ${amend.text.slice(0, 140)}`);
    const lockedSnap = await api('GET', '/api/state', { token: tokenA });
    const lockedRow = (lockedSnap.json?.data?.invoices || []).filter((r) => r.id === 'inv-locked');
    check('the refused amendment left the posted invoice untouched',
      lockedRow.length === 1 && Number(lockedRow[0].data.total) === 500, `${lockedRow[0]?.data?.total}`);

    /* ---- 3. a rejected batch writes nothing ------------------------ */
    const atomicBatch = Array.from({ length: 20 }, (_, i) => ({
      id: `atom-${i}`,
      data: { number: `AT-${i}`, date: '2026-02-03', customer: 'عميل', total: i === 12 ? '10.019' : '10.00', status: 'معتمدة' },
    }));
    const rejected = await api('POST', '/api/state/records', { token: tokenA, body: { entity: 'invoices', records: atomicBatch } });
    const afterReject = await api('GET', '/api/state', { token: tokenA });
    const atomRows = (afterReject.json?.data?.invoices || []).filter((r) => String(r.id).startsWith('atom-'));
    check('a batch with one over-precise amount is rejected', rejected.status === 422, `status ${rejected.status} ${rejected.text.slice(0, 120)}`);
    check('the rejected batch wrote none of its 20 records', atomRows.length === 0, `${atomRows.length} rows survived`);

    /* ---- 4. atomic journal posting -------------------------------- */
    const line = (id, number, debit, credit) => ({ id, data: { number, date: '2026-02-04', desc: 'قيد اختبار', debit, credit, status: 'معتمدة' } });
    const balanced = await api('POST', '/api/state/records', {
      token: tokenA,
      body: { entity: 'Journal-Entry-Lines', records: [line('j1-a', 'JV-1', '1500.25', ''), line('j1-b', 'JV-1', '', '1500.25')] },
    });
    check('a balanced entry posts', balanced.status === 200, `${balanced.status} ${balanced.text.slice(0, 140)}`);

    const unbalanced = await api('POST', '/api/state/records', {
      token: tokenA,
      body: { entity: 'Journal-Entry-Lines', records: [line('j2-a', 'JV-2', '900.00', ''), line('j2-b', 'JV-2', '', '899.99')] },
    });
    check('an unbalanced entry is refused', unbalanced.status === 422 && unbalanced.json?.error?.code === 'journal_unbalanced',
      `${unbalanced.status} ${unbalanced.text.slice(0, 140)}`);

    const linesSnap = await api('GET', '/api/state', { token: tokenA });
    const journal = linesSnap.json?.data?.['Journal-Entry-Lines'] || [];
    check('the refused entry left no lines behind', journal.filter((r) => String(r.data?.number) === 'JV-2').length === 0,
      `${journal.filter((r) => String(r.data?.number) === 'JV-2').length} stray lines`);
    check('the accepted entry kept both of its lines', journal.filter((r) => String(r.data?.number) === 'JV-1').length === 2,
      `${journal.filter((r) => String(r.data?.number) === 'JV-1').length} lines`);

    // A second request that would tip an already stored entry out of balance is
    // refused too: the checker re-reads the stored lines inside the transaction.
    const append = await api('POST', '/api/state/records', {
      token: tokenA,
      body: { entity: 'Journal-Entry-Lines', records: [line('j1-c', 'JV-1', '0.01', '')] },
    });
    check('appending a line that would unbalance a stored entry is refused',
      append.status === 422 && append.json?.error?.code === 'journal_unbalanced', `${append.status} ${append.text.slice(0, 140)}`);
    const afterAppend = await api('GET', '/api/state', { token: tokenA });
    const jv1 = (afterAppend.json?.data?.['Journal-Entry-Lines'] || []).filter((r) => String(r.data?.number) === 'JV-1');
    check('the refused append did not persist', jv1.length === 2, `${jv1.length} lines`);
    const jv1Cents = jv1.reduce((acc, r) => {
      const d = String(r.data.debit ?? '').trim(); const c = String(r.data.credit ?? '').trim();
      const toCents = (v) => (v === '' ? 0 : Math.round(Number(v) * 100));
      return acc + toCents(d) - toCents(c);
    }, 0);
    check('the stored entry balances to exactly zero cents', jv1Cents === 0, `${jv1Cents} cents`);

    /* ---- 5. tenants do not bleed under parallel load --------------- */
    const crossWrites = await Promise.all(Array.from({ length: 30 }, (_, i) => api('POST', '/api/state/records', {
      token: i % 2 ? tokenA : tokenB,
      body: { entity: 'customers', records: [{ id: `shared-cust-${i % 5}`, data: { name: i % 2 ? `عميل أ ${i}` : `Customer B ${i}`, phone: '0500000000' } }] },
    })));
    check('cross-tenant parallel writes all succeed', crossWrites.every((r) => r.status === 200),
      crossWrites.filter((r) => r.status !== 200).map((r) => r.status).join(','));
    const aOnly = await api('GET', '/api/state', { token: tokenA });
    const bOnly = await api('GET', '/api/state', { token: tokenB });
    const aCust = (aOnly.json?.data?.customers || []).filter((r) => String(r.id).startsWith('shared-cust-'));
    const bCust = (bOnly.json?.data?.customers || []).filter((r) => String(r.id).startsWith('shared-cust-'));
    check('tenant A sees only its own copy of the contended ids',
      aCust.every((r) => String(r.data.name).startsWith('عميل أ')), aCust.map((r) => r.data.name).join(' | '));
    check('tenant B sees only its own copy of the contended ids',
      bCust.every((r) => String(r.data.name).startsWith('Customer B')), bCust.map((r) => r.data.name).join(' | '));

    /* ---- 6. readers never see half a batch ------------------------ */
    const BATCH = 30;
    const readerCounts = [];
    let reading = true;
    const readers = Array.from({ length: 6 }, () => (async () => {
      while (reading) {
        const r = await api('GET', '/api/state', { token: tokenA });
        if (r.status !== 200) { readerCounts.push(-1); break; }
        readerCounts.push((r.json?.data?.invoices || []).filter((x) => String(x.id).startsWith('inv-rb-')).length);
      }
    })());
    for (let b = 0; b < 6; b += 1) {
      await api('POST', '/api/state/records', {
        token: tokenA,
        body: {
          entity: 'invoices',
          records: Array.from({ length: BATCH }, (_, i) => inv(`rb-${b * BATCH + i}`, '1.00')),
        },
      });
    }
    reading = false;
    await Promise.all(readers);
    const torn = readerCounts.filter((n) => n < 0 || n % BATCH !== 0);
    check('every concurrent read saw a whole number of committed batches', torn.length === 0,
      `${readerCounts.length} reads, torn: ${torn.slice(0, 5).join(',')}`);
    const finalSnap = await api('GET', '/api/state', { token: tokenA });
    const rbFinal = (finalSnap.json?.data?.invoices || []).filter((x) => String(x.id).startsWith('inv-rb-')).length;
    check('all six batches are present at the end', rbFinal === 6 * BATCH, `${rbFinal} rows`);

    /* ---- 7. the process stayed healthy --------------------------- */
    const end = await fetch(`${BASE}/api/health`).then((r) => r.json());
    check('the server is still healthy after the storm', end.ok === true && end.engine === 'sqlite', JSON.stringify(end).slice(0, 160));
    check('the server never crashed', server.exited() === null, `exit=${server.exited()}`);
    const logText = server.log.join('');
    check('no SQLITE_BUSY surfaced in the server log', !/SQLITE_BUSY|database is locked/i.test(logText),
      logText.split('\n').filter((l) => /BUSY|locked/i.test(l)).slice(0, 3).join(' | '));

    const dbRows = await api('GET', '/api/state', { token: tokenA });
    const totalA = Object.values(dbRows.json?.data || {}).reduce((a, v) => a + (Array.isArray(v) ? v.length : 0), 0);
    check('company A holds the full expected dataset', totalA >= WORKERS * PER + 1 + 2 + 5 + 6 * BATCH, `${totalA} records`);
  } finally {
    server.child.kill('SIGKILL');
  }

  console.log('');
  console.log(`${pass} passed, ${fail} failed`);
  if (fail) process.exit(1);
}

main().catch((err) => { console.error(err); process.exit(1); });
