import pg from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

pg.types.setTypeParser(1184, (v) => (v === null ? null : new Date(v).toISOString())); // timestamptz

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: Number(process.env.PG_POOL_MAX || 10),
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
});

pool.on('error', (err) => {
  console.error('[db] idle client error:', err.message);
});

export const query = (text, params) => pool.query(text, params);

/**
 * Run a callback inside a transaction.
 * When `companyId` is given, the tenant context is set for the transaction so
 * PostgreSQL row-level security on tenant_record can enforce isolation even if
 * application code forgets a WHERE clause.
 */
export async function withTransaction(fn, companyId = null) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (companyId) {
      await client.query("SELECT set_config('daftar.company_id', $1, true)", [companyId]);
    } else {
      await client.query("SELECT set_config('daftar.company_id', '', true)");
    }
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* connection already broken */ }
    throw err;
  } finally {
    client.release();
  }
}

export async function migrate() {
  const sql = fs.readFileSync(path.join(config.root, 'db', 'schema.sql'), 'utf8');
  await pool.query(sql);
  return true;
}
