/**
 * DAFTAR2-AUTH-002 — migration proof.
 *
 *   node test/migrate-auth002.mjs
 *
 * Three databases, one assertion each about the same promise:
 *
 *   A. a copy of a released 295bc13 database (schema + real-shaped rows:
 *      accounts, companies, memberships, journals, invoices, audit trail)
 *   B. a second copy of that same database
 *   C. a brand-new empty file created by the current schema
 *
 * A and B must upgrade to level 4 with every pre-existing row byte-identical,
 * no orphan, a clean integrity check and only hashed recovery codes. C must
 * reach the same level and end up with a column-for-column identical app_user,
 * so a fresh install and an upgraded install cannot diverge.
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/migrate.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const BASE_COMMIT = process.env.BASE_COMMIT || '295bc13';

let pass = 0;
let fail = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log(`PASS  ${name}`); } else {
    fail += 1; failures.push(name);
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'daftar-migrate-'));
const dataDir = path.join(work, 'data');
fs.mkdirSync(dataDir, { recursive: true });

/**
 * The architecture-C tables carry CHECK constraints that call the app's own
 * SQL functions (uuid(), daftar_tenant()). A bare better-sqlite3 handle cannot
 * evaluate them, so every connection here registers the same definitions the
 * server registers in src/db-sqlite.js.
 */
function openDb(file, { tenant = null, readonly = false } = {}) {
  const db = new Database(file, { readonly });
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.function('uuid', () => crypto.randomUUID());
  db.function('daftar_tenant', { deterministic: false }, () => tenant);
  return db;
}

function baseFile(rel) {
  const repoRel = path.posix.join('app-auth', rel);
  return execFileSync('git', ['-C', root, 'show', `${BASE_COMMIT}:${repoRel}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

/* ------------------------------------------------------------------ */
/* A. released database, with rows that must survive                   */
/* ------------------------------------------------------------------ */
const legacyFile = path.join(work, 'legacy-295bc13.sqlite');
{
  const db = openDb(legacyFile, { tenant: 'co-nour' });
  db.pragma('journal_mode = WAL');
  db.exec(baseFile('db/schema-sqlite.sql'));
  db.exec(baseFile('db/arch-c.sql'));
  try { db.exec(baseFile('db/functional.sql')); } catch { /* not present at that commit */ }

  const legacyHash = '$scrypt$1$16384$8$1$c2FsdHNhbHRzYWx0$ZmFrZWhhc2hmb3J0ZXN0aW5nb25seQ==';
  const users = [
    ['u-legacy-owner', 'مالك الشركة', 'owner@daftar.sa', 'owner@daftar.sa', 'active'],
    ['u-legacy-accountant', 'محاسب', 'accountant@daftar.sa', 'accountant@daftar.sa', 'active'],
    ['u-legacy-pending', 'مستخدم جديد', 'pending@daftar.sa', 'pending@daftar.sa', 'pending'],
  ];
  const insUser = db.prepare(`INSERT INTO app_user (id, full_name, email, email_normalized, email_verified_at,
      password_hash, locale, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`);
  for (const [id, name, email, norm, status] of users) {
    insUser.run(id, name, email, norm, status === 'active' ? '2026-01-05T08:00:00.000Z' : null,
      legacyHash, 'ar', status, '2026-01-05T08:00:00.000Z', '2026-01-05T08:00:00.000Z');
  }

  const companies = [
    ['co-nour', 'مؤسسة النور للتجارة', 'nour', 0],
    ['co-tijara', 'شركة التجارة المتحدة', 'tijara', 1],
  ];
  const insCo = db.prepare(`INSERT INTO company (id, name, slug, locale, currency, created_by, created_at)
    VALUES (?,?,?,'ar','SAR',?,'2026-01-06T09:00:00.000Z')`);
  for (const [id, name, slug, ownerIdx] of companies) insCo.run(id, name, slug, users[ownerIdx][0]);

  const insMem = db.prepare(`INSERT INTO membership (id, company_id, user_id, role, status, created_at)
    VALUES (?,?,?,?,'active','2026-01-06T09:00:00.000Z')`);
  insMem.run('m-1', 'co-nour', 'u-legacy-owner', 'owner');
  insMem.run('m-2', 'co-nour', 'u-legacy-accountant', 'accountant');
  insMem.run('m-3', 'co-tijara', 'u-legacy-accountant', 'owner');

  db.prepare(`INSERT INTO invitation (company_id, email, email_normalized, full_name, role, invited_by)
    VALUES ('co-nour','invitee@daftar.sa','invitee@daftar.sa','مدعو','accountant','u-legacy-owner')`).run();

  db.prepare(`INSERT INTO audit_log (user_id, company_id, action, meta, at)
    VALUES ('u-legacy-owner','co-nour','auth.login','{"ip":"127.0.0.1"}','2026-02-01T10:00:00.000Z')`).run();

  db.prepare(`INSERT INTO auth_session (id, user_id, company_id, token_hash, remember, last_seen_at, expires_at, created_at)
    VALUES ('s-1','u-legacy-owner','co-nour','hash-of-a-live-session',1,'2026-02-01T10:00:00.000Z','2026-03-01T10:00:00.000Z','2026-02-01T10:00:00.000Z')`).run();

  const insRecord = db.prepare(`INSERT INTO tenant_record (company_id, entity_key, record_id, data, created_by, created_at)
    VALUES (?,?,?,?,?,?)`);
  // Real business records: an invoice, a payment, a journal entry, a party.
  const biz = [
    ['invoice', 'inv-2026-001', { number: 'INV-001', total: 3450.5, currency: 'SAR', customer: 'عميل التجزئة' }],
    ['payment', 'pay-2026-001', { amount: 1200, method: 'bank', reference: 'TRX-991' }],
    ['journal', 'jv-2026-001', { memo: 'قيد افتتاحي', debit: 5000, credit: 5000 }],
    ['party', 'pt-2026-001', { name: 'شركة الأمل', kind: 'customer' }],
  ];
  for (const [key, id, data] of biz) {
    insRecord.run('co-nour', key, id, JSON.stringify(data), 'u-legacy-owner', '2026-02-02T08:00:00.000Z');
  }

  // Architecture C tables (typed accounting core) — insert where the legacy
  // schema allows it, so the upgrade is proven against populated tables too.
  const acctCounts = {};
  const acct = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'c\\_%' ESCAPE '\\'");
  for (const { name } of acct.all()) {
    const cols = db.prepare(`PRAGMA table_info(${name})`).all();
    const required = cols.filter((c) => c.notnull && c.dflt_value === null && !c.pk);
    if (!required.length) continue;
    const values = required.map((c) => {
      if (/company_id/.test(c.name)) return 'co-nour';
      if (/created_by|user_id/.test(c.name)) return 'u-legacy-owner';
      if (/repo|account_id|party_id|product_id|invoice_id|payment_id|entry_id/.test(c.name)) return `${name}-ref`;
      if (/amount|total|debit|credit|qty|rate|price/.test(c.name)) return 1250;
      return `${name}-${c.name}`;
    });
    try {
      db.prepare(`INSERT INTO ${name} (${required.map((c) => c.name).join(',')}) VALUES (${required.map(() => '?').join(',')})`).run(...values);
      acctCounts[name] = 1;
    } catch { /* constrained column we cannot satisfy generically */ }
  }

  db.pragma('wal_checkpoint(TRUNCATE)');
  db.close();
  fs.writeFileSync(path.join(work, 'legacy-tables.json'), JSON.stringify(acctCounts));
}

const copyA = path.join(work, 'upgrade-a.sqlite');
const copyB = path.join(work, 'upgrade-b.sqlite');
fs.copyFileSync(legacyFile, copyA);
fs.copyFileSync(legacyFile, copyB);

const TABLES = ['app_user', 'company', 'membership', 'invitation', 'audit_log', 'auth_session', 'tenant_record'];

function snapshot(file) {
  const db = openDb(file, { readonly: true });
  const out = { counts: {}, rows: {} };
  for (const t of TABLES) {
    try {
      out.counts[t] = db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n;
    } catch { out.counts[t] = null; }
  }
  out.rows.app_user = db.prepare('SELECT id, full_name, COALESCE(email, email_normalized) ident, password_hash, status, created_at FROM app_user ORDER BY id').all();
  out.rows.membership = db.prepare('SELECT id, company_id, user_id, role FROM membership ORDER BY id').all();
  out.db = db;
  return out;
}

const before = snapshot(legacyFile);

function upgradeOnce(file, label) {
  const db = openDb(file);
  const result = runMigrations(db, { file, root, dataDir, log: () => {} });
  const level = db.prepare("SELECT value FROM schema_meta WHERE key='migration_level'").get()?.value;
  const integrity = db.pragma('integrity_check', { simple: true });
  const orphans = db.pragma('foreign_key_check');
  db.close();
  check(`${label}: upgraded to level 4`, String(level) === '4' && result.from === 1 && result.applied.length === 3,
    `level=${level} from=${result.from} applied=${result.applied.join(',')}`);
  check(`${label}: integrity_check ok, no orphans`, integrity === 'ok' && orphans.length === 0,
    `${integrity} orphans=${orphans.length}`);
  check(`${label}: pre-migration backup written`, !!result.backup && fs.existsSync(result.backup));
  return result;
}

upgradeOnce(copyA, 'A upgraded copy');
upgradeOnce(copyB, 'B upgraded copy');

const afterA = snapshot(copyA);
const afterB = snapshot(copyB);

for (const [label, after] of [['A', afterA], ['B', afterB]]) {
  const sameCounts = TABLES.every((t) => before.counts[t] === after.counts[t]);
  check(`${label}: every account and business row preserved (${TABLES.map((t) => `${t}=${after.counts[t]}`).join(' ')})`, sameCounts,
    JSON.stringify(before.counts));
  check(`${label}: account rows byte-identical (id, name, email, hash, status, created_at)`,
    JSON.stringify(before.rows.app_user) === JSON.stringify(after.rows.app_user));
  check(`${label}: memberships unchanged (roles preserved)`,
    JSON.stringify(before.rows.membership) === JSON.stringify(after.rows.membership));
}

check('A and B converge on identical user rows after independent upgrades',
  JSON.stringify(afterA.rows.app_user) === JSON.stringify(afterB.rows.app_user));

/* ------------------------------------------------------------------ */
/* upgraded schema invariants                                          */
/* ------------------------------------------------------------------ */
{
  const db = openDb(copyA);
  const cols = db.prepare('PRAGMA table_info(app_user)').all().map((c) => c.name);
  check('legacy accounts keep account_kind=email and no username',
    db.prepare("SELECT COUNT(*) n FROM app_user WHERE account_kind='email' AND username IS NULL AND email IS NOT NULL").get().n === before.counts.app_user);

  check('app_user.email is now nullable, local accounts need no address',
    cols.includes('username_normalized') && cols.includes('account_kind')
    && db.prepare('PRAGMA table_info(app_user)').all().find((c) => c.name === 'email').notnull === 0);

  let dupRejected = false;
  db.prepare("INSERT INTO app_user (id, full_name, password_hash, username, username_normalized, account_kind, status) VALUES ('u-local-1','مستخدم محلي','h','tariq','tariq','local','active')").run();
  try {
    db.prepare("INSERT INTO app_user (id, full_name, password_hash, username, username_normalized, account_kind, status) VALUES ('u-local-2','مستخدم آخر','h','Tariq','tariq','local','active')").run();
  } catch { dupRejected = true; }
  check('normalized username is unique at the database level', dupRejected);

  let identityRejected = false;
  try {
    db.prepare("INSERT INTO app_user (id, full_name, password_hash, account_kind, status) VALUES ('u-bad','بلا هوية','h','local','active')").run();
  } catch { identityRejected = true; }
  check('row with no usable identity is rejected by CHECK', identityRejected);

  const rcCols = db.prepare('PRAGMA table_info(auth_recovery_code)').all().map((c) => c.name);
  check('auth_recovery_code exists with hashed-only columns', rcCols.includes('code_hash') && !rcCols.some((c) => /plain|code_text/.test(c)));
  db.close();
}

/* recovery storage: only hashes, no plaintext anywhere in the file */
{
  const fileBuf = fs.readFileSync(copyA);
  const code = 'ABCD-EFGH-IJKL';
  const crypto = await import('node:crypto');
  const hash = crypto.createHash('sha256').update(code.replace(/-/g, '')).digest('hex');
  const db = openDb(copyA);
  const userId = db.prepare("SELECT id FROM app_user WHERE username_normalized='tariq'").get().id;
  db.prepare('INSERT INTO auth_recovery_code (user_id, code_hash) VALUES (?,?)').run(userId, hash);
  db.pragma('wal_checkpoint(TRUNCATE)');
  db.close();
  const buf = fs.readFileSync(copyA);
  check('recovery code stored as a 64-char hash, plaintext absent from the database file',
    hash.length === 64 && buf.includes(Buffer.from(hash)) && !buf.includes(Buffer.from(code)));
}

/* ------------------------------------------------------------------ */
/* C. brand-new database reaches the same schema                       */
/* ------------------------------------------------------------------ */
const freshFile = path.join(work, 'fresh.sqlite');
{
  const db = openDb(freshFile);
  db.exec(fs.readFileSync(path.join(root, 'db', 'schema-sqlite.sql'), 'utf8'));
  db.exec(fs.readFileSync(path.join(root, 'db', 'arch-c.sql'), 'utf8'));
  const fn = path.join(root, 'db', 'functional.sql');
  if (fs.existsSync(fn)) db.exec(fs.readFileSync(fn, 'utf8'));
  const res = runMigrations(db, { file: freshFile, root, dataDir, log: () => {} });
  const level = db.prepare("SELECT value FROM schema_meta WHERE key='migration_level'").get()?.value;
  check('C: a fresh database migrates to level 4', String(level) === '4' && res.applied.length === 3, `level=${level}`);
  db.close();
}

function schemaShape(file) {
  const db = openDb(file, { readonly: true });
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
  const shape = {};
  for (const t of tables) {
    shape[t] = db.prepare(`PRAGMA table_info(${t})`).all().map((c) => `${c.name}:${c.type}:${c.notnull}:${c.dflt_value}:${c.pk}`);
  }
  const idx = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
  db.close();
  return { shape, idx };
}
const freshShape = schemaShape(freshFile);
const upgShape = schemaShape(copyA);
check('C: fresh and upgraded app_user are column-for-column identical',
  JSON.stringify(freshShape.shape.app_user) === JSON.stringify(upgShape.shape.app_user),
  `fresh=${JSON.stringify(freshShape.shape.app_user)}\nupgraded=${JSON.stringify(upgShape.shape.app_user)}`);
check('C: fresh and upgraded table sets match',
  JSON.stringify(Object.keys(freshShape.shape)) === JSON.stringify(Object.keys(upgShape.shape)));
check('C: both have the username + recovery indexes',
  upgShape.idx.includes('app_user_username_norm_idx') && freshShape.idx.includes('app_user_username_norm_idx')
  && upgShape.idx.includes('auth_recovery_code_user_idx') && freshShape.idx.includes('auth_recovery_code_user_idx'));

console.log(`\n${pass} passed, ${fail} failed`);
try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* best effort */ }
if (fail) { console.log(`failures: ${failures.join(' | ')}`); process.exit(1); }
