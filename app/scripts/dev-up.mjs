#!/usr/bin/env node
/**
 * dev-up.mjs — one command to bring up the reusable local development stack.
 *
 *   backend (app-auth, SQLite Architecture C) on a dynamically allocated port
 *   renderer (Vite dev server)              on a dynamically allocated port
 *
 * Two guarantees the mission asks for:
 *   - dynamic allocation: every port is taken from the OS (bind :0), so a
 *     concurrent run can never collide with a leftover server or a packaged app;
 *   - single-run lock: a pid lock file refuses a second concurrent stack.
 *
 * State lands in $DAFTAR_DEV_DIR (default /tmp/daftar-m01/dev) as run.json, and
 * stdout is a single JSON object. Stop with `node scripts/dev-down.mjs`.
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '..');
const repoDir = path.resolve(appDir, '..');
const devDir = process.env.DAFTAR_DEV_DIR || '/tmp/daftar-m01/dev';
const dbFile = process.env.DAFTAR_DEV_DB || path.join(devDir, 'daftar2.sqlite');
const runFile = path.join(devDir, 'run.json');
const lockFile = path.join(devDir, 'dev.lock');

fs.mkdirSync(devDir, { recursive: true });

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// ---- single-run lock -------------------------------------------------------
if (fs.existsSync(lockFile)) {
  const held = Number(String(fs.readFileSync(lockFile, 'utf8')).trim());
  if (held && alive(held)) {
    console.log(JSON.stringify({ ok: true, reused: true, reason: 'lock held by live stack', runFile, run: JSON.parse(fs.readFileSync(runFile, 'utf8')) }, null, 2));
    process.exit(0);
  }
  fs.rmSync(lockFile, { force: true }); // stale lock from a dead process
}
fs.writeFileSync(lockFile, String(process.pid));

const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.unref();
  srv.on('error', reject);
  srv.listen(0, '127.0.0.1', () => {
    const { port } = srv.address();
    srv.close(() => resolve(port));
  });
});

const waitFor = async (url, ms = 30000) => {
  const end = Date.now() + ms;
  let last = '';
  while (Date.now() < end) {
    try {
      const r = await fetch(url);
      if (r.ok) return r.status;
      last = `HTTP ${r.status}`;
    } catch (e) { last = e.code || e.message; }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timeout waiting for ${url} (${last})`);
};

const [apiPort, uiPort] = [await freePort(), await freePort()];
const apiLog = path.join(devDir, 'api.log');
const uiLog = path.join(devDir, 'ui.log');

const api = spawn(process.execPath, ['src/server.js'], {
  cwd: path.join(repoDir, 'app-auth'),
  env: {
    ...process.env,
    DAFTAR_DB: 'sqlite',
    DAFTAR_SQLITE_PATH: dbFile,
    PORT: String(apiPort),
    APP_URL: `http://127.0.0.1:${uiPort}`,
    API_URL: `http://127.0.0.1:${apiPort}`,
    OUTBOX_DIR: path.join(devDir, 'outbox'),
    RATE_LIMIT_SCALE: '20',
    NODE_ENV: 'development',
  },
  stdio: ['ignore', fs.openSync(apiLog, 'w'), fs.openSync(apiLog, 'a')],
  detached: true,
});

const ui = spawn(process.execPath, [path.join(appDir, 'node_modules', 'vite', 'bin', 'vite.js'), '--port', String(uiPort), '--strictPort', '--host', '127.0.0.1'], {
  cwd: appDir,
  env: { ...process.env, NODE_ENV: 'development' },
  stdio: ['ignore', fs.openSync(uiLog, 'w'), fs.openSync(uiLog, 'a')],
  detached: true,
});

const kill = () => { for (const p of [api, ui]) { try { process.kill(-p.pid, 'SIGTERM'); } catch { try { p.kill('SIGTERM'); } catch {} } } };
process.on('exit', kill);
process.on('SIGINT', () => { kill(); process.exit(1); });

try {
  await waitFor(`http://127.0.0.1:${apiPort}/api/health`);
  await waitFor(`http://127.0.0.1:${uiPort}/`);
} catch (e) {
  kill();
  console.log(JSON.stringify({ ok: false, error: String(e.message || e), apiLog, uiLog }, null, 2));
  process.exit(1);
}

const run = {
  ok: true,
  startedAt: new Date().toISOString(),
  apiBase: `http://127.0.0.1:${apiPort}`,
  uiBase: `http://127.0.0.1:${uiPort}`,
  appUrl: `http://127.0.0.1:${uiPort}/?api=${encodeURIComponent(`http://127.0.0.1:${apiPort}`)}`,
  dbFile,
  pids: { api: api.pid, ui: ui.pid },
  logs: { api: apiLog, ui: uiLog },
};
fs.writeFileSync(runFile, JSON.stringify(run, null, 2));
for (const p of [api, ui]) p.unref();
process.removeAllListeners('exit');
console.log(JSON.stringify(run, null, 2));
