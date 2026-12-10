// Read-only SQL guard for agent access. Kept in its own module so it can be unit-tested
// without starting an MCP server. Any statement that could mutate the file is rejected.
const FORBIDDEN = /\b(insert|update|delete|replace|upsert|drop|alter|create|attach|detach|vacuum|reindex|analyze|begin|commit|rollback|savepoint|release|grant|revoke|load_extension)\b/i;

// Table-valued schema functions are the one place the word "pragma" is legitimate in a
// read-only SELECT. They are stripped before the keyword scan so an agent can introspect.
const SCHEMA_FNS = /\bpragma_(table_info|table_xinfo|index_list|index_info|foreign_key_list)\b/gi;

export function guardSql(raw) {
  const sql = String(raw || '').trim().replace(/;+\s*$/, '');
  if (!sql) throw new Error('empty SQL');
  if (/--|\/\*/.test(sql)) throw new Error('read-only: comments are not allowed');
  if (sql.includes(';')) throw new Error('only a single statement is allowed');
  if (!/^(select|with)\b/i.test(sql)) throw new Error('read-only: statement must start with SELECT or WITH');
  // A schema qualifier escapes the tenant-scoped temp views and reaches the raw table.
  if (/\b(main|temp|sqlite_schema)\s*\./i.test(sql)) throw new Error('read-only: schema-qualified names are not allowed');
  if (/\bpragma\b/i.test(sql.replace(SCHEMA_FNS, ' '))) throw new Error('read-only: PRAGMA is not allowed');
  if (FORBIDDEN.test(sql)) throw new Error('read-only: forbidden keyword in statement');
  return sql;
}
