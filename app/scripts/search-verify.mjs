#!/usr/bin/env node
/*
 * Global-search proof (scope G).
 *
 * The palette must find a real record by a differently-spelled Arabic query
 * (folding hamza/taa-marbuta/digits), must close on Escape, and must actually
 * navigate when the user presses Enter. Every assertion below is done against
 * the running app in headless Chrome — no simulated results.
 *
 * Usage: node scripts/search-verify.mjs [--shot-dir DIR]
 * Exit 1 on any failure. The probe customer is deleted on the way out.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const DEV_DIR = process.env.DAFTAR_DEV_DIR || '/tmp/daftar-m01/dev';
const CHROME = process.env.DAFTAR_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const argv = process.argv.slice(2);
const SHOT_DIR = (() => { const i = argv.indexOf('--shot-dir'); return i >= 0 ? argv[i + 1] : ''; })();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fails = [];
const total = { n: 0 };
const check = (name, ok, detail = '') => {
  total.n += 1;
  if (!ok) fails.push(`${name}${detail ? ` — ${detail}` : ''}`);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

/* ------------------------------------------------------------- source ---- */
const run = JSON.parse(fs.readFileSync(path.join(DEV_DIR, 'run.json'), 'utf8'));
const session = JSON.parse(fs.readFileSync(path.join(DEV_DIR, 'session.json'), 'utf8'));
const API = run.apiBase;
const token = session.token;
const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

// A name stored with hamza, queried without it: the fold is the point.
const NAME = 'أحمد الشمري';
const PHONE = '0500000001';
const id = `srch-${Date.now().toString(36)}`;
const write = (method, p, body) => fetch(`${API}${p}`, { method, headers, body: JSON.stringify(body) });
const postRecord = (entity, data) => write('POST', '/api/state/records', { entity, records: [{ id, data }] });

let seeded = false;
async function seed() {
  const r = await postRecord('customers', { name: NAME, phone: PHONE, status: 'نشط', balance: 0 });
  if (!r.ok) throw new Error(`seed failed: HTTP ${r.status} ${await r.text()}`);
  seeded = true;
}

/* ---------------------------------------------------------------- CDP ---- */
class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); }
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws error')); });
    const cdp = new CDP(ws);
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      const slot = msg.id && cdp.pending.get(msg.id);
      if (!slot) return;
      cdp.pending.delete(msg.id);
      msg.error ? slot.rej(new Error(msg.error.message)) : slot.res(msg.result);
    };
    return cdp;
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      setTimeout(() => { if (this.pending.delete(id)) rej(new Error(`${method} timed out`)); }, 30000);
    });
  }
}

const PROFILE = path.join(DEV_DIR, 'chrome-profile-search');

async function launch() {
  fs.mkdirSync(PROFILE, { recursive: true });
  spawnSync('pkill', ['-f', `--user-data-dir=${PROFILE}`], { stdio: 'ignore' });
  for (const f of ['DevToolsActivePort', 'SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    fs.rmSync(path.join(PROFILE, f), { force: true });
  }
  await sleep(300);
  const child = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
    '--no-default-browser-check', '--disable-features=Translate,MediaRouter',
    '--window-size=1440,1000', '--remote-debugging-port=0',
    `--user-data-dir=${PROFILE}`, 'about:blank',
  ], { stdio: 'ignore' });
  let exited = null;
  child.once('exit', (c, s) => { exited = `chrome exited (${c || s})`; });
  const portFile = path.join(PROFILE, 'DevToolsActivePort');
  for (let i = 0; i < 200; i++) {
    if (exited) throw new Error(exited);
    if (fs.existsSync(portFile)) {
      const [p, wsPath] = fs.readFileSync(portFile, 'utf8').split('\n');
      if (p && wsPath) return { child, port: Number(p) };
    }
    await sleep(100);
  }
  child.kill('SIGKILL');
  throw new Error('Chrome did not open a DevTools port');
}

const evaluate = async (cdp, expr) => {
  const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'eval failed');
  return r.result.value;
};

// Types like a person: real key events for the caret, insertText for the glyphs
// (headless Chrome cannot type Arabic through dispatchKeyEvent).
async function type(cdp, text) {
  for (const ch of text) {
    if (ch === ' ') { await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 }); await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 }); continue; }
    await cdp.send('Input.insertText', { text: ch });
  }
}

const key = async (cdp, k, code, vk, extra = {}) => {
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk, ...extra });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, ...extra });
};

const rowsNow = (cdp) => evaluate(cdp, `(() => {
  const list = document.querySelector('#global-search-list');
  if (!list) return { open: false, rows: [] };
  return {
    open: true,
    role: list.getAttribute('role'),
    active: document.activeElement?.getAttribute('aria-activedescendant') || document.activeElement?.closest('[role=combobox]')?.getAttribute('aria-activedescendant') || '',
    groups: [...list.querySelectorAll('.search-group')].map((g) => g.textContent.trim()),
    rows: [...list.querySelectorAll('.search-row')].map((r) => (r.getAttribute('aria-label') || r.textContent || '').trim()),
    empty: list.querySelector('.search-empty')?.textContent?.trim() || '',
  };
})()`);

const clearBox = (cdp) => evaluate(cdp, `(() => {
  const el = document.querySelector('.topsearch input');
  if (!el) return false;
  el.focus();
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  set.call(el, '');
  el.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
})()`);

/* --------------------------------------------------------------- main ---- */
let chrome, cdp;
try {
  await seed();
  chrome = await launch();
  const targets = await (await fetch(`http://127.0.0.1:${chrome.port}/json/list`)).json();
  cdp = await CDP.connect(targets.find((x) => x.type === 'page').webSocketDebuggerUrl);

  const me = await (await fetch(`${API}/api/auth/me`, { headers })).json().catch(() => null);
  const bootstrap = `try {
    localStorage.setItem('daftar2:auth:token', ${JSON.stringify(token)});
    localStorage.setItem('daftar2:auth:api', ${JSON.stringify(API)});
    localStorage.setItem('daftar2:auth:me', ${JSON.stringify(JSON.stringify(me?.user || me))});
  } catch (e) {}`;
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: bootstrap });
  await cdp.send('Page.navigate', { url: `${run.uiBase}/Dashboard?api=${encodeURIComponent(API)}` });
  await sleep(3500);

  for (let i = 0; i < 40; i++) {
    if (await evaluate(cdp, `!!document.querySelector('.topsearch input')`)) break;
    await sleep(300);
  }
  check('search box is present in the shell', await evaluate(cdp, `!!document.querySelector('.topsearch input')`));

  // --- 1. focus opens the palette with a real record already indexed ---------
  await evaluate(cdp, `document.querySelector('.topsearch input').focus()`);
  await sleep(400);
  const start = await cdp.send('Page.captureScreenshot', { format: 'png' });
  if (SHOT_DIR) {
    fs.mkdirSync(SHOT_DIR, { recursive: true });
    fs.writeFileSync(path.join(SHOT_DIR, 'search-open.png'), Buffer.from(start.data, 'base64'));
  }

  // --- 2. Arabic folding: query بلا همزة finds the همزة name -----------------
  if (!(await clearBox(cdp))) throw new Error('search input vanished');
  await type(cdp, 'احمد');
  await sleep(600);
  let view = await rowsNow(cdp);
  console.log('rows after «احمد»:', JSON.stringify(view.rows), 'groups:', JSON.stringify(view.groups));
  check('palette lists results for a query without hamza', view.open && view.rows.length > 0, `${view.rows.length} rows`);
  check('palette is a listbox with group headings', view.role === 'listbox' && view.groups.length > 0, `role=${view.role}`);
  check('Arabic fold finds «أحمد الشمري»', view.rows.some((r) => r.includes(NAME)), JSON.stringify(view.rows).slice(0, 160));
  check('query matches by phone digits too', await (async () => {
    await clearBox(cdp);
    await type(cdp, '0500000001');
    await sleep(500);
    const v = await rowsNow(cdp);
    return v.rows.some((r) => r.includes(NAME));
  })(), 'phone lookup');

  // --- 3. Escape closes, Enter navigates ------------------------------------
  await clearBox(cdp);
  await type(cdp, 'احمد');
  await sleep(500);
  await key(cdp, 'Escape', 'Escape', 27);
  await sleep(400);
  view = await rowsNow(cdp);
  check('Escape closes the palette', !view.open);

  // A page query: Enter must leave the dashboard.
  await clearBox(cdp);
  await type(cdp, 'فواتير');
  await sleep(600);
  view = await rowsNow(cdp);
  console.log('page rows for «فواتير»:', JSON.stringify(view.rows).slice(0, 200));
  check('palette also matches app pages', view.rows.length > 0, `${view.rows.length} rows`);
  const before = await evaluate(cdp, 'location.pathname');
  await key(cdp, 'ArrowDown', 'ArrowDown', 40);
  await sleep(200);
  await key(cdp, 'Enter', 'Enter', 13);
  await sleep(1200);
  const after = await evaluate(cdp, 'location.pathname');
  check('Enter navigates to the highlighted result', after !== before, `${before} → ${after}`);

  const end = await cdp.send('Page.captureScreenshot', { format: 'png' });
  if (SHOT_DIR) fs.writeFileSync(path.join(SHOT_DIR, 'search-navigated.png'), Buffer.from(end.data, 'base64'));
} catch (e) {
  fails.push(`threw: ${e.message}`);
  console.error('ERROR', e.stack || e.message);
} finally {
  if (cdp) { try { cdp.ws.close(); } catch { /* ignore */ } }
  if (chrome?.child) chrome.child.kill('SIGKILL');
  if (seeded) {
    const r = await write('DELETE', `/api/state/records/customers/${encodeURIComponent(id)}`, {}).catch(() => null);
    const gone = r ? r.ok : false;
    console.log(`${gone ? 'cleanup ok' : 'cleanup FAILED'}: probe customer ${id}`);
    if (!gone) fails.push(`probe customer ${id} could not be deleted`);
  }
}

console.log(fails.length ? `\n${fails.length} of ${total.n} SEARCH CHECKS FAILED` : `\nALL ${total.n} SEARCH CHECKS PASSED`);
for (const f of fails) console.log(' -', f);
process.exit(fails.length ? 1 : 0);
