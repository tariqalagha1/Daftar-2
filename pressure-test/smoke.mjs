import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PT, freePort, startServer, stopServer } from './lib.mjs';

const dir = path.join(PT, 'db', 'smoke');
fs.rmSync(dir, { recursive: true, force: true });
const port = await freePort();
const dbPath = path.join(dir, 'app.sqlite');
const dataDir = path.join(dir, 'data');
const outbox = path.join(dir, 'outbox');
const logFile = path.join(PT, 'logs', 'smoke.log');
fs.rmSync(logFile, { force: true });
const srv = await startServer({ dbPath, port, scale: 1000, outbox, logFile, dataDir });
console.log('booted in', srv.bootMs, 'ms');

const fixtureOut = path.join(dir, 'fixture.json');
const code = await new Promise((resolve) => {
  const c = spawn(process.execPath, ['fixture.mjs'], {
    cwd: PT,
    env: {
      ...process.env,
      FIXTURE_DB: dbPath, FIXTURE_DATA: dataDir, FIXTURE_OUTBOX: outbox, FIXTURE_BASE: srv.base,
      FIXTURE_TENANTS: '2', FIXTURE_OUT: fixtureOut,
    },
    stdio: 'inherit',
  });
  c.on('exit', resolve);
});
console.log('fixture exit', code);
if (fs.existsSync(fixtureOut)) {
  const fx = JSON.parse(fs.readFileSync(fixtureOut, 'utf8'));
  console.log(JSON.stringify(fx.tenants.map((t) => ({ companyId: t.companyId, seed: t.seed })), null, 2));
}
const health = await fetch(`${srv.base}/api/health`).then((r) => r.json());
console.log('health', JSON.stringify(health));
await stopServer(srv.child);
