// Headless verification of the PACKAGED macOS build.
//
// Starts the backend that ships inside "Daftar 2.app" (same Electron binary,
// same Resources/app-auth tree, same native better-sqlite3 build) with
// ELECTRON_RUN_AS_NODE, so no window is ever opened. Then:
//   1. registers + verifies + logs in through the packaged API
//   2. runs scripts/verify-packaged-reports.mjs against it (21 checks)
//   3. exits non-zero on any failure
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';

import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
// Resolve the packaged bundle from the repo layout; DAFTAR_PKG_APP overrides it
// so the same script can check a DMG-installed copy anywhere on disk.
const APP = process.env.DAFTAR_PKG_APP
  || path.resolve(here, '../../app/release/Daftar 2-darwin-x64/Daftar 2.app');
const ELEC = path.join(APP, 'Contents/MacOS/Daftar 2');
const RES = path.join(APP, 'Contents/Resources');
const SERVER = path.join(RES, 'app-auth/src/server.js');
const MODULE = path.join(RES, 'app-auth/node_modules/better-sqlite3');
const DATA = process.env.DAFTAR_PKG_DATA || path.join(process.env.TMPDIR || '/tmp', 'daftar-pkg-verify');
const out = [];

for (const p of [ELEC, SERVER, MODULE]) {
  if (!fs.existsSync(p)) { console.error('MISSING', p); process.exit(2); }
}
fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(path.join(DATA, 'mail'), { recursive: true });

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const child = spawn(ELEC, [SERVER], {
  env: {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    PORT: String(PORT),
    APP_URL: BASE,
    API_URL: BASE,
    DAFTAR_DB: 'sqlite',
    DAFTAR_SQLITE_PATH: path.join(DATA, 'daftar2.sqlite'),
    DAFTAR_SQLITE_MODULE: MODULE,
    OUTBOX_DIR: path.join(DATA, 'mail'),
    NODE_ENV: 'production',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.on('data', (d) => out.push(String(d)));
child.stderr.on('data', (d) => out.push(String(d)));

const api = async (method, url, { token, body } = {}) => {
  const res = await fetch(BASE + url, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
};

let health = null;
for (let i = 0; i < 150; i += 1) {
  try {
    const r = await api('GET', '/api/health');
    if (r.status === 200) { health = r.json; break; }
  } catch {}
  await sleep(200);
}
if (!health) {
  console.error('packaged server never became healthy');
  console.error(out.join('').slice(-4000));
  child.kill('SIGKILL');
  process.exit(2);
}
console.log('PACKAGED HEALTH', JSON.stringify(health));

const email = `pkg${Date.now().toString(36)}@daftar-test.local`;
const password = 'PkgVerify-2026!pass';
const reg = await api('POST', '/api/auth/register', { body: { fullName: 'Pack Verify', email, password, locale: 'ar' } });
console.log('REGISTER', reg.status);
if (reg.status !== 200 && reg.status !== 201) { console.log(reg.text.slice(0, 400)); child.kill('SIGKILL'); process.exit(2); }

const mailDir = path.join(DATA, 'mail');
let mail = null;
for (let i = 0; i < 40 && !mail; i += 1) {
  const files = fs.existsSync(mailDir) ? fs.readdirSync(mailDir).filter((f) => f.endsWith('.json')).sort() : [];
  if (files.length) mail = JSON.parse(fs.readFileSync(path.join(mailDir, files[files.length - 1]), 'utf8'));
  if (!mail) await sleep(150);
}
const url = mail?.vars?.url || mail?.meta?.url || '';
const token = (String(url).match(/token=([A-Za-z0-9._~-]+)/) || [])[1];
console.log('VERIFY TOKEN', token ? `${token.slice(0, 8)}… (${token.length} chars)` : 'MISSING');
if (!token) { console.log(String(mail).slice(0, 500)); child.kill('SIGKILL'); process.exit(2); }

const ver = await api('POST', '/api/auth/verify', { body: { token } });
console.log('VERIFY', ver.status, ver.json?.ok);
const login = await api('POST', '/api/auth/login', { body: { email, password } });
console.log('LOGIN', login.status);
if (login.status !== 200 || !login.json?.token) { console.log(login.text.slice(0, 400)); child.kill('SIGKILL'); process.exit(2); }

const ok = await new Promise((resolve) => {
  const p = spawn(process.execPath, [
    '/Users/tariqalagha/Documents/Craft Anything/Daftar-2/app-auth/scripts/verify-packaged-reports.mjs',
    BASE, login.json.token,
  ], { stdio: 'inherit' });
  p.on('exit', (code) => resolve(code === 0));
});

child.kill('SIGKILL');
console.log(ok ? 'PACKAGED REPORTS: PASS' : 'PACKAGED REPORTS: FAIL');
process.exit(ok ? 0 : 1);
