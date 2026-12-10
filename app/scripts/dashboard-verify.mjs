#!/usr/bin/env node
/*
 * Dashboard accuracy proof (scope G).
 *
 * Renders the real dashboard in headless Chrome from the real API, scrapes what
 * the user sees, and compares each figure against the same figure computed
 * independently from GET /api/state — no hard-coded expectations, so the proof
 * keeps working on whatever data the company holds.
 *
 * Usage: node scripts/dashboard-verify.mjs [--shot-dir DIR] [--json]
 * Exit 1 on any mismatch.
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
const check = (name, actual, expected) => {
  const ok = String(actual) === String(expected);
  if (!ok) fails.push(`${name}: shown ${JSON.stringify(actual)}, data says ${JSON.stringify(expected)}`);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: shown ${JSON.stringify(actual)} | data ${JSON.stringify(expected)}`);
};

/* ------------------------------------------------------------- source ---- */
const run = JSON.parse(fs.readFileSync(path.join(DEV_DIR, 'run.json'), 'utf8'));
const session = JSON.parse(fs.readFileSync(path.join(DEV_DIR, 'session.json'), 'utf8'));
const API = run.apiBase;
const token = session.token;
const headers = { authorization: `Bearer ${token}` };

const state = await (await fetch(`${API}/api/state`, { headers })).json();
const flat = (list) => (list || []).map((r) => (r && typeof r.data === 'object' && r.data !== null ? { ...r.data, id: r.id } : r));
const arabic = (s) => String(s).replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660));
const num = (s) => { const m = arabic(s).replace(/,/g, '').match(/[0-9]+(?:\.[0-9]+)?/); return m ? Number(m[0]) : null; };
const invoices = flat(state.data?.invoices);
const purchases = flat(state.data?.purchases);
const sum = (list, k = 'total') => list.reduce((a, r) => a + (Number(r[k]) || 0), 0);
const live = invoices.filter((r) => r.status !== 'ملغاة');
const paid = live.filter((r) => r.status === 'مدفوعة');
const want = {
  sales: sum(live),
  paid: sum(paid),
  due: sum(live.filter((r) => r.status !== 'مدفوعة')),
  purchases: sum(purchases),
  count: invoices.length,
  liveCount: live.length,
};
console.log('source:', { invoices: invoices.length, purchases: purchases.length }, JSON.stringify(want));
if (!want.sales) console.log('note: company holds no live invoice revenue — figures will all be zero');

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

const PROFILE = path.join(DEV_DIR, 'chrome-profile-dash');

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
    '--window-size=1440,1100', '--remote-debugging-port=0',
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

/* --------------------------------------------------------------- main ---- */
let chrome, cdp;
try {
  chrome = await launch();
  const targets = await (await fetch(`http://127.0.0.1:${chrome.port}/json/list`)).json();
  cdp = await CDP.connect(targets.find((x) => x.type === 'page').webSocketDebuggerUrl);

  const me = await (await fetch(`${API}/api/auth/me`, { headers })).json().catch(() => null);
  const seed = `try {
    localStorage.setItem('daftar2:auth:token', ${JSON.stringify(token)});
    localStorage.setItem('daftar2:auth:api', ${JSON.stringify(API)});
    localStorage.setItem('daftar2:auth:me', ${JSON.stringify(JSON.stringify(me?.user || me))});
  } catch (e) {}`;
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: seed });
  await cdp.send('Page.navigate', { url: `${run.uiBase}/Dashboard?api=${encodeURIComponent(API)}` });
  await sleep(3500);

  for (let i = 0; i < 40; i++) {
    const n = await evaluate(cdp, `document.querySelectorAll('.kpi').length`);
    if (n >= 4) break;
    await sleep(300);
  }
  await sleep(800);

  if (SHOT_DIR) {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    fs.mkdirSync(SHOT_DIR, { recursive: true });
    const file = path.join(SHOT_DIR, 'dashboard.png');
    fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
    console.log('screenshot:', file);
  }

  const view = await evaluate(cdp, `(() => {
    const arabic = (s) => String(s).replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660));
    const num = (s) => { const m = arabic(s).replace(/,/g, '').match(/[0-9]+(?:\.[0-9]+)?/); return m ? Number(m[0]) : null; };
    const kpis = [...document.querySelectorAll('.kpi')].map((k) => ({
      label: (k.querySelector('.k-top span')?.textContent || '').trim(),
      value: num(k.querySelector('.k-val')?.textContent || ''),
      raw: (k.querySelector('.k-val')?.textContent || '').trim(),
    }));
    return {
      kpis,
      centre: [...document.querySelectorAll('.donut-wrap text')].map((t) => t.textContent.trim()),
      legend: [...document.querySelectorAll('.donut-wrap .legend span')].map((s) => s.textContent.trim()),
      bars: [...document.querySelectorAll('.bar, .bar.alt')].map((b) => b.getAttribute('title') || ''),
      firstRows: [...document.querySelectorAll('table tbody tr')].slice(0, 5).map((tr) =>
        [...tr.querySelectorAll('td')].map((td) => td.textContent.trim())),
      bodyLen: document.body.innerText.length,
    };
  })()`);

  console.log('kpis:', JSON.stringify(view.kpis));
  console.log('legend:', JSON.stringify(view.legend));
  console.log('centre:', JSON.stringify(view.centre));
  console.log('bars:', JSON.stringify(view.bars).slice(0, 300));
  console.log('top rows:', JSON.stringify(view.firstRows).slice(0, 400));

  // KPI order on the dashboard: sales, paid, due, purchases.
  const [kSales, kPaid, kDue, kPur] = view.kpis;
  check('sales', kSales?.value, want.sales);
  check('paid', kPaid?.value, want.paid);
  check('due', kDue?.value, want.due);
  check('purchases', kPur?.value, want.purchases);
  check('donut centre (invoice count)', view.centre[0], want.count);

  // Legend is the status breakdown of the donut. Rather than assume labels,
  // require that it enumerates exactly the statuses the data holds, with the
  // exact counts.
  const legendText = view.legend.join(' | ');
  const legendCounts = view.legend
    .map((s) => (String(s).match(/\((\d+)\)/) || [])[1])
    .filter(Boolean)
    .map(Number)
    .sort((a, b) => a - b);
  const dataCounts = [...new Set(invoices.map((r) => r.status))]
    .map((s) => invoices.filter((r) => r.status === s).length)
    .sort((a, b) => a - b);
  check('legend lists every status with its count', legendCounts.join(','), dataCounts.join(','));
  // A record saved without a status must still get a human label, not a bare
  // " (1)" with an invisible status name.
  const unlabelled = view.legend.filter((s) => !/[^\s()0-9]+\s*\(\d+\)/.test(String(s)));
  check('every legend entry carries a status label', unlabelled.join(' | '), '');
  const legendTotal = legendCounts.reduce((a, b) => a + b, 0);
  check('legend counts add up to the donut centre', legendTotal, want.count);

  // Bars: each one must carry the exact monthly figure, sales excluding
  // cancelled invoices and purchases as stored. Twelve bars, twelve checks —
  // a chart that quietly includes cancelled revenue would show up here.
  const AR_MONTHS = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
  const now = new Date();
  const expect = new Map();
  for (let i = 5; i >= 0; i -= 1) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    expect.set(AR_MONTHS[d.getMonth()], { sales: 0, cost: 0, key: `${d.getFullYear()}-${d.getMonth()}` });
  }
  const put = (list, field, skipCancelled) => list.forEach((r) => {
    if (!r.date || (skipCancelled && r.status === 'ملغاة')) return;
    const d = new Date(r.date);
    if (Number.isNaN(d.getTime())) return;
    const k = `${d.getFullYear()}-${d.getMonth()}`;
    for (const bucket of expect.values()) if (bucket.key === k) bucket[field] += Number(r.total) || 0;
  });
  put(invoices, 'sales', true);
  put(purchases, 'cost', false);
  let barChecks = 0;
  for (const raw of view.bars) {
    const m = String(raw).match(/^(.+?) · (المبيعات|المشتريات): (.+)$/);
    if (!m) { check(`bar parses: ${raw}`, false); continue; }
    const bucket = expect.get(m[1].trim());
    if (!bucket) { check(`bar month is in range: ${m[1]}`, false); continue; }
    const shown = num(m[3]);
    const wanted = Math.round(m[2] === 'المبيعات' ? bucket.sales : bucket.cost);
    check(`bar ${m[1]} ${m[2]}`, shown, wanted);
    barChecks += 1;
  }
  check('chart drew all six months for both series', barChecks, 12);

  if (!want.sales) fails.push('no live invoices in this company — the proof needs at least one');
} catch (e) {
  fails.push(`threw: ${e.message}`);
  console.error('ERROR', e.stack || e.message);
} finally {
  if (cdp) { try { cdp.ws.close(); } catch { /* ignore */ } }
  if (chrome?.child) chrome.child.kill('SIGKILL');
}

console.log(fails.length ? `\n${fails.length} FAILURE(S)` : '\nALL DASHBOARD CHECKS PASSED');
for (const f of fails) console.log(' -', f);
process.exit(fails.length ? 1 : 0);
