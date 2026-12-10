#!/usr/bin/env node
// Read-only MCP surface for the Daftar 2 *application* database (Architecture C, c_* schema).
//
// The mission asked for AI access that cannot write. Four independent layers, so one bug is
// not a breach:
//   1. Transport — the file is opened with SQLITE_OPEN_READONLY *and* the connection runs with
//                  PRAGMA query_only=1. The first write of any statement fails with
//                  "attempt to write a readonly database", at the engine, not the guard.
//   2. Guard     — guardSql() admits exactly one SELECT/WITH, no comments, no semicolons, no
//                  PRAGMA, no DDL/DML keywords; guardApp() additionally rejects the `src.`
//                  schema qualifier (which would escape the tenant views) and the sqlite_*
//                  catalog (which would enumerate the whole file).
//   3. Tenancy   — each company gets its own connection whose TEMP views shadow every table
//                  with a WHERE company_id predicate. An unqualified `c_invoice` can only ever
//                  resolve to the caller's tenant.
//   4. Redaction — every non-business table (users, sessions, tokens, email queue, audit log,
//                  invitations, settings) is shadowed by a SELECT ... WHERE 0 view. Even a
//                  perfect query against `app_user` returns zero rows instead of a password hash.
//
// Run: node app-auth/mcp/readonly-server.mjs <path-to-daftar2.sqlite>   (stdio transport)
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import Database from 'better-sqlite3';
import { guardSql } from './sql-guard.mjs';

const DB = process.argv[2];
if (!DB) { console.error('usage: node lib/mcp-app-readonly.mjs <db-path>'); process.exit(2); }

const ROW_CAP = 500;
const dbPath = path.resolve(DB.replace(/^~/, process.env.HOME));
import fs from 'node:fs';
if (!fs.existsSync(dbPath)) {
  console.error(`[daftar-app-readonly] database not found: ${dbPath}`);
  process.exit(2);
}

// Identity and messaging tables. Never business data, never exposed: zero rows, no columns.
const REDACTED = new Set(['app_setting', 'app_user', 'audit_log', 'auth_session', 'auth_token',
  'email_log', 'email_queue', 'import_receipt', 'invitation', 'membership', 'notification',
  'rate_limit', 'schema_meta', 'tenant_record']);
// The tenant root maps its primary key, every c_* table maps company_id.
const TENANT_ROOT = 'company';

function guardApp(raw) {
  const sql = guardSql(raw);
  if (/(^|[^\w])src\s*\./i.test(sql)) throw new Error('read-only: schema-qualified names are not allowed');
  if (/\bsqlite_(master|temp_master|schema|sequence)\b/i.test(sql)) throw new Error('read-only: sqlite catalog is not readable');
  return sql;
}

// Engine-level read-only: every connection to this file refuses writes, independently of the
// guard, the views and the redaction list.
// better-sqlite3 exposes prepare().all(); this tiny wrapper keeps the call sites boring.
const openRead = (p) => {
  const db = new Database(p, { readonly: true, fileMustExist: true });
  return {
    db,
    all: (sql, ...a) => db.prepare(sql).all(...a),
    get: (sql, ...a) => db.prepare(sql).get(...a),
    exec: (sql) => db.exec(sql),
  };
};

const meta = openRead(dbPath);
const physical = meta.all("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((r) => r.name);
const columns = (t) => meta.all(`PRAGMA table_info("${t}")`);
const EXPOSED = physical.filter((t) => !REDACTED.has(t));
const companies = meta.all(`SELECT id, name, created_at FROM ${TENANT_ROOT} ORDER BY name`);
const byId = new Map(companies.map((c) => [c.id, c]));

function viewsFor(companyId) {
  const q = `'${String(companyId).replace(/'/g, "''")}'`;
  const ddl = [];
  for (const t of physical) {
    if (REDACTED.has(t)) { ddl.push(`CREATE TEMP VIEW "${t}" AS SELECT * FROM main."${t}" WHERE 0`); continue; }
    const cols = columns(t).map((c) => c.name);
    if (t === TENANT_ROOT) ddl.push(`CREATE TEMP VIEW "${t}" AS SELECT * FROM main."${t}" WHERE id = ${q}`);
    else if (cols.includes('company_id')) ddl.push(`CREATE TEMP VIEW "${t}" AS SELECT * FROM main."${t}" WHERE company_id = ${q}`);
    // A table with neither a tenant key nor a redaction rule is not exposed at all.
    else ddl.push(`CREATE TEMP VIEW "${t}" AS SELECT * FROM main."${t}" WHERE 0`);
  }
  return ddl;
}

// One connection per tenant, temp views built once. A tenant switch cannot leak state because
// the views — not a runtime WHERE clause — carry the scope.
const pools = new Map();

// better-sqlite3 handles are cheap and this server is single-process; one per tenant is enough.
function tenant(companyId) {
  if (!byId.has(companyId)) throw new Error(`unknown company_id ${JSON.stringify(companyId)}; use list_companies`);
  if (pools.has(companyId)) return pools.get(companyId);
  const db = openRead(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  for (const ddl of viewsFor(companyId)) db.exec(ddl);
  // Belt and braces: even a statement that somehow reaches the file cannot write it.
  db.exec('PRAGMA query_only = 1');
  const api = { db };
  pools.set(companyId, api);
  return api;
}

const text = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] });

const server = new McpServer({ name: 'daftar-app-readonly', version: '1.0.0' });

server.tool('list_companies', 'List the tenants (companies) in this Daftar database, with row counts per business entity.', {},
  async () => {
    const out = companies.map((c) => {
      const counts = {};
      for (const t of EXPOSED) {
        const cols = columns(t).map((x) => x.name);
        if (t !== TENANT_ROOT && !cols.includes('company_id')) continue;
        const where = t === TENANT_ROOT ? `id = ?` : `company_id = ?`;
        counts[t] = meta.get(`SELECT COUNT(*) n FROM "${t}" WHERE ${where}`, c.id).n;
      }
      return { id: c.id, name: c.name, entities: counts };
    });
    return text({ companies: out });
  });

server.tool('list_entities', 'List the business entities exposed for one tenant, with row counts. Identity and messaging tables are never exposed.', { company_id: z.string() },
  async ({ company_id }) => {
    const t = tenant(company_id);
    const out = [];
    for (const name of EXPOSED) {
      const cols = columns(name).map((x) => x.name);
      if (name !== TENANT_ROOT && !cols.includes('company_id')) continue;
      out.push({ entity: name, rows: t.db.get(`SELECT COUNT(*) n FROM "${name}"`).n });
    }
    return text({ company_id, entities: out });
  });

server.tool('describe_entity', 'Describe one entity: columns, primary key, foreign keys and one sample row, so an agent can interpret the business data.', { company_id: z.string(), entity: z.string() },
  async ({ company_id, entity }) => {
    const t = tenant(company_id);
    if (!EXPOSED.includes(entity)) throw new Error(`unknown entity ${JSON.stringify(entity)}; use list_entities`);
    const cols = t.db.all(`PRAGMA main.table_info("${entity}")`);
    return text({
      company_id,
      entity,
      columns: cols.map((c) => ({ name: c.name, type: c.type, notnull: !!c.notnull, pk: !!c.pk })),
      primary_key: cols.filter((c) => c.pk > 0).map((c) => c.name),
      foreign_keys: t.db.all(`PRAGMA main.foreign_key_list("${entity}")`).map((f) => ({ column: f.from, parent: f.table, target: f.to })),
      sample: t.db.get(`SELECT * FROM "${entity}" LIMIT 1`) || null,
    });
  });

server.tool('query_readonly', 'Run one read-only SELECT scoped to one tenant. Returns at most 500 rows. Writes, PRAGMA, DDL and cross-schema reads are rejected; the file itself is opened read-only.', { company_id: z.string(), sql: z.string() },
  async ({ company_id, sql }) => {
    try {
      const t = tenant(company_id);
      const safe = guardApp(sql);
      // Bound the work *inside* the engine: fetch one row beyond the cap so truncation is
      // provable, and never materialise an unbounded result set in memory.
      const rows = t.db.all(`SELECT * FROM (${safe}) LIMIT ${ROW_CAP + 1}`);
      const truncated = rows.length > ROW_CAP;
      if (truncated) rows.length = ROW_CAP;
      return text({ ok: true, company_id, rows_returned: rows.length, truncated, rows });
    } catch (err) {
      return { ...text({ ok: false, error: err.message }), isError: true };
    }
  });

await server.connect(new StdioServerTransport());
console.error('[daftar-app-readonly] ready on stdio, db=' + dbPath + ', tables=' + physical.length + ', exposed=' + EXPOSED.length);
