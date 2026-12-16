/**
 * Shared helpers for DAFTAR2-PRESSURE-TEST-001.
 * Boots the real app-auth server on an isolated SQLite file and gives the
 * load generators timing + machine-usage primitives. No mocks anywhere.
 */
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '..');
export const AUTH = path.join(ROOT, 'app-auth');
export const PT = HERE;

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const round = (x, d = 2) => (x === null || x === undefined ? null : Number(Number(x).toFixed(d)));

export const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });

const waitHealth = async (base, child, timeoutMs = 30000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (child && child.exitCode !== null) throw new Error(`server exited early code=${child.exitCode}`);
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) {
        const j = await r.json();
        if (j.ok) return Date.now() - t0;
      }
    } catch { /* not up yet */ }
    await sleep(120);
  }
  throw new Error(`server not healthy after ${timeoutMs}ms at ${base}`);
};

export async function startServer({ dbPath, port, scale = 1000, outbox, logFile, dataDir, trustProxy = 'false' }) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.mkdirSync(outbox || path.join(dataDir, 'outbox'), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const env = {
    ...process.env,
    DAFTAR_DB: 'sqlite',
    DAFTAR_SQLITE_PATH: dbPath,
    DAFTAR_DATA_DIR: dataDir,
    OUTBOX_DIR: outbox || path.join(dataDir, 'outbox'),
    PORT: String(port),
    APP_URL: `http://127.0.0.1:${port}`,
    API_URL: `http://127.0.0.1:${port}`,
    RATE_LIMIT_SCALE: String(scale),
    DAFTAR_BACKUP_SCHEDULER: '0',
    SMTP_HOST: '',
    TRUST_PROXY: trustProxy,
    NODE_ENV: 'test',
  };
  const out = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath, ['src/server.js'], { cwd: AUTH, env, stdio: ['ignore', out, out] });
  const base = `http://127.0.0.1:${port}`;
  const bootMs = await waitHealth(base, child);
  return { child, base, port, bootMs };
}

export function stopServer(child, signal = 'SIGTERM') {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) return resolve();
    const done = () => resolve();
    child.once('exit', done);
    try { child.kill(signal); } catch { done(); }
    setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 4000).unref?.();
  });
}

export async function api(base, method, p, { token, body, timeout = 20000 } = {}) {
  const t0 = performance.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeout);
  try {
    const res = await fetch(base + p, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ac.signal,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-JSON body */ }
    return { status: res.status, ok: res.ok, json, text, ms: round(performance.now() - t0, 2) };
  } catch (e) {
    return { status: 0, ok: false, json: null, text: String(e?.message || e), ms: round(performance.now() - t0, 2), error: true };
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------ statistics ------------------------------ */
export function quantile(sorted, q) {
  if (!sorted.length) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((q / 100) * sorted.length) - 1));
  return round(sorted[i]);
}
export function summarize(samples) {
  if (!samples || !samples.length) return { n: 0, p50: null, p95: null, p99: null, max: null, mean: null };
  const s = samples.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  return {
    n: s.length,
    mean: round(s.reduce((a, b) => a + b, 0) / s.length),
    p50: quantile(s, 50),
    p95: quantile(s, 95),
    p99: quantile(s, 99),
    max: round(s[s.length - 1]),
  };
}

/* ---------------------------- machine sampling --------------------------- */
export function procStats(pid) {
  try {
    const out = execFileSync('ps', ['-o', 'rss=,%cpu=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    if (!out) return null;
    const [rssKb, cpu] = out.split(/\s+/).map(Number);
    return { rssMB: round(rssKb / 1024, 1), cpuPct: round(cpu, 1) };
  } catch {
    return null;
  }
}
const dbSize = (dbPath) => {
  let n = 0;
  for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try { n += fs.statSync(f).size; } catch { /* missing */ }
  }
  return n;
};
export function startSampler(pid, dbPath, intervalMs = 1000) {
  let peakRss = 0, peakCpu = 0, last = null;
  const timeline = [];
  const t0 = Date.now();
  const timer = setInterval(() => {
    const s = procStats(pid);
    if (!s) return;
    last = { ...s, dbMB: round(dbSize(dbPath) / 1048576, 2) };
    peakRss = Math.max(peakRss, s.rssMB);
    peakCpu = Math.max(peakCpu, s.cpuPct);
    timeline.push({ t: Math.round((Date.now() - t0) / 1000), ...last });
  }, intervalMs);
  return {
    stop() {
      clearInterval(timer);
      return { peakRssMB: peakRss, peakCpuPct: peakCpu, last, timeline };
    },
  };
}

/* --------------------------- deterministic RNG --------------------------- */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function saveResult(name, stamp, data) {
  const dir = path.join(PT, 'results');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}-${stamp}.json`);
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
  return file;
}
export const stampNow = () => new Date().toISOString().replace(/[:.]/g, '-');
