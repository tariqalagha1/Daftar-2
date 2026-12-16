// Post-run reconciliation verification for the completed 60-minute benchmark.
// The run's own final report call for company 0 timed out (HTTP status 0) while
// every database measurement matched. Re-open that same database, re-request
// the trial balance with a generous timeout, and reconcile directly from SQLite.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { AUTH, PT, startServer, stopServer, freePort, api } from './lib.mjs';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i >= 0 ? process.argv[i + 1] : d; };
const DB = arg('db', '');
const OUT = arg('out', path.join(PT, 'results', `bench-reconcile-verify-${Date.now()}.json`));
const requireA = createRequire(path.join(AUTH, 'package.json'));
const Database = requireA('better-sqlite3');
const roAll = (sql, ...p) => { const d = new Database(DB, { readonly: true, fileMustExist: true }); d.pragma('query_only=ON'); try { return d.prepare(sql).all(...p); } finally { d.close(); } };
const roOne = (sql, ...p) => { const d = new Database(DB, { readonly: true, fileMustExist: true }); d.pragma('query_only=ON'); try { return d.prepare(sql).get(...p); } finally { d.close(); } };

const companies = roAll("SELECT id, name, created_at FROM company ORDER BY created_at");
const srv = await startServer({ dbPath: DB, port: await freePort(), scale: 1000, dataDir: path.join(path.dirname(DB), 'data'), logFile: path.join(path.dirname(DB), 'logs', 'verify.log') });
const lg = await api(srv.base, 'POST', '/api/auth/login', { body: { email: 'bench-u1@bench.local', password: 'Bench#2026#Pass' } });
const token = lg.json?.token || lg.json?.session?.token;
if (!token) throw new Error(`login failed: ${lg.status} ${lg.text.slice(0, 200)}`);
const results = [];
const ledger = roAll(`SELECT company_id,
    SUM(debit_cents) AS debit, SUM(credit_cents) AS credit,
    (SELECT COUNT(*) FROM c_journal_entry e WHERE e.company_id = l.company_id AND e.posted = 1) AS postedEntries,
    (SELECT COUNT(*) FROM c_journal_entry e WHERE e.company_id = l.company_id) AS entries
  FROM c_journal_line l GROUP BY company_id`);
const invMismatch = roAll(`SELECT i.company_id, i.id, i.total_cents, SUM(l.total_cents) AS lineSum, COUNT(l.id) AS n
  FROM c_invoice i LEFT JOIN c_invoice_line l ON l.company_id = i.company_id AND l.invoice_id = i.id
  GROUP BY i.company_id, i.id HAVING lineSum IS NULL OR lineSum <> i.total_cents OR n = 0`);
const dupPosts = roAll(`SELECT company_id, doc_id, COUNT(*) n FROM c_doc_post GROUP BY company_id, doc_id HAVING n > 1`);
const purchasesNoLine = roOne(`SELECT COUNT(*) n FROM c_purchase p WHERE NOT EXISTS (SELECT 1 FROM c_purchase_line l WHERE l.company_id = p.company_id AND l.purchase_id = p.id)`).n;
const stock = roAll(`SELECT company_id, qty_milli FROM c_product WHERE id = 'prd-1'`);
let allBalanced = true;
for (const co of companies) {
  const sw = await api(srv.base, 'POST', '/api/auth/switch-company', { token, body: { companyId: co.id } });
  const tb = await api(srv.base, 'GET', '/api/reports/trial-balance?from=2026-01-01&to=2026-12-31', { token, timeout: 90000 });
  const debit = tb.json?.totals?.debit ?? tb.json?.totalDebit;
  const credit = tb.json?.totals?.credit ?? tb.json?.totalCredit;
  const balanced = tb.status === 200 && debit !== undefined && String(debit) === String(credit);
  if (!balanced) allBalanced = false;
  const lrow = ledger.find((x) => x.company_id === co.id) || {};
  results.push({
    companyId: co.id, switchStatus: sw.status, reportStatus: tb.status, debit, credit, reportBalanced: balanced,
    sqlDebit: lrow.debit, sqlCredit: lrow.credit, sqlBalanced: lrow.debit === lrow.credit && lrow.debit > 0,
    entries: lrow.entries, postedEntries: lrow.postedEntries, postedEqualsEntries: lrow.entries === lrow.postedEntries,
  });
}
const integrity = roOne('PRAGMA integrity_check');
const fk = roAll('PRAGMA foreign_key_check');
const out = {
  at: new Date().toISOString(), db: DB,
  ok: allBalanced && results.every((r) => r.sqlBalanced && r.postedEqualsEntries) &&
    invMismatch.length === 0 && dupPosts.length === 0 && purchasesNoLine === 0 &&
    Object.values(integrity)[0] === 'ok' && fk.length === 0,
  allTrialBalanceReportsBalanced: allBalanced,
  companies: results,
  ledgerDirect: ledger,
  invoiceHeaderVsLinesMismatches: invMismatch,
  duplicateDocPostings: dupPosts,
  purchasesWithoutLines: purchasesNoLine,
  stockPerCompany: stock,
  integrity: Object.values(integrity)[0], foreignKeyViolations: fk.length,
};
await stopServer(srv.child, 'SIGTERM');
fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
console.log(JSON.stringify({ ok: out.ok, allReportsBalanced: allBalanced, mismatches: invMismatch.length, dupPosts: dupPosts.length, purchasesNoLine, integrity: out.integrity, fk: fk.length, out: OUT }));
process.exit(out.ok ? 0 : 1);
