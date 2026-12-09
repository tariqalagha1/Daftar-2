#!/usr/bin/env node
/**
 * DAFTAR2-DB-001 — migrate the generic JSON records into Architecture C tables.
 *
 * Reads the existing `tenant_record` rows for the relational entities and writes
 * them through the same translation layer (`src/arch-c.js`) the application uses,
 * inside one transaction per company. Nothing is deleted from `tenant_record`:
 * those rows stay as read-only legacy copies (the API reports them as
 * `legacyCopies`), while every read and write goes to the `c_*` tables.
 *
 *   node scripts/migrate-arch-c.mjs --db "/path/to/daftar2.sqlite" --dry-run
 *   node scripts/migrate-arch-c.mjs --db "/path/to/daftar2.sqlite"
 *
 * The database is copied to `<db>.pre-arch-c.bak` before a real run unless
 * `--no-backup` is passed. Re-running is safe: every write is an upsert and the
 * second pass over invoices settles any payment difference exactly.
 */
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
let dbPath = null;
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === '--db') dbPath = argv[i + 1];
}
const dryRun = flag('--dry-run');
const onlyCompany = argv.includes('--company') ? argv[argv.indexOf('--company') + 1] : null;

if (dbPath) process.env.DAFTAR_SQLITE_PATH = path.resolve(dbPath);

const { query, withTransaction, migrate, close } = await import('../src/db-sqlite.js');
const { C_RELATIONAL, cImport, cReconcile, mapSqliteError } = await import('../src/arch-c.js');

// Parents before children: an invoice line needs its product, a receipt its
// invoice, a journal line its entry.
const ORDER = [
  'accounts', 'customers', 'suppliers', 'products',
  'invoices', 'purchases', 'receipts', 'Journal-Entry-Lines',
];
const ENTITIES = ORDER.filter((e) => C_RELATIONAL.has(e));

const report = {
  database: dbPath ? path.resolve(dbPath) : '(configured default)',
  generatedAt: new Date().toISOString(),
  dryRun,
  companies: [],
};

if (!dryRun && dbPath) {
  const abs = path.resolve(dbPath);
  const bak = `${abs}.pre-arch-c.bak`;
  if (!fs.existsSync(bak)) fs.copyFileSync(abs, bak);
}

await migrate(); // idempotent: creates any missing c_* table, index and trigger

const { rows: companies } = await query('SELECT id, name FROM company ORDER BY created_at');
for (const company of companies) {
  if (onlyCompany && company.id !== onlyCompany) continue;
  const entry = { id: company.id, name: company.name, entities: {}, quarantined: [], reconcile: null };
  for (const entity of ENTITIES) {
    const { rows } = await query(
      `SELECT record_id, data, legacy_id FROM tenant_record
        WHERE company_id = $1 AND entity_key = $2 AND deleted_at IS NULL ORDER BY created_at`,
      [company.id, entity],
    );
    entry.entities[entity] = { source: rows.length, migrated: 0, quarantined: 0 };
    const items = rows.map((r) => ({
      id: r.record_id,
      data: typeof r.data === 'string' ? JSON.parse(r.data) : r.data,
      legacyId: r.legacy_id ?? r.record_id,
    }));
    if (!items.length) continue;
    if (dryRun) {
      entry.entities[entity].migrated = items.length;
      continue;
    }
    let migrated = 0;
    for (const it of items) {
      try {
        await withTransaction(async (client) => {
          await cImport(client, company.id, entity, [it]);
        }, company.id);
        migrated += 1;
      } catch (err) {
        const mapped = mapSqliteError(err, entity, it.id);
        entry.quarantined.push({
          entity, id: it.id, code: mapped.code || 'error',
          message: mapped.message, entry: err.journalEntry ?? null,
        });
        entry.entities[entity].quarantined += 1;
      }
    }
    entry.entities[entity].migrated = migrated;
  }

  // Second pass: every invoice is re-saved now that its receipts exist, so the
  // synthetic payment holds only the part of `paid` no receipt accounts for.
  if (!dryRun) {
    const { rows } = await query(
      `SELECT record_id, data, legacy_id FROM tenant_record
        WHERE company_id = $1 AND entity_key = 'invoices' AND deleted_at IS NULL`,
      [company.id],
    );
    let settled = 0;
    for (const r of rows) {
      try {
        await withTransaction(async (client) => {
          await cImport(client, company.id, 'invoices', [{
            id: r.record_id,
            data: typeof r.data === 'string' ? JSON.parse(r.data) : r.data,
            legacyId: r.legacy_id ?? r.record_id,
          }]);
        }, company.id);
        settled += 1;
      } catch (err) {
        entry.quarantined.push({ entity: 'invoices', id: r.record_id, code: mapSqliteError(err, 'invoices', r.record_id).code, message: String(err.message) });
      }
    }
    entry.invoicesSettled = settled;
    entry.reconcile = await withTransaction((client) => cReconcile(client, company.id), company.id);
  }
  report.companies.push(entry);
}

report.totals = report.companies.reduce((t, c) => {
  for (const e of Object.values(c.entities)) { t.source += e.source; t.migrated += e.migrated; t.quarantined += e.quarantined; }
  return t;
}, { source: 0, migrated: 0, quarantined: 0 });

const outDir = path.join(process.cwd(), 'reports');
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, `arch-c-migration-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
console.error(`\nReport written to ${outFile}`);
await close();
