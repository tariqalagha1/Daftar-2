/**
 * Schema migration + RLS proof.
 *
 *   node scripts/migrate.mjs
 *
 * 1. creates the database if it does not exist
 * 2. applies db/schema.sql idempotently
 * 3. creates the least-privilege runtime role (daftar_app) with a random
 *    password and writes it to .env as APP_DATABASE_URL (mode 0600)
 * 4. proves row-level security: as daftar_app, with daftar.company_id set to
 *    company A, a query that does NOT mention company_id still returns only A's
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const envFile = path.join(root, '.env');

const OWNER_URL = process.env.DATABASE_URL || 'postgresql://localhost:5433/daftar2';
const url = new URL(OWNER_URL);
const dbName = decodeURIComponent(url.pathname.replace(/^\//, '')) || 'daftar2';
const ADMIN_URL = (() => {
  const u = new URL(OWNER_URL);
  u.pathname = '/postgres';
  return u.toString();
})();

function parseEnvFile() {
  if (!fs.existsSync(envFile)) return {};
  const out = {};
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return out;
}

function writeEnv(updates) {
  const current = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : '';
  const lines = current.split('\n').filter((l) => l.trim() !== '');
  const keys = new Set(Object.keys(updates));
  const kept = lines.filter((l) => {
    const m = l.match(/^\s*([A-Z0-9_]+)\s*=/);
    return !(m && keys.has(m[1]));
  });
  for (const [k, v] of Object.entries(updates)) kept.push(`${k}=${v}`);
  fs.writeFileSync(envFile, `${kept.join('\n')}\n`, { mode: 0o600 });
  fs.chmodSync(envFile, 0o600);
}

async function exists() {
  const c = new pg.Client({ connectionString: ADMIN_URL });
  await c.connect();
  try {
    const { rows } = await c.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
    return rows.length > 0;
  } finally { await c.end(); }
}

async function main() {
  const t0 = Date.now();
  console.log(`[migrate] database: ${dbName}`);

  if (!(await exists())) {
    const c = new pg.Client({ connectionString: ADMIN_URL });
    await c.connect();
    await c.query(`CREATE DATABASE "${dbName}" ENCODING 'UTF8'`);
    await c.end();
    console.log('[migrate] database created');
  } else {
    console.log('[migrate] database already present');
  }

  const sql = fs.readFileSync(path.join(root, 'db', 'schema.sql'), 'utf8');
  const owner = new pg.Client({ connectionString: OWNER_URL });
  await owner.connect();
  await owner.query(sql);
  console.log('[migrate] schema applied');

  // Least-privilege runtime role ------------------------------------------------
  const env = parseEnvFile();
  let appPassword = process.env.APP_DB_PASSWORD || env.APP_DB_PASSWORD || '';
  if (!appPassword) appPassword = crypto.randomBytes(24).toString('base64url');
  const role = 'daftar_app';
  const { rows: roleRows } = await owner.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
  if (!roleRows.length) {
    await owner.query(`CREATE ROLE ${role} LOGIN PASSWORD '${appPassword.replace(/'/g, "''")}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
    console.log('[migrate] runtime role created (NOSUPERUSER, NOBYPASSRLS)');
  } else {
    await owner.query(`ALTER ROLE ${role} WITH LOGIN PASSWORD '${appPassword.replace(/'/g, "''")}' NOSUPERUSER NOBYPASSRLS`);
    console.log('[migrate] runtime role password refreshed');
  }
  await owner.query(`GRANT CONNECT ON DATABASE "${dbName}" TO ${role}`);
  await owner.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
  await owner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`);
  await owner.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
  await owner.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${role}`);
  await owner.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${role}`);
  console.log('[migrate] grants applied');

  const appUrl = new URL(OWNER_URL);
  appUrl.username = role;
  appUrl.password = appPassword;
  writeEnv({ APP_DATABASE_URL: appUrl.toString(), APP_DB_PASSWORD: appPassword });

  // RLS proof -------------------------------------------------------------------
  const app = new pg.Client({ connectionString: appUrl.toString() });
  await app.connect();
  const { rows: limits } = await app.query('SELECT current_user AS usr, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user');
  console.log(`[migrate] runtime role: ${limits[0].usr} superuser=${limits[0].rolsuper} bypassrls=${limits[0].rolbypassrls}`);

  await owner.query('BEGIN');
  const a = (await owner.query("INSERT INTO company (name) VALUES ('RLS proof A') RETURNING id")).rows[0].id;
  const b = (await owner.query("INSERT INTO company (name) VALUES ('RLS proof B') RETURNING id")).rows[0].id;
  await owner.query('COMMIT');
  for (const [co, id] of [['a', a], ['b', b]]) {
    await owner.query('BEGIN');
    await owner.query("SELECT set_config('daftar.company_id', $1, true)", [id]);
    await owner.query(
      `INSERT INTO tenant_record (company_id, entity_key, record_id, data) VALUES ($1,'invoices',$2,'{"total":1}'::jsonb)`,
      [id, `proof-${co}`],
    );
    await owner.query('COMMIT');
  }

  await app.query('BEGIN');
  await app.query("SELECT set_config('daftar.company_id', $1, true)", [a]);
  const { rows: visible } = await app.query('SELECT record_id, company_id FROM tenant_record ORDER BY record_id');
  await app.query('COMMIT');
  const leaked = visible.some((r) => r.company_id !== a);
  console.log(`[migrate] RLS check: unqualified SELECT sees ${visible.length} row(s) → ${visible.map((v) => v.record_id).join(', ')}`);
  console.log(`[migrate] RLS verdict: ${visible.length === 1 && !leaked ? 'PASS — tenant B invisible' : 'FAIL — isolation breached'}`);

  await owner.query('BEGIN');
  await owner.query('DELETE FROM tenant_record WHERE record_id LIKE $1', ['proof-%']);
  await owner.query('DELETE FROM company WHERE id = ANY($1::uuid[])', [[a, b]]);
  await owner.query('COMMIT');
  console.log('[migrate] proof rows removed');

  const { rows: counts } = await owner.query(
    "SELECT count(*)::int AS tables FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'",
  );
  await app.end();
  await owner.end();
  console.log(`[migrate] tables in public: ${counts[0].tables}`);
  console.log(`[migrate] done in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  if (leaked) process.exit(1);
}

main().catch((err) => {
  console.error('[migrate] failed:', err.message);
  process.exit(1);
});
