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

/**
 * Local SMTP capture. Production deliberately has no development outbox, so the
 * verifier exercises the real SMTP delivery path instead of weakening that
 * guarantee. Only a message addressed to THIS registration and carrying the
 * `verify` template may supply the token.
 */
const captures = [];
const smtpServer = net.createServer((sock) => {
  let buf = '';
  let inData = false;
  let authStage = 0;
  let rcpt = [];
  let raw = '';
  const send = (s) => sock.write(`${s}\r\n`);
  send('220 verify.local ESMTP');
  sock.on('data', (chunk) => {
    buf += String(chunk);
    if (authStage) {
      // Base64 credential lines (AUTH LOGIN), never echoed or logged.
      const end = buf.indexOf('\r\n');
      if (end === -1) return;
      buf = buf.slice(end + 2);
      if (authStage === 1) { authStage = 2; send('334 UGFzc3dvcmQ6'); } else { authStage = 0; send('235 2.7.0 Authentication successful'); }
      return;
    }
    let idx;
    while ((idx = buf.indexOf('\r\n')) !== -1) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      if (inData) {
        if (line === '.') {
          inData = false;
          captures.push({ rcpt: [...rcpt], raw });
          raw = ''; rcpt = [];
          send('250 2.0.0 Ok: queued');
        } else {
          raw += `${line.startsWith('..') ? line.slice(1) : line}\r\n`;
        }
        continue;
      }
      const verb = line.split(/\s+/)[0].toUpperCase();
      if (verb === 'EHLO' || verb === 'HELO') { ['250-verify.local', '250-AUTH LOGIN', '250 8BITMIME'].forEach(send); }
      else if (verb === 'AUTH') { authStage = 1; send('334 VXNlcm5hbWU6'); }
      else if (verb === 'MAIL') send('250 2.1.0 Ok');
      else if (verb === 'RCPT') { rcpt.push(line.slice(line.indexOf(':') + 1).replace(/[<>\s]/g, '')); send('250 2.1.5 Ok'); }
      else if (verb === 'DATA') { inData = true; send('354 End data with <CR><LF>.<CR><LF>'); }
      else if (verb === 'RSET') { rcpt = []; raw = ''; send('250 2.0.0 Ok'); }
      else if (verb === 'QUIT') { send('221 2.0.0 Bye'); sock.end(); }
      else send('250 2.0.0 Ok');
    }
  });
  sock.on('error', () => {});
});
const SMTP_PORT = await freePort();
await new Promise((r) => smtpServer.listen(SMTP_PORT, '127.0.0.1', r));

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
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(SMTP_PORT),
    SMTP_USER: 'verify',
    SMTP_PASS: 'verify',
    SMTP_REQUIRE_TLS: 'false',
    SMTP_SECURE: 'false',
    SMTP_FROM_EMAIL: 'no-reply@daftar.app',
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
// Wait for the captured SMTP message addressed to THIS registration and tagged
// with the verify template; any other delivery is ignored rather than mined for
// a token.
const qpDecode = (s) => String(s)
  .replace(/=\r?\n/g, '')
  .replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
const headerOf = (raw, name) => {
  const m = String(raw).match(new RegExp(`^${name}:[ \\t]*(.*(?:\\r?\\n[ \\t].*)*)`, 'im'));
  return m ? m[1].replace(/\r?\n[ \t]+/g, ' ').trim() : '';
};
let mail = null;
for (let i = 0; i < 80 && !mail; i += 1) {
  mail = captures.find((c) => c.rcpt.some((r) => r.toLowerCase() === email.toLowerCase())
    && headerOf(c.raw, 'X-Daftar-Template').toLowerCase() === 'verify');
  if (!mail) await sleep(150);
}
const body = mail ? qpDecode(mail.raw) : '';
const url = (body.match(/https?:\/\/[^\s"'<>]+token=[A-Za-z0-9._~-]+/) || [''])[0];
const token = (url.match(/token=([A-Za-z0-9._~-]+)/) || [])[1];
console.log('VERIFY TOKEN', token ? `${token.slice(0, 8)}… (${token.length} chars)` : 'MISSING',
  mail ? `(to=${mail.rcpt.join(',')} template=${headerOf(mail.raw, 'X-Daftar-Template')})` : `(no verify mail; captured=${captures.length})`);
if (!token) { console.log(String(captures[0]?.raw || '').slice(0, 600)); child.kill('SIGKILL'); process.exit(2); }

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
