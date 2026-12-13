/**
 * SQLite driver for the Daftar API, API-compatible with src/db.js.
 *
 * The whole application (routes, sessions, mail, rate limiting) talks the
 * `query(sql, params)` / `withTransaction(fn, companyId)` contract. This module
 * fulfils that contract on better-sqlite3:
 *
 *   - a small pool of connections so concurrent requests never share a
 *     transaction (better-sqlite3 is synchronous, but route callbacks await);
 *   - PostgreSQL-flavoured SQL is translated ($n placeholders, now(), interval
 *     arithmetic, ::casts, gen_random_uuid, ILIKE) so the routes stay identical
 *     to the PostgreSQL deployment;
 *   - every connection is configured per-connection: WAL, busy_timeout,
 *     foreign_keys, synchronous=NORMAL, temp_store=MEMORY, mmap;
 *   - withTransaction() pins one connection, BEGIN IMMEDIATE, and arms the
 *     tenant guard function, which the schema triggers enforce on tenant_record.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createRequire } from 'node:module';
import { config } from './config.js';
import { runMigrations } from './migrate.js';

// The native driver has to match the *runtime* ABI. Under plain Node the
// node_modules copy works; inside Electron that binary is the wrong ABI, so the
// desktop shell passes the path of an Electron-rebuilt copy instead. The
// override is explicit and fails loudly rather than silently falling back.
const req = createRequire(import.meta.url);
const modulePath = process.env.DAFTAR_SQLITE_MODULE
  ? path.resolve(process.env.DAFTAR_SQLITE_MODULE)
  : 'better-sqlite3';
const Database = req(modulePath);

const JSON_COLUMNS = new Set(['data', 'meta', 'entity_counts', 'profile', 'settings']);
import { appendFileSync as __af } from 'node:fs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let migratedOnce = false;

// ---------------------------------------------------------------------------
// SQL translation: PostgreSQL dialect -> SQLite dialect
// ---------------------------------------------------------------------------
const DATE_NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const dateWith = (mod) => `strftime('%Y-%m-%dT%H:%M:%fZ','now',${mod})`;

export function translate(sql) {
  let s = String(sql);

  // now() - ($2 || ' seconds')::interval  ->  strftime(...,'now', '-'||$2||' seconds')
  s = s.replace(
    /now\(\)\s*([-+])\s*\(\s*(\$\d+)\s*\|\|\s*'([^']*)'\s*\)\s*::interval/gi,
    (_m, sign, ph, unit) => dateWith(`'${sign}' || ${ph} || ' ${unit.trim()}'`),
  );
  // now() + interval '14 days'
  s = s.replace(/now\(\)\s*([-+])\s*interval\s*'([^']*)'/gi,
    (_m, sign, spec) => dateWith(`'${sign}${String(spec).trim()}'`));
  // plain now()
  s = s.replace(/now\(\)/gi, DATE_NOW);

  // Stable, uuid-shaped ids without pgcrypto
  s = s.replace(/gen_random_uuid\(\)/gi, 'uuid()');
  s = s.replace(/\bILIKE\b/gi, 'LIKE');
  s = s.replace(/\s+FOR\s+UPDATE\b/gi, '');
  s = s.replace(/\s+IS\s+DISTINCT\s+FROM\s+/gi, ' IS NOT ');

  // Casts SQLite does not have
  s = s.replace(/::(?:int|integer|text|uuid|jsonb|json|date|timestamptz|boolean|bool|numeric|bigint)\b/gi, '');

  // Upserts may qualify the target table in PostgreSQL; SQLite wants it bare.
  s = s.replace(/\brate_limit\.(window_start|count)\b/gi, '$1');

  // $n -> ? (quote-aware), repeating a parameter when it is referenced twice.
  let out = '';
  let quote = null;
  const order = [];
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      out += ch;
      if (ch === quote) {
        if (s[i + 1] === quote) { out += s[i + 1]; i += 1; } else { quote = null; }
      }
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; out += ch; continue; }
    if (ch === '$') {
      const m = /^\$(\d+)/.exec(s.slice(i));
      if (m) { order.push(Number(m[1]) - 1); out += '?'; i += m[0].length - 1; continue; }
    }
    out += ch;
  }
  return { text: out, order };
}

function bindValue(v) {
  if (v === undefined) return null;
  if (v === null) return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'object') return JSON.stringify(v);
  return v;
}

function bindAll(params, order) {
  if (!params || params.length === 0) return [];
  return order.map((idx) => bindValue(params[idx]));
}

function shapeRow(row) {
  if (!row) return row;
  const o = {};
  for (const [k, v] of Object.entries(row)) {
    if (typeof v === 'string' && JSON_COLUMNS.has(k) && v.startsWith('{') || typeof v === 'string' && JSON_COLUMNS.has(k) && v.startsWith('[')) {
      try { o[k] = JSON.parse(v); continue; } catch { /* leave as text */ }
    }
    if (v === 0 || v === 1) {
      // PG returns boolean for these columns; keep the JS boolean contract.
      if (k === 'remember') { o[k] = v === 1; continue; }
    }
    o[k] = v;
  }
  return o;
}

// ---------------------------------------------------------------------------
// Connection pool
// ---------------------------------------------------------------------------
export const pool = {
  size: Number(process.env.SQLITE_POOL_MAX || 4),
  file: process.env.DAFTAR_SQLITE_PATH || path.join(config.root, 'data', 'daftar2.sqlite'),
  idle: [],
  all: [],
  waiters: [],
  closed: false,
};

function configureConnection(db) {
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 10000');
  db.pragma('foreign_keys = ON');
  db.pragma('synchronous = NORMAL');
  db.pragma('temp_store = MEMORY');
  db.pragma('mmap_size = 268435456');
  db.pragma('cache_size = -32000');
  db.function('uuid', () => crypto.randomUUID());
  db.function('daftar_tenant', { deterministic: false }, () => pool.tenantOf(db) ?? null);
}

function openConnection() {
  fs.mkdirSync(path.dirname(pool.file), { recursive: true });
  const db = new Database(pool.file);
  db.__tenant = null;
  configureConnection(db);
  db.exec(fs.readFileSync(path.join(config.root, 'db', 'schema-sqlite.sql'), 'utf8'));
  // Architecture C: typed relational tables for the accounting core. Every
  // statement is IF NOT EXISTS, so this upgrades a generic-only database in
  // place the first time the new build opens it.
  db.exec(fs.readFileSync(path.join(config.root, 'db', 'arch-c.sql'), 'utf8'));
  // Functional (non-certified) tables: document->ledger register. Additive and
  // idempotent, so opening an older database upgrades it in place.
  const functional = path.join(config.root, 'db', 'functional.sql');
  if (fs.existsSync(functional)) db.exec(fs.readFileSync(functional, 'utf8'));
  // Versioned migrations: additive ALTERs that cannot be expressed with
  // IF NOT EXISTS. Runs once per process, transactionally, with a backup.
  if (!migratedOnce) {
    runMigrations(db, {
      file: pool.file,
      root: config.root,
      dataDir: process.env.DAFTAR_DATA_DIR || path.join(config.root, 'data'),
      log: (m) => console.log(m),
    });
    migratedOnce = true;
  }
  pool.all.push(db);
  return db;
}

pool.tenantOf = (db) => db.__tenant || null;

async function acquire() {
  if (pool.idle.length) return pool.idle.pop();
  if (pool.all.length < pool.size) return openConnection();
  return new Promise((resolve, reject) => {
    pool.waiters.push({ resolve, reject });
    setTimeout(() => {
      const i = pool.waiters.findIndex((w) => w.resolve === resolve);
      if (i >= 0) pool.waiters.splice(i, 1);
      reject(Object.assign(new Error('sqlite pool acquire timeout'), { code: 'POOL_TIMEOUT' }));
    }, 15_000).unref?.();
  });
}

function release(db) {
  if (pool.closed) { try { db.close(); } catch { /* already closed */ } return; }
  const w = pool.waiters.shift();
  if (w) { w.resolve(db); return; }
  pool.idle.push(db);
}

class TxClient {
  constructor(db) { this.db = db; }
  async query(text, params) {
    try { return await this.queryRaw(text, params); }
    catch (e) {
      try { __af('/tmp/d2/sqltrace.log',
        `FAIL ${text.replace(/\s+/g,' ').slice(0,300)} | types=${JSON.stringify((params||[]).map(x=>typeof x))} | vals=${JSON.stringify((params||[]).map(x=>typeof x==='bigint'?String(x):x))} | ${e.message}\n`); } catch {}
      throw e;
    }
  }

  async queryRaw(text, params) {
    const { text: sql, order } = translate(text);
    const stmt = this.db.prepare(sql);
    const args = bindAll(params, order);
    if (stmt.reader) return { rows: stmt.all(...args).map(shapeRow), rowCount: null };
    const info = stmt.run(...args);
    return { rows: [], rowCount: info.changes, lastInsertRowid: info.lastInsertRowid };
  }
  release() { release(this.db); }
}

/** Pool-compatible surface used by db.js and health checks. */
pool.connect = async () => new TxClient(await acquire());
pool.query = (text, params) => query(text, params);
pool.end = async () => {
  pool.closed = true;
  for (const db of pool.all) { try { db.close(); } catch { /* noop */ } }
  pool.all = []; pool.idle = [];
};
pool.on = () => pool;

/**
 * Drop every pooled handle and open new ones on the live file. Used after a
 * restore swaps the database file: the old handles point at the renamed
 * `*.pre-restore` inode, so keeping them would silently write into the backup.
 */
pool.reset = async () => {
  const conns = pool.all.slice();
  pool.all = [];
  pool.idle = [];
  pool.closed = false;
  for (const db of conns) { try { db.close(); } catch { /* already gone */ } }
  return true;
};

// The connection of the transaction currently running in this async context.
const txStorage = new AsyncLocalStorage();

export async function query(text, params = []) {
  // Inside a transaction every plain query() must run on the pinned
  // transaction connection. Otherwise the callback would borrow a second
  // pooled connection, which blocks on the BEGIN IMMEDIATE write lock held by
  // the first (SQLITE_BUSY) and the transaction can never commit.
  const tx = txStorage.getStore();
  if (tx) return tx.query(text, params);
  const db = await acquire();
  try {
    const { text: sql, order } = translate(text);
    const stmt = db.prepare(sql);
    const args = bindAll(params, order);
    if (stmt.reader) return { rows: stmt.all(...args).map(shapeRow), rowCount: null };
    const info = stmt.run(...args);
    return { rows: [], rowCount: info.changes, lastInsertRowid: info.lastInsertRowid };
  } finally {
    release(db);
  }
}

/**
 * Run fn(client) inside one transaction on one connection. `companyId` arms
 * the tenant guard for tenant_record writes; the triggers abort any row that
 * belongs to another company, so an upsert cannot cross tenants even if the
 * caller passes a foreign company_id in the payload.
 */
export async function withTransaction(fn, companyId = null) {
  // Re-entrant: a transaction helper called from inside an open transaction
  // (e.g. audit() during a settings write) joins it instead of opening a
  // second connection that would deadlock on the write lock.
  const active = txStorage.getStore();
  if (active) return fn(active);
  const db = await acquire();
  db.__tenant = companyId || null;
  try {
    db.exec('BEGIN IMMEDIATE');
    const client = new TxClient(db);
    const out = await txStorage.run(client, () => fn(client));
    db.exec('COMMIT');
    return out;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* transaction already gone */ }
    throw err;
  } finally {
    db.__tenant = null;
    release(db);
  }
}

export async function migrate() {
  const db = await acquire();
  try {
    db.exec(fs.readFileSync(path.join(config.root, 'db', 'schema-sqlite.sql'), 'utf8'));
    db.exec(fs.readFileSync(path.join(config.root, 'db', 'arch-c.sql'), 'utf8'));
    const functionalPath = path.join(config.root, 'db', 'functional.sql');
    if (fs.existsSync(functionalPath)) db.exec(fs.readFileSync(functionalPath, 'utf8'));
    db.pragma('wal_checkpoint(TRUNCATE)');
    const row = db.prepare("SELECT value FROM schema_meta WHERE key='schema_version'").get();
    const level = db.prepare("SELECT value FROM schema_meta WHERE key='migration_level'").get();
    return {
      ok: true,
      engine: 'sqlite',
      schemaVersion: row?.value || null,
      migrationLevel: level?.value ? Number(level.value) : 1,
      file: pool.file,
    };

  } finally {
    release(db);
  }
}

export async function close() { return pool.end(); }

// Warm one connection so schema and PRAGMAs are in place before the first request.
openConnection();
