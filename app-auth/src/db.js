/**
 * Database entry point. Two engines, one contract:
 *
 *   DAFTAR_DB=postgres  (default) -> src/db-pg.js       (original deployment)
 *   DAFTAR_DB=sqlite              -> src/db-sqlite.js   (desktop application)
 *
 * The PostgreSQL files, schema and migration scripts are untouched, so the
 * rollback baseline stays exactly as shipped.
 */
const engine = String(process.env.DAFTAR_DB || 'postgres').toLowerCase();
if (engine !== 'sqlite' && engine !== 'postgres') {
  throw new Error(`DAFTAR_DB must be 'sqlite' or 'postgres', got '${engine}'`);
}

const impl = engine === 'sqlite'
  ? await import('./db-sqlite.js')
  : await import('./db-pg.js');

export const pool = impl.pool;
export const query = impl.query;
export const withTransaction = impl.withTransaction;
export const migrate = impl.migrate;
export const close = impl.close || (() => impl.pool.end());
export const ENGINE = engine;
