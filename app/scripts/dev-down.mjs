#!/usr/bin/env node
/** dev-down.mjs — stop the local stack started by dev-up.mjs. */
import fs from 'node:fs';
import path from 'node:path';

const devDir = process.env.DAFTAR_DEV_DIR || '/tmp/daftar-m01/dev';
const runFile = path.join(devDir, 'run.json');
const lockFile = path.join(devDir, 'dev.lock');

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const stopped = [];

if (fs.existsSync(runFile)) {
  const run = JSON.parse(fs.readFileSync(runFile, 'utf8'));
  for (const [name, pid] of Object.entries(run.pids || {})) {
    if (pid && alive(pid)) {
      try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch {} }
      stopped.push({ name, pid });
    }
  }
  fs.rmSync(runFile, { force: true });
}
fs.rmSync(lockFile, { force: true });
console.log(JSON.stringify({ ok: true, stopped }, null, 2));
