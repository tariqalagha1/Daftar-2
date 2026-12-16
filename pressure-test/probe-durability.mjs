// Controlled durability probe: ack -> SIGKILL -> restart -> is the acked row there?
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { PT, AUTH, startServer, stopServer, sleep, api, freePort } from './lib.mjs';

const require = createRequire(path.join(AUTH, 'package.json'));
const Database = require('better-sqlite3');

const name = process.argv[2] || 'probe';
const dir = path.join(PT, 'db', name);
fs.rmSync(dir, { recursive: true, force: true });
const port = await freePort();
const dbPath = path.join(dir, 'app.sqlite');
const dataDir = path.join(dir, 'data');
const outbox = path.join(dir, 'outbox');
const logFile = path.join(PT, 'logs', `${name}.log`);
fs.rmSync(logFile, { force: true });
const srv = await startServer({ dbPath, port, scale: 1000, outbox, logFile, dataDir });

const fxFile = path.join(dir, 'fixture.json');
const code = await new Promise((resolve) => {
  const c = spawn(process.execPath, ['fixture.mjs'], {
    cwd: PT,
    env: { ...process.env, FIXTURE_DB: dbPath, FIXTURE_DATA: dataDir, FIXTURE_OUTBOX: outbox, FIXTURE_BASE: srv.base, FIXTURE_TENANTS: '2', FIXTURE_OUT: fxFile },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  c.on('exit', resolve);
});
if (code !== 0) throw new Error('fixture failed ' + code);
const fixture = JSON.parse(fs.readFileSync(fxFile, 'utf8'));

const counts = (label) => {
  const db = new Database(dbPath, { readonly: true });
  const inv = db.prepare("SELECT count(*) AS n FROM c_invoice WHERE id LIKE 'probe-%'").get().n;
  const cust = db.prepare("SELECT count(*) AS n FROM tenant_record WHERE record_id LIKE 'probe-%'").get().n;
  db.close();
  const sz = (f) => (fs.existsSync(f) ? fs.statSync(f).size : -1);
  console.log(`[${label}] probe invoices=${inv} probe tenant_record=${cust} db=${sz(dbPath)} wal=${sz(dbPath + '-wal')} shm=${sz(dbPath + '-shm')}`);
  return { inv, cust };
};

console.log('tenant keys:', Object.keys(fixture.tenants[0]), 'users:', Object.keys(fixture.tenants[0].users || {}));
counts('after fixture');
const t = fixture.tenants[0];
const token = t.users.accountant?.token || t.users.owner?.token;
const TODAY = new Date().toISOString().slice(0, 10);

const posts = [
  ['invoices', 'probe-inv-1', { number: 'PROBE-1', date: '2026-12-15', due: '2027-01-15', customer: `عميل ${t.cid} 1`, customerId: 'cust-1', vat: 15, total: 115, items: [{ product: `منتج ${t.cid} 1`, qty: 1, price: 100, total: 100 }] }],
  ['customers', 'probe-cust-1', { name: 'Probe Customer', phone: '0501234567', email: 'probe@local', city: 'الرياض', balance: 0 }],
];
const results = [];
for (const [entity, id, data] of posts) {
  const r = await api(srv.base, 'POST', '/api/state/records', { token, body: { entity, records: [{ id, data }] } });
  results.push({ entity, id, status: r.status, body: r.text.slice(0, 160) });
  console.log(`POST ${entity}/${id} -> ${r.status} ${r.text.slice(0, 140)}`);
}
counts('after acks (server alive)');

const pid = srv.child.pid;
srv.child.kill('SIGKILL');
await sleep(400);
console.log('killed server pid', pid, 'exit:', srv.child.exitCode, srv.child.signalCode);
counts('after SIGKILL');

const restarted = await startServer({ dbPath, port, scale: 1000, outbox, logFile, dataDir });
counts('after restart');
const st = await api(restarted.base, 'GET', '/api/state', { token });
const txt = st.text || '';
console.log('GET /api/state ->', st.status, 'has probe-inv-1:', txt.includes('probe-inv-1'), 'has probe-cust-1:', txt.includes('probe-cust-1'));
const inv = await api(restarted.base, 'GET', '/api/invoices/probe-inv-1', { token });
console.log('GET /api/invoices/probe-inv-1 ->', inv.status, inv.text.slice(0, 120));
await stopServer(restarted.child);
await sleep(200);
counts('after graceful stop');
fs.writeFileSync(path.join(dir, 'probe-result.json'), JSON.stringify({ results, today: TODAY }, null, 2));
