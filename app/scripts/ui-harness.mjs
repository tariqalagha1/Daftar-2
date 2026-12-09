#!/usr/bin/env node
/*
 * Lightweight frontend harness — reproduces report-switching defects in the
 * Vite dev runtime with the system Chrome, no Electron packaging.
 *
 * Reuses:
 *   - the dev stack in `<devDir>/run.json` (scripts/dev-up.mjs)
 *   - the provisioned database in `<devDir>/daftar2.sqlite` (scripts/dev-session.mjs)
 *   - an authenticated session cached in `<devDir>/session.json`
 *   - a persistent Chrome profile in `<devDir>/chrome-profile`
 *
 * Usage:
 *   node scripts/ui-harness.mjs                       # all report scenarios
 *   node scripts/ui-harness.mjs --only rapid,empty
 *   node scripts/ui-harness.mjs --shot-dir /tmp/x     # screenshots
 *   node scripts/ui-harness.mjs --relogin             # ignore cached token
 *
 * Exit code 1 if any scenario reports a renderer crash or assertion failure.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const APP = path.resolve(HERE, '..');
const DEV_DIR = process.env.DAFTAR_DEV_DIR || '/tmp/daftar-m01/dev';
const SESSION_FILE = path.join(DEV_DIR, 'session.json');
const CHROME = process.env.DAFTAR_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(`--${n}`);
const opt = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const ONLY = opt('only', '').split(',').filter(Boolean);
const SHOT_DIR = opt('shot-dir', '');
const TIMEOUT = Number(opt('timeout', '25000'));

const REPORTS = ['trial-balance', 'balance-sheet', 'income-statement', 'ledger', 'vat-return',
  'ar-aging', 'ap-aging', 'customer-statement', 'stock-on-hand', 'sales-summary'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------------------------------------------------------- CDP ---- */
class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.handlers = []; }

  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = (e) => rej(new Error('ws error')); });
    const cdp = new CDP(ws);
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && cdp.pending.has(msg.id)) {
        const { res, rej } = cdp.pending.get(msg.id);
        cdp.pending.delete(msg.id);
        msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
      } else if (msg.method) {
        for (const h of cdp.handlers) h(msg);
      }
    };
    return cdp;
  }

  send(method, params = {}, sessionId) {
    const id = ++this.id;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    this.ws.send(JSON.stringify(payload));
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      setTimeout(() => {
        if (this.pending.delete(id)) rej(new Error(`${method} timed out`));
      }, TIMEOUT);
    });
  }

  on(fn) { this.handlers.push(fn); }
}

/* Chrome is single-instance per user-data-dir: if a previous run left one
 * alive, a new launch silently hands back the OLD DevToolsActivePort and the
 * CDP connect targets a dead socket ("ws error"). Kill any survivor, drop the
 * stale port file, and prove the port answers before connecting. */
function killStaleChrome(profileDir) {
  spawnSync('pkill', ['-f', `--user-data-dir=${profileDir}`], { stdio: 'ignore' });
  for (const f of ['DevToolsActivePort', 'SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    try { fs.rmSync(path.join(profileDir, f), { force: true }); } catch { /* ignore */ }
  }
}

async function launchChrome(profileDir) {
  fs.mkdirSync(profileDir, { recursive: true });
  killStaleChrome(profileDir);
  await sleep(300);
  const child = spawn(CHROME, [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate,MediaRouter',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    'about:blank',
  ], { stdio: 'ignore' });
  let exited = null;
  child.once('exit', (code, sig) => { exited = `chrome exited early (${code || sig})`; });
  const portFile = path.join(profileDir, 'DevToolsActivePort');
  for (let i = 0; i < 200; i++) {
    if (exited) throw new Error(exited);
    if (fs.existsSync(portFile)) {
      const [portRaw, wsPath] = fs.readFileSync(portFile, 'utf8').split('\n');
      const port = Number(portRaw);
      if (port && wsPath) {
        try {
          const r = await fetch(`http://127.0.0.1:${port}/json/version`);
          if (r.ok) {
            const v = await r.json();
            if (String(v.webSocketDebuggerUrl || '').includes(`:${port}/`)) return { child, port, wsPath };
          }
        } catch { /* port not listening yet */ }
      }
    }
    await sleep(100);
  }
  child.kill('SIGKILL');
  throw new Error('Chrome did not open a live DevTools port');
}

/* ------------------------------------------------------------ sessions -- */
async function post(base, p, body, token) {
  const res = await fetch(base + p, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body || {}),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${p} ${res.status}: ${JSON.stringify(json).slice(0, 200)}`);
  return json;
}

async function getToken(apiBase, force) {
  if (!force && fs.existsSync(SESSION_FILE)) {
    try {
      const s = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
      if (s.apiBase === apiBase && s.token && s.expiresAt > Date.now()) {
        const r = await fetch(`${apiBase}/api/auth/me`, { headers: { authorization: `Bearer ${s.token}` } });
        if (r.ok) return s;
      }
    } catch (e) { /* fall through to fresh login */ }
  }
  const email = process.env.DAFTAR_DEV_EMAIL || 'dev.owner@daftar.test';
  const password = process.env.DAFTAR_DEV_PASSWORD || 'Dev-Sandbox-9001';
  const login = await post(apiBase, '/api/auth/login', { email, password });
  const me = await fetch(`${apiBase}/api/auth/me`, { headers: { authorization: `Bearer ${login.token}` } }).then((r) => r.json());
  const session = {
    apiBase,
    token: login.token,
    me,
    email,
    expiresAt: Date.now() + 20 * 60 * 1000,
  };
  fs.mkdirSync(DEV_DIR, { recursive: true });
  fs.writeFileSync(SESSION_FILE, JSON.stringify(session, null, 2));
  return session;
}

/* ---------------------------------------------------------------- page -- */
let ACTIVE = null; // last page handle, so a fatal error can still show its console

function makePage(cdp, sessionId, apiBase, uiBase) {
  const errors = [];
  let toast = null;
  cdp.on((msg) => {
    if (msg.sessionId && msg.sessionId !== sessionId) return;
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      errors.push({ kind: 'exception', text: d.exception?.description || d.text });
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      errors.push({ kind: 'console', text: msg.params.args.map((a) => a.value ?? a.description ?? '').join(' ') });
    }
  });

  const ev = async (expr) => {
    const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, sessionId);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };

  const waitFor = async (expr, label, ms = 15000) => {
    const started = Date.now();
    while (Date.now() - started < ms) {
      try { if (await ev(expr)) return true; } catch (e) { /* page may be mid-navigation */ }
      await sleep(120);
    }
    throw new Error(`waitFor timed out: ${label}`);
  };

  const goto = async (p) => {
    await cdp.send('Page.navigate', { url: uiBase + p }, sessionId);
    await sleep(400);
  };

  const state = () => ev(`(() => {
    const selects = [...document.querySelectorAll('select')];
    const tables = [...document.querySelectorAll('table.table')];
    return {
      path: location.pathname,
      selects: selects.length,
      tables: tables.length,
      rows: tables.reduce((s, t) => s + t.querySelectorAll('tbody tr').length, 0),
      cards: document.querySelectorAll('.card').length,
      text: (document.body.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 400),
      alert: (document.querySelector('[role=alert],.err,.alert')?.innerText || '').slice(0, 300),
    };
  })()`);

  const selectReport = async (id) => {
    /* A leftover nav drawer scrim eats the click and hides the content area. */
    await ev(`(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      const scrim = document.querySelector('.scrim, .sidebar-scrim, .overlay');
      if (scrim) scrim.click();
      return true;
    })()`).catch(() => {});
    const ok = await ev(`(() => {
      const sel = [...document.querySelectorAll('select')].find((s) => [...s.options].some((o) => o.value === ${JSON.stringify(id)}));
      if (!sel) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      setter.call(sel, ${JSON.stringify(id)});
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    if (!ok) throw new Error(`no <select> offering report "${id}" — page may be blank`);
  };

  const shot = async (name) => {
    if (!SHOT_DIR) return null;
    fs.mkdirSync(SHOT_DIR, { recursive: true });
    const r = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    const file = path.join(SHOT_DIR, `${name}.png`);
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    return file;
  };

  const page = { ev, waitFor, goto, state, selectReport, shot, errors };
  ACTIVE = page;
  return page;
}

/* ----------------------------------------------------------- scenarios -- */
async function main() {
  const runFile = path.join(DEV_DIR, 'run.json');
  if (!fs.existsSync(runFile)) throw new Error(`no dev stack at ${runFile} — run: node scripts/dev-up.mjs`);
  const run = JSON.parse(fs.readFileSync(runFile, 'utf8'));
  const apiBase = run.apiBase;
  const uiBase = run.uiBase;

  const session = await getToken(apiBase, flag('relogin'));
  const { child, port, wsPath } = await launchChrome(path.join(DEV_DIR, 'chrome-profile'));
  const cdp = await CDP.connect(`ws://127.0.0.1:${port}${wsPath}`);

  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Log.enable', {}, sessionId);

  const page = makePage(cdp, sessionId, apiBase, uiBase);

  // Seed the session on every document load, before the app's own scripts run.
  // Writing the keys after a navigation is a race: the app can boot, find no
  // token, redirect to /login and wipe the very keys we just stored.
  const seedSource = 'try{' +
    'localStorage.setItem("daftar2:auth:api",' + JSON.stringify(apiBase) + ');' +
    'localStorage.setItem("daftar2:auth:token",' + JSON.stringify(session.token) + ');' +
    'localStorage.setItem("daftar2:auth:me",' + JSON.stringify(JSON.stringify(session.me)) + ');' +
    '}catch(e){}';
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: seedSource }, sessionId);
  // The report sheet prints from a throwaway iframe, so the page-level
  // window.print is never touched. Count those calls instead of guessing.
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: 'try{window.print=function(){try{window.parent.postMessage({__daftarPrint:1},"*")}catch(e){}}}catch(e){}',
  }, sessionId);
  await page.goto('/');

  const results = [];
  const runScenario = async (name, fn) => {
    if (ONLY.length && !ONLY.includes(name)) return;
    page.errors.length = 0;
    const started = Date.now();
    let failure = null;
    /* Every scenario starts from a freshly loaded /reports document: a leftover
     * fetch shim or error card from the previous scenario must not leak in. */
    await page.goto('/reports').catch(() => {});
    await sleep(400);
    try { await fn(); } catch (e) { failure = e.message; }
    const st = await page.state().catch(() => ({ text: '(page unreachable)' }));
    const crashed = page.errors.some((e) => e.kind === 'exception')
      || page.errors.some((e) => /Minified React error|Cannot read properties|is not a function/i.test(e.text));
    const mainHtml = failure
      ? await page.ev(`(() => { const m = document.querySelector('main') || document.body; return m.innerHTML.replace(/\\s+/g, ' ').slice(0, 4000); })()`).catch(() => '')
      : '';
    const rec = {
      scenario: name,
      ok: !failure && !crashed,
      ms: Date.now() - started,
      path: st.path,
      selects: st.selects,
      tables: st.tables,
      ...(failure ? { failure, html: mainHtml } : {}),
      rows: st.rows,
      text: st.text.slice(0, 180),
      errors: page.errors.slice(0, 5),
    };
    if (SHOT_DIR) rec.shot = await page.shot(name).catch(() => null);
    results.push(rec);
    console.log(JSON.stringify(rec));
  };

  const waitReports = () => page.waitFor(`document.querySelectorAll('select').length > 0`, 'reports screen');

  const pickCompany = async () => {
    // a company chip / select may be present; use the store instead when absent
    return page.ev(`(() => {
      const sel = [...document.querySelectorAll('select')].find((s) => [...s.options].some((o) => /company/i.test(o.value) || o.dataset.kind === 'company'));
      return !!sel;
    })()`);
  };

  await page.goto('/reports');
  await waitReports().catch((e) => { throw new Error('reports screen never rendered: ' + e.message); });

  await runScenario('sequence', async () => {
    for (const id of REPORTS) {
      await page.selectReport(id);
      await page.waitFor(`(() => {
        // A party report legitimately shows a hint when the company has no
        // parties yet; with a party it must draw its table like every other
        // report.
        const hasTable = document.querySelectorAll('table.table').length > 0;
        if (hasTable) return true;
        if (${id === 'customer-statement'}) {
          const t = document.body.innerText || '';
          return t.includes('Add a customer') || t.includes('أضف عميلاً');
        }
        return false;
      })()`, `render of ${id}`, 8000).catch(() => { throw new Error(`${id} did not render`); });
      await sleep(150);
    }
  });

  await runScenario('rapid', async () => {
    for (let i = 0; i < 3; i++) {
      for (const id of ['balance-sheet', 'trial-balance', 'income-statement', 'ledger']) {
        await page.selectReport(id);
      }
    }
    await sleep(1200);
  });

  const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
  const tableCount = () => page.ev(`document.querySelectorAll('table.table').length`);
  const errorVisible = () => page.ev(`(() => {
    const e = document.querySelector('[role=alert], .err, .error, .alert-error');
    return !!e && (e.innerText || '').trim().length > 0;
  })()`);
  const setDates = async (from, to) => {
    const n = await page.ev(`document.querySelectorAll('input[type=date]').length`);
    if (!n) return false;
    await page.ev(`(() => {
      const els = [...document.querySelectorAll('input[type=date]')];
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(els[0], ${JSON.stringify(from)});
      els[0].dispatchEvent(new Event('change', { bubbles: true }));
      if (els[1]) {
        setter.call(els[1], ${JSON.stringify(to || from)});
        els[1].dispatchEvent(new Event('change', { bubbles: true }));
      }
      return true;
    })()`);
    await sleep(900);
    return true;
  };
  const clickRefresh = () => page.ev(`(() => {
    const b = [...document.querySelectorAll('button')].find((x) => /تحديث|refresh/i.test(x.innerText || ''));
    if (!b) return false;
    b.click();
    return true;
  })()`);
  const toolbarAlive = () => page.ev(`(() => {
    const selects = document.querySelectorAll('select').length;
    const buttons = [...document.querySelectorAll('button')].filter((b) => /تحديث|refresh|csv|طباعة|print/i.test(b.innerText || '')).length;
    return selects > 0 && buttons >= 2;
  })()`);

  await runScenario('empty', async () => {
    /* An accounting window that cannot contain a posting: every report must
     * still draw its table with zeroed totals and no error state. */
    const changed = await setDates('2031-01-01', '2031-12-31');
    assert(changed, 'no date filters on the reports screen');
    for (const id of REPORTS) {
      await page.selectReport(id);
      await page.waitFor(`document.querySelectorAll('table.table').length > 0 || /Add a customer|أضف عميلاً/.test(document.body.innerText)`, `empty render of ${id}`, 8000)
        .catch(() => { throw new Error(`${id} blanked on an empty dataset`); });
      assert(!(await errorVisible()), `${id} reported an error for an empty dataset`);
    }
  });

  await runScenario('dates', async () => {
    const skips = [];
    for (const id of REPORTS) {
      await page.selectReport(id);
      await sleep(500);
      const inputs = await page.ev(`document.querySelectorAll('input[type=date]').length`);
      if (!inputs) { skips.push(id); continue; }
      await setDates('2026-03-01', '2026-03-31');
      await page.waitFor(`document.querySelectorAll('table.table').length > 0`, `dates render of ${id}`, 8000)
        .catch(() => { throw new Error(`${id} did not re-render after a date change`); });
      assert(!(await errorVisible()), `${id} errored after a date change`);
    }
    if (skips.length) console.log(JSON.stringify({ scenario: 'dates', note: `no date filter on: ${skips.join(', ')}` }));
  });

  await runScenario('company', async () => {
    await page.selectReport('balance-sheet');
    const switched = await page.ev(`(() => {
      const sel = [...document.querySelectorAll('select')].find((s) => s.options.length > 1 && !${JSON.stringify(REPORTS)}.includes(s.options[0].value));
      if (!sel) return null;
      const before = sel.options[sel.selectedIndex].text;
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      setter.call(sel, sel.options[1].value);
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return { before, after: sel.options[1].text };
    })()`);
    if (!switched) throw new Error('no company selector on the reports screen');
    await sleep(1500);
    await page.waitFor(`document.querySelectorAll('table.table').length > 0`, 'company-switch render', 8000)
      .catch(() => { throw new Error(`renderer blanked when switching company ${switched.before} -> ${switched.after}`); });
    assert(!(await errorVisible()), 'company switch raised an error state');
  });

  await runScenario('failed', async () => {
    await page.selectReport('balance-sheet');
    await sleep(500);
    let paused = 0;
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/reports/*', requestStage: 'Request' }] }, sessionId);
    cdp.on((msg) => {
      if (msg.sessionId === sessionId && msg.method === 'Fetch.requestPaused') {
        paused += 1;
        cdp.send('Fetch.failRequest', { requestId: msg.params.requestId, errorReason: 'Failed' }, sessionId).catch(() => {});
      }
    });
    try {
      /* force a genuine request: change the report, then come back */
      await page.selectReport('trial-balance');
      await page.selectReport('balance-sheet');
      await sleep(1800);
      assert(paused > 0, 'CDP request interception never fired — cannot exercise the failure path');
      assert(await errorVisible(), 'a failed report request showed no error message');
      assert(await toolbarAlive(), 'the reports screen lost its controls after a failed request');
    } finally {
      await cdp.send('Fetch.disable', {}, sessionId).catch(() => {});
    }
    await clickRefresh();
    await page.waitFor(`(document.querySelectorAll('table.table').length > 0) && !document.querySelector('[role=alert], .err, .error, .alert-error')`, 'recovery after failure', 8000)
      .catch(() => { throw new Error('the screen did not recover after the request succeeded again'); });
  });

  await runScenario('payload', async () => {
    /* Server contract drift: a body with no rows/totals, a null section and a
     * payload belonging to a different report. None of these may reach the
     * renderer uncoerced. */
    await page.selectReport('balance-sheet');
    await sleep(600);
    await page.ev(`(() => {
      window.__fetch = window.fetch;
      window.__mode = 'sparse';
      window.fetch = (input, init) => {
        const url = typeof input === 'string' ? input : (input && input.url) || '';
        if (url.includes('/api/reports/')) {
          const body = window.__mode === 'wrong'
            ? { report: 'income-statement', revenue: { rows: [] }, expenses: { rows: [] }, netProfit: 0 }
            : { report: 'balance-sheet', assets: {}, liabilities: null, equity: { total: null } };
          return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }));
        }
        return window.__fetch(input, init);
      };
      return true;
    })()`);
    await clickRefresh();
    await page.waitFor(`/No balance|لا يوجد رصيد/.test(document.body.innerText)`, 'sparse payload render', 6000)
      .catch(() => { throw new Error('a sparse balance-sheet payload did not render'); });
    assert(!(await errorVisible()), 'a sparse payload was surfaced as an error instead of an empty report');
    await page.ev(`(() => { window.__mode = 'wrong'; return true; })()`);
    await clickRefresh();
    await page.waitFor(`!!document.querySelector('[role=alert], .err, .error, .alert-error')`, 'mismatched payload error', 6000)
      .catch(() => { throw new Error('a payload for the wrong report was rendered silently'); });
    assert(await toolbarAlive(), 'a mismatched payload blanked the whole reports screen');
    const shown = await page.ev(`(document.querySelector('[role=alert], .err, .error, .alert-error')?.innerText || '')`);
    assert(/mismatch|balance-sheet|income-statement/i.test(shown), `error card did not name the mismatch: ${shown.slice(0, 120)}`);
    await page.ev(`(() => { window.fetch = window.__fetch; return true; })()`);
    await clickRefresh();
    await page.waitFor(`(document.querySelectorAll('table.table').length > 0) && !document.querySelector('[role=alert], .err, .error, .alert-error')`, 'payload recovery', 8000)
      .catch(() => { throw new Error('the screen did not recover from a mismatched payload'); });
  });

  await runScenario('export', async () => {
    await page.selectReport('trial-balance');
    await sleep(600);
    const r = await page.ev(`(() => {
      const btns = [...document.querySelectorAll('button')];
      const csv = btns.find((b) => /csv|تصدير/i.test(b.innerText || ''));
      const print = btns.find((b) => /print|طباعة/i.test(b.innerText || ''));
      return { csv: !!csv, print: !!print, csvDisabled: csv ? csv.disabled : null, printDisabled: print ? print.disabled : null };
    })()`);
    if (!r.csv) throw new Error('no CSV export control on the reports screen');
    if (r.csvDisabled) throw new Error('CSV export disabled with data loaded');
    if (!r.print) throw new Error('no print control on the reports screen');
    const downloaded = await page.ev(`new Promise((res) => {
      const orig = URL.createObjectURL;
      URL.createObjectURL = (blob) => { res({ size: blob.size, type: blob.type }); return orig(blob); };
      const b = [...document.querySelectorAll('button')].find((b) => /csv|تصدير/i.test(b.innerText || ''));
      b.click();
      setTimeout(() => res(null), 4000);
    })`);
    assert(downloaded, 'CSV export produced no blob');
    assert(downloaded.size > 100, 'CSV export produced an empty file');
    const printed = await page.ev(`new Promise((res) => {
      window.__printHits = 0;
      window.addEventListener('message', (e) => {
        if (e.data && e.data.__daftarPrint) window.__printHits += 1;
      });
      const b = [...document.querySelectorAll('button')].find((x) => /print|طباعة/i.test(x.innerText || ''));
      b.click();
      const t0 = Date.now();
      const tick = () => (window.__printHits > 0 || Date.now() - t0 > 5000)
        ? res(window.__printHits)
        : setTimeout(tick, 100);
      tick();
    })`);
    assert(printed > 0, 'the print control never sent the sheet to the printer frame');
    assert(await page.ev(`document.querySelectorAll('table.table').length > 0`), 'the report disappeared after printing');
  });

  console.log(JSON.stringify({ summary: { scenarios: results.length, passed: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).map((r) => r.scenario) } }));
  try { await cdp.send('Browser.close'); } catch (e) { /* ignore */ }
  child.kill('SIGKILL');
  const failed = results.some((r) => !r.ok);
  process.exit(failed ? 1 : 0);
}

main().catch(async (e) => {
  const errors = ACTIVE ? ACTIVE.errors.slice(0, 5) : [];
  const text = ACTIVE ? await ACTIVE.ev('document.body.innerText.slice(0,300)').catch(() => '') : '';
  const where = ACTIVE ? await ACTIVE.ev(`JSON.stringify({
    href: location.href,
    path: location.pathname,
    keys: Object.keys(localStorage),
    api: localStorage.getItem('daftar2:auth:api'),
    token: (localStorage.getItem('daftar2:auth:token') || '').slice(0, 10),
    me: (localStorage.getItem('daftar2:auth:me') || '').slice(0, 60),
  })`).catch(() => '') : '';
  console.error(JSON.stringify({ fatal: e.message, errors, text, where }));
  process.exit(2);
});
