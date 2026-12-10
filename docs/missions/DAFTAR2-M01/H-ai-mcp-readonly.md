# Phase H — AI / MCP read-only access, certified

Date: 2026-12-10 · Baseline `f61bba2` → G `6dde7e4` → H (this commit)

## What exists now

`app-auth/mcp/readonly-server.mjs` — a Model Context Protocol server that lets an
AI client read the **real Daftar 2 application database** (Architecture C, `c_*` schema)
and nothing else. Four tools, no write-shaped tool at all:

| Tool | Purpose |
|---|---|
| `list_companies` | the tenant catalogue, with per-tenant row counts |
| `list_entities` | business entities of one tenant and their row counts |
| `describe_entity` | columns, primary key, foreign keys of one entity |
| `query_readonly` | one guarded `SELECT`, scoped to one tenant, capped at 500 rows |

## Four independent layers (defence in depth)

1. **Storage** — the file is opened `SQLITE_OPEN_READONLY`; the connection additionally runs
   `PRAGMA query_only = 1`. A write cannot succeed even if every other layer were bypassed.
2. **SQL guard** — exactly one `SELECT`/`WITH` statement; comments, semicolons, `PRAGMA`,
   DDL/DML keywords, `main.`/`src.`/`temp.` qualifiers and the `sqlite_*` catalog are rejected.
3. **Tenancy** — each query runs on a per-company connection whose TEMP views shadow every
   table with a `WHERE company_id = ?` predicate, so an unqualified `c_invoice` can only ever
   mean *this tenant's* invoices. Tables with no tenant key are shadowed `WHERE 0`.
4. **Redaction** — identity and messaging tables (`app_user`, `auth_session`, `auth_token`,
   `audit_log`, `app_setting`, `email_queue`, …) are not views at all: `describe_entity`
   reports them as unknown and any query against them returns zero rows.

## Certification — `cd app-auth && npm run verify:mcp`

`app-auth/mcp/cert.mjs` speaks the real MCP protocol over stdio and compares every answer
against the same SQLite file read directly. Result file `mcp/results/mcp-app-cert.json`:

```
PASS: 20 passed, 0 failed
```

| Check | Evidence from the run |
|---|---|
| `handshake` | 586 ms, `daftar-app-readonly` 1.0.0 |
| `tool_surface_no_write` | `describe_entity,list_companies,list_entities,query_readonly` |
| `tenant_catalogue` | 2 tenants: شركة التقارير (50 rows), شركة تقارير (34 rows) |
| `catalogue_matches_file` | counts equal direct SQL for every tenant |
| `accuracy_all_tenants` | 18 tables × 2 tenants identical to direct SQL |
| `isolation_partition` | per-tenant counts partition each table exactly |
| `unkeyed_tables_empty` | `c_entity_map`: file=9, agent=0 |
| `cross_tenant_leak` | tenant A asking for B's rows → 0 rows (B really owns 2) |
| `money_exact_integer_cents` | `{n:3, cents:230000, vat:30000}` = file exactly |
| `invoice_total_identity` | `total = subtotal + VAT`, 0 violations |
| `ar_open_via_agent` | open AR 115000 cents = file 115000 cents |
| `arabic_data_roundtrip` | `"عميل التقارير"` returned byte-identical |
| `pii_redacted_all` | app_user 2→0, auth_token 1→0, auth_session 16→0, audit_log 46→0 |
| `pii_password_hash_unreachable` | 0 rows |
| `guard_refusals` | 12/12 blocked (main./src. qualifier, sqlite_master, DELETE, UPDATE, `;` chain, ATTACH, `PRAGMA query_only=0`, comment, temp view, INSERT) |
| `db_readonly_enforced` | engine: `attempt to write a readonly database` |
| `row_cap_500` | 900-row generator → 500 rows, `truncated: true` (limit applied inside the engine) |
| `unknown_tenant_rejected` | `unknown company_id …; use list_companies` |
| `describe_entity_matches_schema` | 17 columns, pk `company_id,id`, 2 FKs |
| `describe_rejects_hidden_entity` | `unknown entity "app_user"` |

## The harness can fail (negative control)

Mutation applied to a throw-away copy — the tenant predicate removed from the TEMP views:

```
FAIL accuracy_all_tenants :: c_invoice@199364: agent=5 file=3 | c_journal_line@199364: agent=21 file=12 | …
FAIL cross_tenant_leak :: tenant 199364f5 asking for 133e033a's rows -> 2 rows
FAIL money_exact_integer_cents :: agent {"n":5,"cents":380000} vs file {"n":3,"cents":230000}
FAIL ar_open_via_agent :: agent open AR 265000 cents = file 115000 cents
FAIL: 16 passed, 4 failed
```

A second mutation (removing `app_user` from the redaction list) is still caught: the table
falls to the "no tenant key → zero rows" layer and `describe_rejects_hidden_entity` fails.

## The fixture

`app-auth/data/mcp-cert.sqlite` is a WAL-checkpointed copy of the dev database (git-ignored).
Re-create it with:

```bash
cd app-auth && cp ../database-lab/data/app-cert.sqlite data/mcp-cert.sqlite
```

## Regression

`npm run verify:mcp:lab` in `database-lab` (the pre-existing generic lab surface) still reports
`PASS: 13 passed, 0 failed`. No shared module was modified for this phase, and the shipped
server depends only on `better-sqlite3` (already an `app-auth` dependency) plus the MCP SDK.

## Limitations, stated plainly

- The surface is read-only by design; there is no write path for an agent, and none is planned
  in this mission.
- Certification runs against `data/app-cert.sqlite`, a WAL-checkpointed copy of the dev
  database, so the live file is never touched. Two tenants are present; a tenant with zero
  rows is handled but not exercised by this fixture.
- The server is a CLI + library, not wired into the packaged Electron app: no packaged component
  imports it. An operator starts it with a database path, exactly as the certification does.
