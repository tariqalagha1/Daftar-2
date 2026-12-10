# AI access to Daftar 2 — read-only, tenant-scoped

An MCP (Model Context Protocol) server that lets a local AI client read the real Daftar 2
database and nothing else. No write tool exists, at any layer.

```bash
# start it (stdio transport, the MCP default)
node mcp/readonly-server.mjs /path/to/daftar2.sqlite

# prove it, against a WAL-checkpointed copy of the dev database
cp ../database-lab/data/app-cert.sqlite data/mcp-cert.sqlite
npm run verify:mcp          # -> PASS: 20 passed, 0 failed
```

## Tools

| Tool | Arguments | Returns |
|---|---|---|
| `list_companies` | — | id, name, per-table row counts |
| `list_entities` | `company_id` | entity name, row count |
| `describe_entity` | `company_id`, `entity` | columns, primary key, foreign keys |
| `query_readonly` | `company_id`, `sql` | up to 500 rows, `truncated` flag |

## Why an AI with read access cannot hurt the books

1. **Storage** — file opened `readonly: true`, so SQLite itself refuses every write.
2. **Guard** (`sql-guard.mjs`) — one `SELECT`/`WITH` only; comments, `;` chaining, `PRAGMA`,
   DDL/DML keywords and `main.` / `src.` / `sqlite_*` references are rejected.
3. **Tenancy** — each query runs on a per-company connection whose TEMP views shadow every
   table with `WHERE company_id = ?`, so an unqualified `c_invoice` means *this tenant only*.
   Tables without a tenant key are shadowed `WHERE 0`.
4. **Redaction** — `app_user`, `auth_session`, `auth_token`, `audit_log`, `app_setting`,
   `email_queue`, `session`, `schema_migrations` are invisible; `describe_entity` calls them
   unknown and queries against them return zero rows.

## What certification actually checks (`cert.mjs`)

20 checks across two tenants of the fixture: tool surface has no write shape; catalogue and
per-table counts equal direct SQL; every exposed table is byte-identical to direct SQL for
both tenants; per-tenant counts partition each table exactly (no leak, no hidden row); an
unkeyed table (`c_entity_map`) returns 0 rows though the file has 9; a cross-tenant query
returns 0 rows; money returns integer cents with no float drift; `total = subtotal + VAT`;
open AR matches; Arabic text round-trips byte-identically; PII tables return 0 rows; a
password-hash lookup returns 0 rows; 12 hostile statements are refused; the engine refuses a
write; a 900-row generator is capped at 500 with `truncated: true`; an unknown tenant is
rejected; `describe_entity` matches `PRAGMA table_info`.

The harness must be able to fail: removing the `WHERE company_id` predicate from the TEMP
views turns it into `FAIL: 16 passed, 4 failed`, with `cross_tenant_leak` naming the two rows
that escaped. A dead server reports `FAIL: server unreachable`, never a bare stack trace.
