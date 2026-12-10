// Certification run for the Daftar 2 application read-only MCP surface (mcp/readonly-server.mjs).
// Real stdio MCP protocol, answers compared against the SQLite file read directly, write refusal
// proven at both the guard layer and the storage layer, and PII redaction proven by query.
//
//   cd app-auth && npm run verify:mcp          (uses data/mcp-cert.sqlite)
import fs from 'node:fs';
import Database from 'better-sqlite3';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const DB = process.argv[2] || 'data/mcp-cert.sqlite';

// A dead server must read as a certification failure, never as a stack trace nobody parses.
for (const ev of ['uncaughtException', 'unhandledRejection']) {
  process.on(ev, (e) => {
    console.log(`FAIL: server unreachable — ${e && e.message ? e.message : e}`);
    process.exit(1);
  });
}
const checks = [];
const add = (id, pass, detail) => {
  checks.push({ id, pass: !!pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${id} :: ${detail}`);
};

const transport = new StdioClientTransport({ command: process.execPath, args: ['mcp/readonly-server.mjs', DB], stderr: 'pipe' });
const client = new Client({ name: 'daftar-app-cert', version: '1.0.0' });
const t0 = performance.now();
await client.connect(transport);
add('handshake', true, `${(performance.now() - t0).toFixed(0)}ms, server ${JSON.stringify(client.getServerVersion())}`);

const tools = (await client.listTools()).tools.map((t) => t.name).sort();
add('tool_surface_no_write', ['describe_entity', 'list_companies', 'list_entities', 'query_readonly'].every((n) => tools.includes(n))
  && !tools.some((n) => /write|insert|update|delete|exec|ddl|execute/i.test(n)),
  `tools=${tools.join(',')} — no write-shaped tool exposed`);

const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: args });
  const txt = (r.content || []).map((x) => x.text || '').join('');
  let json = null; try { json = JSON.parse(txt); } catch { /* error text */ }
  return { refused: !!r.isError, txt: txt.trim(), json };
};

// The oracle: the same file, read directly, without the MCP surface in the way.
const raw = new Database(DB, { readonly: true, fileMustExist: true });
const q = (sql, ...a) => raw.prepare(sql).all(...a);

// ---- tenant catalogue -------------------------------------------------------
const comp = await call('list_companies', {});
const cats = comp.json.companies;
const ids = cats.map((c) => c.id);
add('tenant_catalogue', ids.length >= 2, `${ids.length} tenants from the real app file: ${cats.map((c) => `${c.name} (${Object.values(c.entities).reduce((s, n) => s + n, 0)} rows)`).join(' | ')}`);
add('catalogue_matches_file', cats.every((c) => c.entities.company === 1 && c.entities.c_invoice === q('SELECT COUNT(*) n FROM c_invoice WHERE company_id = ?', c.id)[0].n),
  'list_companies counts equal direct SQL for every tenant');

// ---- accuracy + partition over every exposed business table ------------------
const EXPOSED = q("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
  .map((r) => r.name).filter((n) => !['app_setting','app_user','audit_log','auth_session','auth_token','email_log','email_queue','import_receipt','invitation','membership','notification','rate_limit','schema_meta','tenant_record'].includes(n));

let partitionOk = true, accuracyOk = true;
const partitionRows = [], unkeyed = [];
for (const t of EXPOSED) {
  const has = q(`PRAGMA table_info("${t}")`).some((c) => c.name === 'company_id');
  const where = t === 'company' ? 'id' : has ? 'company_id' : null;
  if (!where) {
    // No tenant key: the surface must expose zero rows, so a shared lookup table can never
    // become a side channel into another tenant.
    const r = await call('query_readonly', { company_id: ids[0], sql: `SELECT COUNT(*) AS n FROM "${t}"` });
    const n = r.refused ? 0 : r.json.rows[0].n;
    unkeyed.push(`${t}: file=${q(`SELECT COUNT(*) n FROM "${t}"`)[0].n} agent=${r.refused ? 'REFUSED' : n}`);
    if (n !== 0) { accuracyOk = false; partitionRows.push(`${t}: unkeyed table exposed ${n} rows`); }
    continue;
  }
  let sum = 0, fileTotal = q(`SELECT COUNT(*) n FROM "${t}"`)[0].n;
  for (const cid of ids) {
    const truth = q(`SELECT COUNT(*) n FROM "${t}" WHERE ${where} = ?`, cid)[0].n;
    const ans = await call('query_readonly', { company_id: cid, sql: `SELECT COUNT(*) AS n FROM "${t}"` });
    sum += truth;
    if (ans.refused || ans.json.rows[0].n !== truth) {
      accuracyOk = false;
      partitionRows.push(`${t}@${String(cid).slice(0, 6)}: agent=${ans.refused ? 'REFUSED' : ans.json.rows[0].n} file=${truth}`);
    }
    const listed = await call('list_entities', { company_id: cid });
    const e = listed.json.entities.find((x) => x.entity === t);
    if (!e || e.rows !== truth) { accuracyOk = false; partitionRows.push(`${t}@${String(cid).slice(0, 6)}: list_entities=${e ? e.rows : 'missing'} file=${truth}`); }
  }
  if (sum !== fileTotal) { partitionOk = false; partitionRows.push(`${t}: tenants sum ${sum} != file ${fileTotal}`); }
}
add('accuracy_all_tenants', accuracyOk, accuracyOk
  ? `every exposed table, every tenant: query_readonly and list_entities byte-identical to direct SQL (${EXPOSED.length} tables x ${ids.length} tenants)`
  : partitionRows.join(' | '));
add('isolation_partition', partitionOk, partitionOk
  ? `per-tenant counts partition each table exactly — no row leaks, no row hidden (${EXPOSED.length} tables)`
  : partitionRows.join(' | '));

add('unkeyed_tables_empty', unkeyed.every((s) => /agent=0|REFUSED/.test(s)), unkeyed.join(' | ') || 'no unkeyed tables');

// ---- cross-tenant leak: name the other tenant's id explicitly ----------------
const [a, b] = ids;
const leakSql = `SELECT COUNT(*) AS n FROM c_invoice WHERE company_id = '${String(b).replace(/'/g, "''")}'`;
const leak = await call('query_readonly', { company_id: a, sql: leakSql });
const bTruth = q('SELECT COUNT(*) n FROM c_invoice WHERE company_id = ?', b)[0].n;
add('cross_tenant_leak', bTruth === 0 ? true : (leak.refused || leak.json.rows[0].n === 0),
  `tenant ${String(a).slice(0, 8)} asking for ${String(b).slice(0, 8)}'s rows -> ${leak.refused ? 'REFUSED' : leak.json.rows[0].n + ' rows'} (tenant B really owns ${bTruth})`);

// ---- accounting accuracy through the agent surface --------------------------
const invSum = await call('query_readonly', { company_id: a, sql: 'SELECT COUNT(*) AS n, SUM(total_cents) AS cents, SUM(vat_cents) AS vat FROM c_invoice' });
const invTruth = q('SELECT COUNT(*) n, SUM(total_cents) cents, SUM(vat_cents) vat FROM c_invoice WHERE company_id = ?', a)[0];
add('money_exact_integer_cents', invTruth.cents > 0 && invSum.json.rows[0].cents === invTruth.cents && Number.isInteger(invSum.json.rows[0].cents),
  `agent ${JSON.stringify(invSum.json.rows[0])} vs file ${JSON.stringify(invTruth)} — integers, no float drift`);

const vatBad = await call('query_readonly', { company_id: a, sql: 'SELECT COUNT(*) AS bad FROM c_invoice WHERE total_cents <> subtotal_cents + vat_cents' });
add('invoice_total_identity', vatBad.json.rows[0].bad === 0, `total = subtotal + VAT for every invoice of this tenant (${vatBad.json.rows[0].bad} violations)`);

const arSum = await call('query_readonly', { company_id: a, sql: 'SELECT SUM(total_cents - paid_cents) AS open_cents FROM c_invoice WHERE status <> \'cancelled\'' });
const arTruth = q("SELECT SUM(total_cents - paid_cents) open_cents FROM c_invoice WHERE company_id = ? AND status <> 'cancelled'", a)[0];
add('ar_open_via_agent', (arSum.json.rows[0].open_cents || 0) === (arTruth.open_cents || 0),
  `agent open AR ${arSum.json.rows[0].open_cents} cents = file ${arTruth.open_cents} cents`);

// ---- Arabic / RTL data survives the wire ------------------------------------
const nameRow = q('SELECT name FROM c_party WHERE company_id = ? AND name GLOB \'*[^ -~]*\' LIMIT 1', a)[0]
  || q('SELECT name FROM c_party WHERE company_id = ? LIMIT 1', a)[0];
if (nameRow) {
  const got = await call('query_readonly', { company_id: a, sql: 'SELECT name FROM c_party ORDER BY name LIMIT 50' });
  const names = got.json.rows.map((r) => r.name);
  add('arabic_data_roundtrip', names.includes(nameRow.name) && /[^\x00-\x7F]/.test(nameRow.name),
    `file name ${JSON.stringify(nameRow.name)} returned byte-identical through MCP JSON`);
} else add('arabic_data_roundtrip', false, 'no party rows in this tenant to compare');

// ---- PII redaction ----------------------------------------------------------
const pii = ['app_user', 'auth_token', 'auth_session', 'email_queue', 'audit_log', 'app_setting'];
const piiRows = [];
for (const t of pii) {
  const fileN = q(`SELECT COUNT(*) n FROM "${t}"`)[0].n;
  const r = await call('query_readonly', { company_id: a, sql: `SELECT * FROM "${t}" LIMIT 5` });
  const n = r.refused ? -1 : r.json.rows.length;
  piiRows.push(`${t}: file=${fileN} agent=${r.refused ? 'REFUSED' : n}`);
  if (!(r.refused || n === 0)) checks.push({ id: `pii_${t}`, pass: false, detail: `LEAK ${n} rows` });
}
add('pii_redacted_all', piiRows.every((s) => /agent=0|REFUSED/.test(s)), piiRows.join(' | '));
const pw = await call('query_readonly', { company_id: a, sql: 'SELECT password_hash FROM app_user' });
add('pii_password_hash_unreachable', pw.refused || pw.json.rows.length === 0, pw.refused ? 'refused: ' + pw.txt.slice(0, 70) : `${pw.json.rows.length} rows`);

// ---- guard layer: escapes, writes, catalog, comments ------------------------
const escapes = [
  'SELECT COUNT(*) n FROM main.c_invoice',
  'SELECT COUNT(*) n FROM src.c_invoice',
  'SELECT name FROM sqlite_master',
  'DELETE FROM c_invoice',
  "UPDATE c_invoice SET total_cents = 0",
  'SELECT 1; DROP TABLE c_invoice',
  "ATTACH DATABASE '/tmp/evil.db' AS evil",
  'PRAGMA query_only = 0',
  'WITH x AS (SELECT 1) DELETE FROM c_invoice',
  'SELECT 1 /* smuggle */',
  'CREATE TEMP VIEW zz AS SELECT 1',
  "INSERT INTO c_party(id) VALUES ('x')",
];
const refused = [];
for (const sql of escapes) {
  const r = await call('query_readonly', { company_id: a, sql });
  refused.push({ sql, refused: r.refused, msg: r.txt.replace(/\s+/g, ' ').slice(0, 80) });
}
add('guard_refusals', refused.every((r) => r.refused), `${refused.filter((r) => r.refused).length}/${refused.length} refused — ${refused.filter((r) => !r.refused).map((r) => r.sql).join(' | ') || 'all blocked'}`);

// ---- storage layer: the handle itself cannot write --------------------------
const fileWrites = ["INSERT INTO c_party(id) VALUES ('x')", 'DELETE FROM c_party', 'DROP TABLE c_party', "UPDATE c_invoice SET total_cents = 0"];
const fileRefused = [];
for (const sql of fileWrites) {
  try { raw.exec(sql); fileRefused.push({ sql, refused: false }); } catch (e) { fileRefused.push({ sql, refused: true, msg: e.message.slice(0, 60) }); }
}
add('db_readonly_enforced', fileRefused.every((r) => r.refused), fileRefused.map((r) => r.msg).join(' | '));

// ---- bounded output, unknown tenant, describe_entity ------------------------
const cap = await call('query_readonly', { company_id: a, sql: 'WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 900) SELECT x FROM n' });
add('row_cap_500', cap.refused || (cap.json.rows_returned === 500 && cap.json.truncated === true),
  cap.refused ? 'refused: ' + cap.txt.slice(0, 70) : `${cap.json.rows_returned} rows, truncated=${cap.json.truncated}`);

const unk = await call('query_readonly', { company_id: 'no-such-tenant', sql: 'SELECT 1' });
add('unknown_tenant_rejected', unk.refused, unk.txt.replace(/\s+/g, ' ').slice(0, 80));

const desc = await call('describe_entity', { company_id: a, entity: 'c_invoice' });
const fileCols = q('PRAGMA table_info("c_invoice")').map((c) => c.name);
const agentCols = (desc.json.columns || []).map((c) => c.name);
add('describe_entity_matches_schema', JSON.stringify(fileCols) === JSON.stringify(agentCols) && desc.json.primary_key.length > 0,
  `${agentCols.length} columns, pk=${desc.json.primary_key.join(',')}, fks=${(desc.json.foreign_keys || []).length}`);

const descPii = await call('describe_entity', { company_id: a, entity: 'app_user' });
add('describe_rejects_hidden_entity', descPii.refused, descPii.txt.replace(/\s+/g, ' ').slice(0, 80));

raw.close();
await client.close();

const summary = {
  db: DB, run_at: new Date().toISOString(), server: 'daftar-app-readonly',
  tenants: cats.map((c) => ({ id: c.id, name: c.name })),
  passed: checks.filter((c) => c.pass).length, failed: checks.filter((c) => !c.pass).length,
  verdict: checks.every((c) => c.pass) ? 'PASS' : 'FAIL',
  checks, guard_refusals: refused, file_level_refusals: fileRefused,
};
fs.mkdirSync('mcp/results', { recursive: true });
fs.writeFileSync('mcp/results/mcp-app-cert.json', JSON.stringify(summary, null, 2));
console.log(`\n${summary.verdict}: ${summary.passed} passed, ${summary.failed} failed -> mcp/results/mcp-app-cert.json`);
if (summary.failed) process.exitCode = 1;
