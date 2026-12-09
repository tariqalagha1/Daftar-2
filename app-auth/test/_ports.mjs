/**
 * Dynamic test ports + a single-run lock.
 *
 * Tests used to bind fixed ports (8791…8801) and collided whenever two suites
 * ran at once: the second server failed to bind and the run reported a bogus
 * "harness: fetch failed" instead of a real assertion result.
 *
 * freePort(preferred) returns `preferred` when it is actually free, otherwise
 * the next free port above it, so parallel runs never share a socket.
 */
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

export function isFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
}

export async function freePort(preferred, span = 200) {
  for (let p = preferred; p < preferred + span; p += 1) {
    // eslint-disable-next-line no-await-in-loop
    if (await isFree(p)) return p;
  }
  throw new Error(`no free port in ${preferred}..${preferred + span}`);
}

/**
 * Single-run lock, keyed by suite name. A stale lock (older than 30 min, or held
 * by a dead pid) is reclaimed instead of blocking forever.
 */
export function acquireLock(name, { ttlMs = 30 * 60 * 1000 } = {}) {
  const dir = process.env.TEST_LOCK_DIR || path.join(here, '..', 'data');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `.test-run-${name}.lock`);
  const now = Date.now();
  try {
    const stat = fs.statSync(file);
    const raw = fs.readFileSync(file, 'utf8');
    const [pid, at] = raw.split(':').map(Number);
    const alive = pid ? (() => { try { process.kill(pid, 0); return true; } catch { return false; } })() : false;
    if (now - stat.mtimeMs > ttlMs || !alive || !Number.isFinite(at)) {
      fs.unlinkSync(file);
    } else {
      console.error(`another ${name} run is active (pid ${pid}); waiting is not supported — rerun when it finishes`);
      process.exit(75);
    }
  } catch { /* no lock yet */ }
  fs.writeFileSync(file, `${process.pid}:${now}`);
  const release = () => { try { fs.unlinkSync(file); } catch { /* gone */ } };
  process.on('exit', release);
  process.on('SIGINT', () => { release(); process.exit(130); });
  process.on('SIGTERM', () => { release(); process.exit(143); });
  return release;
}

export default { freePort, isFree, acquireLock };
