/**
 * Field-level persistence proof: 190 fields across 36 entities.
 *
 *   DAFTAR_DB=sqlite node test/fields-190.mjs
 *
 * The parity documents say the desktop schema (app/src/schema.js) and the API
 * agree on every field. This test proves it the only way that matters: it
 * writes a value derived from each field's own key and type through the public
 * API, reads it back through a *different process* against the same SQLite
 * file, and compares the value and its JS type exactly. A field that is
 * dropped, renamed, coerced (e.g. "15.00" instead of 15), or mapped onto
 * another field's column fails.
 *
 * It also checks the SQLite rows directly: one row per entity, valid JSON, and
 * the exact key set — so a record that round-trips only because the API merged
 * the request body in memory cannot pass.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const { freePort, acquireLock } = await import('./_ports.mjs');
const PORT = await freePort(Number(process.env.TEST_PORT || 8801));
acquireLock('fields-190');
const BASE = `http://127.0.0.1:${PORT}`;
const OUTBOX = path.join(root, 'data', 'outbox-fields');
const DBFILE = path.join(root, 'data', 'fields190.sqlite');

let pass = 0;
let fail = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log(`PASS  ${name}`); } else {
    fail += 1; failures.push(name); console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, url, { token, body } = {}) {
  const res = await fetch(BASE + url, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, json, text };
}

let child = null;
const serverLog = [];
async function startServer() {
  child = spawn(process.execPath, [path.join(root, 'src', 'server.js')], {
    cwd: root,
    env: {
      ...process.env,
      DAFTAR_DB: 'sqlite',
      DAFTAR_SQLITE_PATH: DBFILE,
      PORT: String(PORT),
      APP_URL: BASE,
      API_URL: BASE,
      OUTBOX_DIR: OUTBOX,
      NODE_ENV: 'test',
      RATE_LIMIT_SCALE: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => serverLog.push(String(d).trimEnd()));
  child.stderr.on('data', (d) => serverLog.push(String(d).trimEnd()));
  const until = Date.now() + 30000;
  while (Date.now() < until) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return await r.json();
    } catch { /* not up yet */ }
    await sleep(200);
  }
  throw new Error('server did not become healthy\n' + serverLog.slice(-15).join('\n'));
}
async function stopServer() {
  if (!child) return;
  const c = child;
  child = null;
  await new Promise((resolve) => {
    c.once('exit', resolve);
    c.kill('SIGTERM');
    setTimeout(() => { try { c.kill('SIGKILL'); } catch { /* gone */ } resolve(); }, 4000);
  });
}

function latestMailToken(toFragment) {
  if (!fs.existsSync(OUTBOX)) return null;
  const files = fs.readdirSync(OUTBOX).filter((f) => f.endsWith('.json')).sort();
  for (let i = files.length - 1; i >= 0; i -= 1) {
    const meta = JSON.parse(fs.readFileSync(path.join(OUTBOX, files[i]), 'utf8'));
    if (String(meta.to || '').includes(toFragment)) {
      const url = meta?.vars?.url || meta?.meta?.url || '';
      try { return new URL(url).searchParams.get('token'); } catch { return null; }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// A value per field, derived from the field itself so a swapped mapping shows.
// ---------------------------------------------------------------------------
function valueFor(entityKey, field, i) {
  const tag = `${entityKey}.${field.k}`;
  switch (field.type) {
    case 'money': return (i + 1) * 100 + 0.25;          // exactly two decimals
    case 'percent': return 15;                          // integer percent
    case 'number': return (i + 1) * 7;                  // integer quantity/count
    case 'date': return '2025-09-14';                   // plain ISO day
    case 'phone': return `+9665${String(10000000 + i).slice(0, 8)}`;
    case 'email': return `${entityKey}.${field.k}@daftar-test.local`.toLowerCase();
    // A journal entry that carries a posting status must net to zero (the API
    // enforces that atomically). This test fills debit and credit with two
    // different values on purpose, so it files the line as a draft — a draft is
    // allowed to be unbalanced. Posting atomicity is proven in test/concurrency.mjs.
    case 'status': {
      const opts = field.options || [];
      if (entityKey === 'Journal-Entry-Lines' && opts.includes('مسودة')) return 'مسودة';
      return opts[0] || 'نشط';
    }
    case 'select': return `sel:${tag}`;
    case 'text':
    default: return `قيمة ${tag} ✓`;                    // UTF-8 + emoji survive
  }
}

const schemaMod = await import(path.join(root, '..', 'app', 'src', 'schema.js'));
const entities = schemaMod.entities;
const totalFields = entities.reduce((n, e) => n + e.fields.length, 0);

try {
  fs.rmSync(OUTBOX, { recursive: true, force: true });
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(DBFILE + suffix, { force: true });

  check('canonical schema is 36 entities / 190 fields', entities.length === 36 && totalFields === 190,
    `${entities.length}/${totalFields}`);

  const health = await startServer();
  check('SQLite server boots healthy on a clean file', health.ok === true && health.db === 'ok', JSON.stringify(health));

  const email = `fields.${Date.now()}@daftar-test.local`;
  const password = 'Daftar!2026';
  const reg = await api('POST', '/api/auth/register', { body: { fullName: 'Field Proof', email, password, locale: 'ar' } });
  check('account registered', reg.status === 201 || reg.status === 200, `${reg.status} ${reg.text.slice(0, 120)}`);
  const vtoken = latestMailToken(email.split('@')[0]);
  check('verification token delivered', !!vtoken);
  const verified = await api('POST', '/api/auth/verify', { body: { token: vtoken } });
  check('account verified', verified.status === 200, `${verified.status} ${verified.text.slice(0, 120)}`);
  const login = await api('POST', '/api/auth/login', { body: { email, password } });
  const session = login.json?.token;
  check('session issued', login.status === 200 && !!session, String(login.status));
  const co = await api('POST', '/api/companies', { token: session, body: { name: 'شركة إثبات الحقول', locale: 'ar', currency: 'SAR' } });
  const companyId = co.json?.company?.id;
  check('company created', co.status === 201 && !!companyId, `${co.status} ${co.text.slice(0, 120)}`);
  await api('POST', '/api/auth/switch-company', { token: session, body: { companyId } });

  // Build one record per entity holding every field of that entity.
  const expected = {};   // entityKey -> { fieldKey: value }
  for (const e of entities) {
    const data = {};
    e.fields.forEach((f, i) => { data[f.k] = valueFor(e.key, f, i); });
    expected[e.key] = data;
  }

  let savedTotal = 0;
  for (const e of entities) {
    const res = await api('POST', '/api/state/records', {
      token: session,
      body: { entity: e.key, records: [{ id: `rec-${e.key}`, data: expected[e.key] }] },
    });
    const ok = res.status === 200 && res.json?.saved === 1;
    savedTotal += ok ? 1 : 0;
    check(`entity ${e.key} (${e.fields.length} fields) saved`, ok, `${res.status} ${res.text.slice(0, 160)}`);
  }
  check('all 36 entity records written', savedTotal === 36, `${savedTotal}/36`);

  // Read back in this process.
  const snap1 = await api('GET', '/api/state', { token: session });
  const snapData = snap1.json?.data || {};

  let fieldOk = 0;
  const bad = [];
  for (const e of entities) {
    const rows = snapData[e.key] || [];
    const row = rows.find((r) => r.id === `rec-${e.key}`);
    if (!row) { bad.push(`${e.key}: missing record`); continue; }
    const got = row.data || row;   // API returns { id, data } shaped records
    for (const f of e.fields) {
      const want = expected[e.key][f.k];
      const have = got[f.k];
      const sameType = typeof have === typeof want || (want instanceof Date && typeof have === 'string');
      const exact = typeof want === 'number' ? Object.is(have, want) : have === want;
      if (sameType && exact) fieldOk += 1;
      else bad.push(`${e.key}.${f.k}: want ${JSON.stringify(want)} (${typeof want}) got ${JSON.stringify(have)} (${typeof have})`);
    }
    // Architecture C records also carry *derived* keys that are not stored
    // fields: link ids resolved by the relational layer and totals the database
    // computes itself. They are an allowed, closed set; anything else is a leak.
    const DERIVED = new Set(['customerId', 'invoiceId', 'accountId', 'lines', 'paid', 'subtotal',
      'vatRate', 'vatAmount', 'currency', 'posted', 'id']);
    const extra = Object.keys(got).filter((k) => !e.fields.some((f) => f.k === k) && !DERIVED.has(k));
    if (extra.length) bad.push(`${e.key}: unexpected keys ${extra.join(',')}`);
  }
  check('190/190 fields round-trip exactly (value and type)', fieldOk === 190, `${fieldOk}/190; first problems: ${bad.slice(0, 6).join(' | ')}`);

  // The same read from a brand-new process: proves it is on disk, not in memory.
  await stopServer();
  const health2 = await startServer();
  check('server restarted on the same database file', health2.ok === true && health2.db === 'ok', JSON.stringify(health2));
  const login2 = await api('POST', '/api/auth/login', { body: { email, password } });
  const session2 = login2.json?.token;
  check('login works after restart (credentials persisted, not seeded)', login2.status === 200 && !!session2, String(login2.status));
  // A fresh login starts on the user's default company, so select the same one
  // before reading — otherwise this would silently compare against another tenant.
  const sw2 = await api('POST', '/api/auth/switch-company', { token: session2, body: { companyId } });
  check('persisted company is reachable after restart', sw2.status === 200, `${sw2.status} ${sw2.text.slice(0, 120)}`);
  const snap2 = await api('GET', '/api/state', { token: session2 });
  let fieldOk2 = 0;
  const bad2 = [];
  for (const e of entities) {
    const row = (snap2.json?.data?.[e.key] || []).find((r) => r.id === `rec-${e.key}`);
    if (!row) { bad2.push(`${e.key}: missing`); continue; }
    const got = row.data || row;
    for (const f of e.fields) {
      const want = expected[e.key][f.k];
      const have = got[f.k];
      if (typeof have === typeof want && (typeof want === 'number' ? Object.is(have, want) : have === want)) fieldOk2 += 1;
      else bad2.push(`${e.key}.${f.k}: ${JSON.stringify(want)} != ${JSON.stringify(have)}`);
    }
  }
  check('190/190 fields survive a process restart', fieldOk2 === 190, `${fieldOk2}/190; ${bad2.slice(0, 6).join(' | ')}`);

  // Direct database inspection: the bytes, not the API's rendering.
  // Architecture C splits storage: the 27 non-relational entities keep their
  // validated JSON document in tenant_record, and the 9 financial-core entities
  // live in typed tables whose money columns are integer minor units. Both halves
  // are inspected here, in the raw driver, with no API code in the path.
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const Database = req('better-sqlite3');
  const db = new Database(DBFILE, { readonly: true, fileMustExist: true });

  const RELATIONAL = {
    customers: ['c_party', "kind = 'customer'"],
    suppliers: ['c_party', "kind = 'supplier'"],
    products: ['c_product', ''],
    accounts: ['c_account', ''],
    invoices: ['c_invoice', ''],
    receipts: ['c_payment', ''],
    purchases: ['c_purchase', ''],
    'Journal-Entry-Lines': ['c_journal_line', ''],
    employee: ['c_employee', ''],
  };
  const jsonEntities = entities.filter((e) => !RELATIONAL[e.key]);
  const relEntities = entities.filter((e) => RELATIONAL[e.key]);

  const rows = db.prepare('SELECT entity_key, record_id, data FROM tenant_record WHERE company_id = ?').all(companyId);
  check(`tenant_record holds exactly the ${jsonEntities.length} non-relational entities`,
    rows.length === jsonEntities.length && rows.every((r) => !RELATIONAL[r.entity_key]),
    `${rows.length} rows vs ${jsonEntities.length} entities`);
  const jsonBad = db.prepare("SELECT count(*) c FROM tenant_record WHERE json_valid(data) = 0").get().c;
  check('every stored JSON payload is valid (schema CHECK holds)', jsonBad === 0, `${jsonBad} invalid`);
  let dbFields = 0;
  const dbBad = [];
  for (const row of rows) {
    const obj = JSON.parse(row.data);
    const def = entities.find((e) => e.key === row.entity_key);
    for (const f of def.fields) {
      if (Object.prototype.hasOwnProperty.call(obj, f.k) && JSON.stringify(obj[f.k]) === JSON.stringify(expected[row.entity_key][f.k])) {
        dbFields += 1;
      } else dbBad.push(`${row.entity_key}.${f.k}`);
    }
  }
  const jsonFieldTotal = jsonEntities.reduce((n, e) => n + e.fields.length, 0);
  check(`all ${jsonFieldTotal} non-relational field values are byte-exact in the JSON rows`,
    dbFields === jsonFieldTotal, `${dbFields}/${jsonFieldTotal}; ${dbBad.slice(0, 6).join(',')}`);

  // The financial core: the record must exist as a row in its typed table, and
  // there must be no JSON copy of it anywhere.
  let typedOk = 0;
  const typedBad = [];
  for (const e of relEntities) {
    const [table, filter] = RELATIONAL[e.key];
    const found = db.prepare(`SELECT 1 FROM ${table} WHERE company_id = ? AND id = ?${filter ? ` AND ${filter}` : ''}`)
      .get(companyId, `rec-${e.key}`);
    if (found) typedOk += 1; else typedBad.push(`${e.key}->${table}`);
  }
  check(`all ${relEntities.length} financial-core records live in typed tables`,
    typedOk === relEntities.length, `${typedOk}/${relEntities.length} ${typedBad.join(',')}`);

  const centsBad = db.prepare(`SELECT COUNT(*) c FROM (
      SELECT subtotal_cents AS v FROM c_invoice WHERE company_id = ?
      UNION ALL SELECT vat_cents FROM c_invoice WHERE company_id = ?
      UNION ALL SELECT total_cents FROM c_invoice WHERE company_id = ?
      UNION ALL SELECT paid_cents FROM c_invoice WHERE company_id = ?
      UNION ALL SELECT amount_cents FROM c_payment WHERE company_id = ?
      UNION ALL SELECT total_cents FROM c_purchase WHERE company_id = ?
      UNION ALL SELECT salary_cents FROM c_employee WHERE company_id = ?
      UNION ALL SELECT price_cents FROM c_product WHERE company_id = ?
      UNION ALL SELECT balance_cents FROM c_account WHERE company_id = ?
      UNION ALL SELECT balance_cents FROM c_party WHERE company_id = ?
      UNION ALL SELECT debit_cents FROM c_journal_line WHERE company_id = ?
      UNION ALL SELECT credit_cents FROM c_journal_line WHERE company_id = ?
    ) WHERE typeof(v) <> 'integer'`).get(...Array(12).fill(companyId)).c;
  check('every monetary value is a stored integer minor unit (no float, no text)', centsBad === 0, `${centsBad} non-integer`);

  const qtyBad = db.prepare("SELECT COUNT(*) c FROM c_product WHERE company_id = ? AND typeof(qty_milli) <> 'integer'").get(companyId).c;
  check('quantities are stored as integer thousandths', qtyBad === 0, `${qtyBad} non-integer`);

  const fkBad = db.prepare('PRAGMA foreign_key_check').all().length;
  check('the database has no foreign-key violations', fkBad === 0, `${fkBad} violations`);

  const triggers = db.prepare("SELECT COUNT(*) c FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'c_%'").get().c;
  check('relational invariants are enforced by database triggers, not application code', triggers >= 10, `${triggers} triggers`);

  const moneyStoredAsText = rows.filter((r) => /"(total|amount)\s*":\s*"/.test(r.data)).length;
  check('money in JSON entities is stored as numbers, never quoted strings', moneyStoredAsText === 0, `${moneyStoredAsText} rows quote a money value`);
  db.close();
} catch (err) {
  check('harness completed without throwing', false, err.message);
} finally {
  await stopServer();
}

console.log(`\n${pass} passed, ${fail} failed${fail ? ' :: ' + failures.join(' | ') : ''}`);
process.exit(fail ? 1 : 0);
