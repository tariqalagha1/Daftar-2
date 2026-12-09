#!/usr/bin/env node
/**
 * dev-session.mjs — provisions (once) and reports the reusable local UI session.
 *
 * The mission rule is: never re-create the whole test environment for every
 * probe. This script is idempotent. It copies a seeded fixture database the
 * first time only, then guarantees a known verified account that owns the
 * seeded companies. Re-running it just re-asserts the account and prints the
 * same JSON, so probes and the browser harness can call it freely.
 *
 *   node scripts/dev-session.mjs            # provision + print JSON
 *   node scripts/dev-session.mjs --reset    # explicit, destructive, opt-in
 *
 * The password is a local sandbox secret only; it is never printed in reports.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '..');
const repoDir = path.resolve(appDir, '..');
// better-sqlite3 is installed for the backend workspace, not for the renderer.
const Database = createRequire(path.join(repoDir, 'app-auth', 'package.json'))('better-sqlite3');

const seedDb = path.join(repoDir, 'app-auth', 'data', 'reports-test.sqlite');
const devDir = process.env.DAFTAR_DEV_DIR || '/tmp/daftar-m01/dev';
const devDb = process.env.DAFTAR_DEV_DB || path.join(devDir, 'daftar2.sqlite');

const EMAIL = 'dev.owner@daftar.test';
const PASSWORD = 'Dev-Sandbox-9001';

// scrypt parameters must match app-auth/src/util.js so the API can verify it.
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(String(pw).normalize('NFKC'), salt, 32, { N: 32768, r: 8, p: 1, maxmem: 256 * 1024 * 1024 });
  return `scrypt$32768$8$1$${salt.toString('hex')}$${key.toString('hex')}`;
}

const reset = process.argv.includes('--reset');
fs.mkdirSync(devDir, { recursive: true });
if (reset && fs.existsSync(devDb)) fs.rmSync(devDb);

if (!fs.existsSync(devDb)) {
  if (!fs.existsSync(seedDb)) {
    console.error(JSON.stringify({ error: 'seed database missing', seedDb }));
    process.exit(1);
  }
  fs.copyFileSync(seedDb, devDb);
}

const open = () => {
  const d = new Database(devDb);
  d.pragma('journal_mode = WAL');
  return d;
};
function hasSchema(d) {
  try { return !!d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='company'").get(); } catch { return false; }
}

// A sibling WAL may hold the whole fixture (the seed is written with WAL on),
// so a bare file copy can produce a schema-less database. Copy the trio and
// verify; re-copy once from the seed if the result is not a real fixture.
let db = open();
if (!hasSchema(db)) {
  db.close();
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(devDb + suffix, { force: true });
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(seedDb + suffix)) fs.copyFileSync(seedDb + suffix, devDb + suffix);
  }
  db = open();
  if (!hasSchema(db)) {
    console.error(JSON.stringify({ error: 'copied database has no schema', devDb, seedDb }));
    process.exit(1);
  }
}
const now = new Date().toISOString();

const companies = db.prepare('SELECT id, name FROM company ORDER BY created_at').all();
if (!companies.length) {
  console.error(JSON.stringify({ error: 'seed database has no company', devDb }));
  process.exit(1);
}

let user = db.prepare('SELECT * FROM app_user WHERE email_normalized = ?').get(EMAIL);
if (!user) {
  const id = crypto.randomUUID();
  const hash = hashPassword(PASSWORD);
  db.prepare(`INSERT INTO app_user (id, full_name, email, email_normalized, email_verified_at, password_hash, mobile, locale, status, last_login_at, created_at, updated_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, 'Dev Owner', EMAIL, EMAIL, now, hash, null, 'en', 'active', null, now, now);
  user = db.prepare('SELECT * FROM app_user WHERE id = ?').get(id);
} else if (user.status !== 'active' || !user.email_verified_at) {
  db.prepare('UPDATE app_user SET status = ?, email_verified_at = COALESCE(email_verified_at, ?), updated_at = ? WHERE id = ?')
    .run('active', now, now, user.id);
}

for (const c of companies) {
  const m = db.prepare('SELECT id FROM membership WHERE company_id = ? AND user_id = ?').get(c.id, user.id);
  if (!m) {
    db.prepare('INSERT INTO membership (id, company_id, user_id, role, status, created_at) VALUES (?,?,?,?,?,?)')
      .run(crypto.randomUUID(), c.id, user.id, 'owner', 'active', now);
  }
}

db.prepare('UPDATE company SET created_by = ? WHERE created_by IS NULL').run(user.id);

const counts = {};
for (const t of ['c_journal_entry', 'c_journal_line', 'c_invoice', 'c_party', 'c_account']) {
  try { counts[t] = db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n; } catch { /* table absent in fixture */ }
}

console.log(JSON.stringify({
  devDb,
  email: EMAIL,
  password: '[REDACTED]',
  activeCompanyId: companies[0].id,
  companies,
  seedCounts: counts,
}, null, 2));
db.close();
