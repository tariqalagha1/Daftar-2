// Proves the M01-02 upgrades run against an EXISTING pre-M01-02 database, not
// only against a fresh one: builds a level-1 data file from the original
// schema, writes real rows into it, then applies the migrations exactly the way
// the app does at start-up and checks that
//   * the level stamp advances from the pre-M01-02 level to the LATEST level
//     (M01-02's 0002/0003 first, then any later migrations in order),
//   * every pre-existing row survives byte-for-byte,
//   * the new columns exist and their defaults backfill existing companies,
//   * a pre-migration backup was written before any change,
//   * a second start is a no-op (migrations are idempotent).
//
//   node test/migration-from-pre.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/migrate.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// The current migration set may have grown past M01-02 (e.g. 0004 auth002).
// The guarantees this test proves are that the M01-02 upgrades still apply to
// an existing pre-M01-02 file in order and that the file ends at the CURRENT
// latest level, with all later migrations applying on top.
const MIGRATION_FILES = fs.readdirSync(path.join(root, 'db', 'migrations')).filter((f) => f.endsWith('.sql')).sort();
const LATEST_LEVEL = Math.max(...MIGRATION_FILES.map((f) => Number(f.slice(0, 4))));
let pass = 0;
let fail = 0;
function ok(cond, label, extra = '') {
  if (cond) { pass += 1; console.log('PASS', label); }
  else { fail += 1; console.log('FAIL', label, extra); }
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'daftar2-pre-'));
const file = path.join(dataDir, 'daftar.db');

// --- 1. a database as it looked before M01-02 -------------------------------
const db = new Database(file);
db.pragma('journal_mode = WAL');
// The driver registers this per connection (src/db-sqlite.js:149); the trigger
// bodies in the schema call it, so a bare connection needs the same stub.
db.function('daftar_tenant', { deterministic: false }, () => null);
for (const f of ['schema-sqlite.sql', 'arch-c.sql', 'functional.sql']) {
  db.exec(fs.readFileSync(path.join(root, 'db', f), 'utf8'));
}
db.prepare(
  "INSERT INTO app_user (id, full_name, email, email_normalized, password_hash, status) VALUES ('u1','Tariq Owner','t@example.test','t@example.test','x','active')",
).run();
db.prepare("INSERT INTO company (id, name, created_by) VALUES ('c1','Daftar Before','u1')").run();
db.prepare("INSERT INTO membership (id, company_id, user_id, role) VALUES ('m1','c1','u1','owner')").run();

// One posted-looking financial row, to prove the upgrade never touches it.
const invoices = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'c_invoice%'").all().map((r) => r.name);
if (invoices.includes('c_invoice')) {
  const cols = db.prepare('PRAGMA table_info(c_invoice)').all().map((c) => c.name);
  const need = ['id', 'company_id', 'number', 'status', 'vat_rate_ppm', 'total_cents'];
  if (need.every((c) => cols.includes(c))) {
    db.prepare(
      "INSERT INTO c_invoice (id, company_id, number, status, vat_rate_ppm, subtotal_cents, vat_cents, total_cents) VALUES ('inv1','c1','INV-1','posted',150000,10000,1500,11500)",
    ).run();
  }
}
const beforeUser = db.prepare('SELECT * FROM app_user WHERE id = ?').get('u1');
const beforeCompany = db.prepare('SELECT * FROM company WHERE id = ?').get('c1');
const beforeInvoice = invoices.includes('c_invoice') ? db.prepare("SELECT * FROM c_invoice WHERE id='inv1'").get() : null;
const beforeLevel = db.prepare("SELECT value FROM schema_meta WHERE key='migration_level'").get();
ok(beforeLevel === undefined || beforeLevel.value === '1', 'pre-M01-02 file has no M01-02 level stamp');
db.close();

// --- 2. start the app against it --------------------------------------------
const logs = [];
const db2 = new Database(file);
db2.pragma('journal_mode = WAL');
const res = runMigrations(db2, { file, root, dataDir, log: (m) => logs.push(m) });

ok(res.from === 0 || res.from === 1, `migration started from level ${res.from}`);
ok(res.to === LATEST_LEVEL, `migration reached the latest level ${LATEST_LEVEL}`, JSON.stringify(res));
ok(res.applied[0] === '0002_m01_02.sql' && res.applied[1] === '0003_m01_02_account_lifecycle.sql'
  && res.applied.length === MIGRATION_FILES.length
  && res.applied.every((f, i) => f === MIGRATION_FILES[i]),
'migrations applied in order starting with the two M01-02 upgrades', JSON.stringify(res.applied));
ok(typeof res.backup === 'string' && fs.existsSync(res.backup), 'a pre-migration backup file exists', String(res.backup));
if (res.backup && fs.existsSync(res.backup)) {
  const mode = fs.statSync(res.backup).mode & 0o777;
  ok(mode === 0o600, 'backup file is owner-only (0600)', mode.toString(8));
  const bdb = new Database(res.backup, { readonly: true });
  ok(bdb.prepare('SELECT COUNT(*) n FROM app_user').get().n === 1, 'backup still holds the pre-upgrade rows');
  bdb.close();
}

// --- 3. the old data is untouched -------------------------------------------
const afterUser = db2.prepare('SELECT * FROM app_user WHERE id = ?').get('u1');
const afterCompany = db2.prepare('SELECT * FROM company WHERE id = ?').get('c1');
let same = true;
for (const [k, v] of Object.entries(beforeUser)) if (afterUser[k] !== v) { same = false; console.log('  changed user.', k, v, '->', afterUser[k]); }
for (const [k, v] of Object.entries(beforeCompany)) if (afterCompany[k] !== v) { same = false; console.log('  changed company.', k, v, '->', afterCompany[k]); }
ok(same, 'existing user and company rows are unchanged');
ok(afterUser.preferences === '{}', 'new preference column backfilled with an empty object', afterUser.preferences);
ok(afterUser.deactivated_at === null, 'existing accounts are not deactivated by the upgrade');
ok(afterCompany.vat_rate_ppm === 150000, 'existing company inherits the 15% VAT default', String(afterCompany.vat_rate_ppm));
ok(afterCompany.invoice_due_days === 30, 'existing company inherits the 30-day default', String(afterCompany.invoice_due_days));

const mem = db2.prepare('SELECT * FROM membership WHERE id = ?').get('m1');
ok(mem.status === 'active' && mem.role === 'owner', 'membership keeps its role and status');
const memCols = db2.prepare('PRAGMA table_info(membership)').all().map((c) => c.name);
ok(memCols.includes('disabled_reason') && memCols.includes('disabled_at'), 'membership gained the lifecycle columns');

if (beforeInvoice) {
  const afterInvoice = db2.prepare("SELECT * FROM c_invoice WHERE id='inv1'").get();
  ok(JSON.stringify(afterInvoice) === JSON.stringify(beforeInvoice), 'a posted invoice is untouched by the upgrade');
}
ok(db2.pragma('integrity_check', { simple: true }) === 'ok', 'database passes integrity_check after upgrade');

// --- 4. a second start does nothing -----------------------------------------
const again = runMigrations(db2, { file, root, dataDir, log: () => {} });
ok(again.applied.length === 0 && again.to === LATEST_LEVEL, 're-running on an up-to-date file applies nothing', JSON.stringify(again));
db2.close();

fs.rmSync(dataDir, { recursive: true, force: true });
console.log(`\n=== migration-from-pre: ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
