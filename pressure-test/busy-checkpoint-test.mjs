// Busy-checkpoint durability test: a committed, acknowledged invoice must survive
// SIGKILL even when an open reader makes the post-COMMIT wal_checkpoint(FULL)
// incomplete. Also measures whether the checkpoint blocks the HTTP response.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { api, freePort, startServer, stopServer, PT } from './lib.mjs';

const req = createRequire(path.join(PT, '..', 'app-auth', 'package.json'));
const Database = req('better-sqlite3');

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const dir = path.join(PT, 'db', `busy-${stamp}`);
fs.mkdirSync(dir, { recursive: true });
const dbPath = path.join(dir, 'app.sqlite');
const dataDir = path.join(dir, 'data');
const outbox = path.join(dir, 'outbox');
const logFile = path.join(PT, 'logs', `busy-${stamp}.log`);

/* ---- 1. seed the owner account while no server owns the database -------- */
process.env.DAFTAR_DB = 'sqlite';
process.env.DAFTAR_SQLITE_PATH = dbPath;
process.env.DAFTAR_DATA_DIR = dataDir;
const dbm = await import('../app-auth/src/db.js');
const { hashPassword, sha256 } = await import('../app-auth/src/util.js');
const token = 'busy-token-' + sha256(String(Math.random())).slice(0, 24);
const pw = hashPassword('BusyTest#2026');
const soon = new Date(Date.now() + 3600000).toISOString();
await dbm.query(`INSERT INTO app_user (id, full_name, email, email_normalized, email_verified_at, password_hash, locale, status)
  VALUES ('busy-owner','Busy Owner','busy@local.test','busy@local.test',$1,$2,'ar','active')`, [new Date().toISOString(), pw]);
await dbm.query(`INSERT INTO auth_session (id, user_id, company_id, token_hash, label, remember, expires_at)
  VALUES ('busy-sess','busy-owner',NULL,$1,'busy',1,$2)`, [sha256(token), soon]);
await dbm.pool.end();

/* ---- 2. boot the server (it becomes the owner) -------------------------- */
const port = await freePort();
let srv = await startServer({ dbPath, port, scale: 1000, outbox, logFile, dataDir });
const co = await api(srv.base, 'POST', '/api/companies', { token, body: { name: 'Busy Test Co', locale: 'ar', currency: 'SAR' } });
if (co.status !== 201) throw new Error('company ' + co.status + ' ' + co.text.slice(0, 200));
const cid = co.json.company.id;
await api(srv.base, 'POST', '/api/auth/switch-company', { token, body: { companyId: cid } });
const inv = (id) => ({ entity: 'invoices', records: [{ id, data: { number: 'B-' + id, date: '2026-12-15', due: '2026-12-31', customer: 'C', customerId: 'c1', vat: 15, total: 1150, items: [{ product: 'P', qty: 1, price: 1000, total: 1000 }] } }] });
const save = (body) => api(srv.base, 'POST', '/api/state/records', { token, body });
const first = await save(inv('busy-0'));
if (first.status !== 200) throw new Error('first invoice ' + first.status + ' ' + first.text.slice(0, 200));

/* ---- 3. hold an open read transaction (blocks checkpoint backfill) ------ */
const reader = new Database(dbPath, { readonly: true, fileMustExist: true });
reader.exec('BEGIN');
reader.prepare('SELECT count(*) AS n FROM sqlite_master').get();
const walBefore = fs.existsSync(dbPath + '-wal') ? fs.statSync(dbPath + '-wal').size : 0;

/* ---- 4. acknowledged write while the checkpoint cannot complete --------- */
const t0 = Date.now();
const second = await save(inv('busy-1'));
const ms = Date.now() - t0;
const ack = second.status === 200 && second.json?.ok === true;
const checkpointOut = (() => { try { return reader.pragma('wal_checkpoint(FULL)'); } catch (e) { return String(e.message); } })();
reader.exec('COMMIT');
reader.close();

/* ---- 5. SIGKILL the server, restart, verify the acked row ---------------- */
const pid = srv.child.pid;
try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
await new Promise((r) => setTimeout(r, 500));
srv = await startServer({ dbPath, port, scale: 1000, outbox, logFile, dataDir });
const state = await api(srv.base, 'GET', '/api/state', { token });
const present = Boolean(state.json?.records?.invoices?.some?.((r) => r.id === 'busy-1') || JSON.stringify(state.json).includes('busy-1'));
const raw = new Database(dbPath, { readonly: true });
const rows = raw.prepare("SELECT company_id, id, total_cents FROM c_invoice WHERE id IN ('busy-0','busy-1') ORDER BY id").all();
const journals = raw.prepare("SELECT count(*) AS n FROM c_journal_entry WHERE company_id = ?").get(cid);
const integrity = raw.pragma('integrity_check');
const fk = raw.pragma('foreign_key_check');
raw.close();
await stopServer(srv.child);

const out = {
  status: 'completed', stamp, dbPath,
  ackStatus: second.status, ackOk: ack, ackLatencyMs: ms,
  walBefore, checkpointFromReader: checkpointOut,
  presentAfterSigkillRestart: present, cInvoiceRows: rows, journalEntries: journals.n,
  integrity: integrity[0]?.integrity_check, foreignKeyViolations: fk.length,
};
fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
process.exit(present && ack && rows.length === 2 && integrity[0]?.integrity_check === 'ok' && fk.length === 0 ? 0 : 1);
