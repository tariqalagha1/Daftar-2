#!/usr/bin/env node
/*
 * Bilingual / RTL verification for the Daftar 2 renderer (workstream G).
 *
 * The claim under test: the application is genuinely bilingual, not an Arabic
 * app with an English dictionary bolted on. So this drives the real renderer in
 * headless Chrome and asserts, on every screen, that
 *
 *   - html[lang] and html[dir] follow the selected language
 *   - the shell mirrors: the sidebar sits on the right in Arabic, the left in
 *     English
 *   - navigation labels are actually translated (the same menu item reads
 *     differently in the two languages, and neither language leaks raw keys,
 *     'undefined' or 'NaN' into the chrome)
 *   - the currency mark switches with the language (ر.س <-> SAR)
 *   - the in-app language button flips the whole document without a reload and
 *     the choice survives a reload
 *   - the signed-out screens are bilingual too
 *
 * Usage:
 *   node scripts/i18n-verify.mjs
 *   node scripts/i18n-verify.mjs --shot-dir /tmp/i18n
 *
 * Exit code 1 on any failed check. Environment: DAFTAR_DEV_DIR, DAFTAR_CHROME.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const DEV_DIR = process.env.DAFTAR_DEV_DIR || '/tmp/daftar-m01/dev';
const CHROME = process.env.DAFTAR_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const TIMEOUT = Number(process.env.DAFTAR_CDP_TIMEOUT || '25000');
const argv = process.argv.slice(2);
const opt = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const SHOT_DIR = opt('shot-dir', '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SCREENS = [
  { id: 'dashboard', path: '/Dashboard' },
  { id: 'invoices', path: '/invoices' },
  { id: 'invoice-new', path: '/invoices/new' },
  { id: 'products', path: '/products' },
  { id: 'customers', path: '/customers' },
  { id: 'reports', path: '/reports' },
  { id: 'settings', path: '/settings' },
  { id: 'admin', path: '/Admin' },
];
const AUTH_SCREENS = [{ id: 'login', path: '/login' }, { id: 'signup', path: '/Signup' }];

let total = 0;
const fails = [];
const check = (name, shown, wanted) => {
  total += 1;
  const ok = JSON.stringify(shown) === JSON.stringify(wanted);
  if (!ok) fails.push(name);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: shown ${JSON.stringify(shown)} | expected ${JSON.stringify(wanted)}`);
  return ok;
};

/* ------------------------------------------------------------- CDP ---- */
class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); }

  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws error')); });
    const cdp = new CDP(ws);
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && cdp.pending.has(msg.id)) {
        const { res, rej } = cdp.pending.get(msg.id);
        cdp.pending.delete(msg.id);
        msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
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
      setTimeout(() => { if (this.pending.delete(id)) rej(new Error(`${method} timed out`)); }, TIMEOUT);
    });
  }
}

async function launchChrome(profileDir) {
  fs.mkdirSync(profileDir, { recursive: true });
  spawnSync('pkill', ['-f', `--user-data-dir=${profileDir}`], { stdio: 'ignore' });
  for (const f of ['DevToolsActivePort', 'SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    try { fs.rmSync(path.join(profileDir, f), { force: true }); } catch { /* ignore */ }
  }
  await sleep(300);
  const child = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
    '--no-default-browser-check', '--disable-features=Translate,MediaRouter',
    '--remote-debugging-port=0', `--user-data-dir=${profileDir}`, 'about:blank',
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
        } catch { /* not listening yet */ }
      }
    }
    await sleep(100);
  }
  child.kill('SIGKILL');
  throw new Error('Chrome did not open a live DevTools port');
}

/* --------------------------------------------------------- session ---- */
const SESSION_FILE = path.join(DEV_DIR, 'session.json');

async function post(base, p, body) {
  const res = await fetch(base + p, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${p} ${res.status}: ${JSON.stringify(json).slice(0, 200)}`);
  return json;
}

async function getSession(apiBase) {
  if (fs.existsSync(SESSION_FILE)) {
    try {
      const s = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
      if (s.apiBase === apiBase && s.token && s.expiresAt > Date.now()) {
        const r = await fetch(`${apiBase}/api/auth/me`, { headers: { authorization: `Bearer ${s.token}` } });
        if (r.ok) return s;
      }
    } catch { /* fall through */ }
  }
  const email = process.env.DAFTAR_DEV_EMAIL || 'dev.owner@daftar.test';
  const password = process.env.DAFTAR_DEV_PASSWORD || 'Dev-Sandbox-9001';
  const login = await post(apiBase, '/api/auth/login', { email, password });
  const me = await fetch(`${apiBase}/api/auth/me`, { headers: { authorization: `Bearer ${login.token}` } }).then((r) => r.json());
  const session = { apiBase, token: login.token, me, email, expiresAt: Date.now() + 20 * 60 * 1000 };
  fs.mkdirSync(DEV_DIR, { recursive: true });
  fs.writeFileSync(SESSION_FILE, JSON.stringify(session, null, 2));
  return session;
}

/* ------------------------------------------------------------ main ---- */
const LANG_KEY = 'fatoorah-rebuild:lang';
const setLangExpr = (lang) => `(() => { try { localStorage.setItem('${LANG_KEY}', ${JSON.stringify(lang)}); } catch(e){} return true; })()`;

/* Snapshot of the shell chrome — the parts that must be translated. Data
 * (customer names, invoice numbers) stays Arabic by design and is excluded. */
const SNAP_FN = String.raw`(() => {
  const txt = (el) => (el ? (el.textContent || '').replace(/\s+/g, ' ').trim() : '');
  const sb = document.querySelector('.sidebar');
  const rect = sb ? sb.getBoundingClientRect() : null;
  const labels = [...document.querySelectorAll('.sidebar .menu-item')].map((a) => txt(a)).filter(Boolean);
  const groups = [...document.querySelectorAll('.sidebar .menu-title')].map((a) => txt(a)).filter(Boolean);
  const main = document.querySelector('.main');
  const mainRect = main ? main.getBoundingClientRect() : null;
  return {
    lang: document.documentElement.lang,
    dir: document.documentElement.dir,
    vw: window.innerWidth,
    sidebarLeft: rect ? Math.round(rect.left) : null,
    sidebarRight: rect ? Math.round(rect.right) : null,
    sidebarWidth: rect ? Math.round(rect.width) : null,
    mainLeft: mainRect ? Math.round(mainRect.left) : null,
    labels,
    groups,
    title: document.title,
    bodyHead: txt(document.querySelector('.topbar')).slice(0, 160),
    kpi: [...document.querySelectorAll('.kpi, .kpi-card, .stat')].map((n) => txt(n)).slice(0, 4),
    currency: (txt(document.body).match(/ر\.س|SAR/g) || []).slice(0, 3),
  };
})()`;

const RAW_LEAK = /\b(undefined|null|NaN|\[object Object\])\b|\.\./;

(async () => {
  const runFile = path.join(DEV_DIR, 'run.json');
  if (!fs.existsSync(runFile)) throw new Error(`no dev stack at ${runFile} — run: node scripts/dev-up.mjs`);
  const run = JSON.parse(fs.readFileSync(runFile, 'utf8'));
  const session = await getSession(run.apiBase);
  const { child, port, wsPath } = await launchChrome(path.join(DEV_DIR, 'i18n-chrome-profile'));
  const cdp = await CDP.connect(`ws://127.0.0.1:${port}${wsPath}`);

  const attach = async (withSession) => {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Page.enable', {}, sessionId);
    const seed = withSession
      ? 'try{'
        + `localStorage.setItem("daftar2:auth:api", ${JSON.stringify(run.apiBase)});`
        + `localStorage.setItem("daftar2:auth:token", ${JSON.stringify(session.token)});`
        + `localStorage.setItem("daftar2:auth:me", ${JSON.stringify(JSON.stringify(session.me))});`
        + '}catch(e){}'
      : 'try{["daftar2:auth:api","daftar2:auth:token","daftar2:auth:me"].forEach(k => localStorage.removeItem(k));}catch(e){}';
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: seed }, sessionId);
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
    }, sessionId).catch(() => {});
    const page = {
      cdp,
      sessionId,
      ev: async (expr) => {
        const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, sessionId);
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
        return r.result.value;
      },
      waitFor: async (expr, label, ms = 12000) => {
        const t0 = Date.now();
        while (Date.now() - t0 < ms) {
          try { if (await page.ev(expr)) return true; } catch { /* navigating */ }
          await sleep(120);
        }
        throw new Error(`waitFor timed out: ${label}`);
      },
      goto: async (p) => { await cdp.send('Page.navigate', { url: run.uiBase + p }, sessionId); await sleep(500); },
      shot: async (name) => {
        if (!SHOT_DIR) return null;
        fs.mkdirSync(SHOT_DIR, { recursive: true });
        const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
        const f = path.join(SHOT_DIR, `${name}.png`);
        fs.writeFileSync(f, Buffer.from(data, 'base64'));
        return f;
      },
    };
    return page;
  };

  const userPage = await attach(true);
  const anonPage = await attach(false);

  // Each tab starts on about:blank, an opaque origin where localStorage writes
  // are silently dropped — so the first language switch before a real
  // navigation would be lost. Land on the app once, then every subsequent
  // navigation reads the stored language.
  for (const page of [userPage, anonPage]) {
    await page.goto('/');
    await page.waitFor(`document.readyState === 'complete'`, 'origin bootstrap');
    await sleep(600);
  }

  const snapFor = async (page, lang, screen) => {
    await page.ev(setLangExpr(lang));
    await page.goto(screen.path);
    await page.waitFor(`document.readyState === 'complete'`, `${screen.id} load`);
    await sleep(900);
    const snap = await page.ev(SNAP_FN);
    await page.shot(`${screen.id}-${lang}`);
    return snap;
  };

  const seen = { ar: {}, en: {} };
  for (const screen of SCREENS) {
    const ar = await snapFor(userPage, 'ar', screen);
    const en = await snapFor(userPage, 'en', screen);
    seen.ar[screen.id] = ar;
    seen.en[screen.id] = en;

    check(`${screen.id} ar lang/dir`, `${ar.lang}/${ar.dir}`, 'ar/rtl');
    check(`${screen.id} en lang/dir`, `${en.lang}/${en.dir}`, 'en/ltr');
    // The shell must mirror, not just relabel. The sidebar is docked to the
    // inline-start edge: the right edge in Arabic, the left edge in English.
    // A sidebar left pinned at 0 in Arabic is the classic "translated but not
    // mirrored" defect, so assert the geometry, not just the attribute.
    check(`${screen.id} ar sidebar docked right`, ar.sidebarRight !== null && ar.vw - ar.sidebarRight <= 1, true);
    check(`${screen.id} ar content starts at the left`, ar.mainLeft, 0);
    check(`${screen.id} en sidebar docked left`, en.sidebarLeft, 0);
    check(`${screen.id} en content clears the sidebar`, en.mainLeft, en.sidebarWidth);
    check(`${screen.id} ar chrome clean`, RAW_LEAK.test(`${ar.bodyHead} ${ar.labels.join(' ')}`), false);
    check(`${screen.id} en chrome clean`, RAW_LEAK.test(`${en.bodyHead} ${en.labels.join(' ')}`), false);
    check(`${screen.id} nav counted both ways`, ar.labels.length, en.labels.length);
  }

  /* Translation is real: the same menu must read differently in each language,
   * and the English menu must contain no Arabic letters. */
  const arNav = seen.ar.dashboard.labels.join(' | ');
  const enNav = seen.en.dashboard.labels.join(' | ');
  check('navigation text differs between languages', arNav !== enNav, true);
  check('english navigation has no arabic letters', /[\u0600-\u06FF]/.test(enNav), false);
  check('arabic navigation is arabic', /[\u0600-\u06FF]/.test(arNav), true, );

  /* Currency follows the language, not the locale of the data. */
  check('arabic screens show the riyal mark', seen.ar.dashboard.currency.includes('ر.س'), true);
  check('english screens show SAR', seen.en.dashboard.currency.includes('SAR'), true);
  check('english screens drop the arabic riyal mark', seen.en.dashboard.currency.includes('ر.س'), false);

  /* The in-app toggle: click it on a live page and the document must flip
   * without a navigation, then the choice must survive a reload. */
  await userPage.ev(setLangExpr('ar'));
  await userPage.goto('/Dashboard');
  await userPage.waitFor(`document.documentElement.dir === 'rtl'`, 'rtl dashboard');
  await sleep(700);
  await userPage.ev(`(() => { const b = document.querySelector('.user-chip'); b && b.click(); return true; })()`);
  await sleep(400);
  const clicked = await userPage.ev(`(() => {
    const btns = [...document.querySelectorAll('.popover button')];
    if (!btns.length) return 'no-popover-buttons';
    const labels = btns.map((b) => (b.textContent || '').trim());
    const btn = btns.find((b) => /English/i.test(b.textContent || ''));
    if (!btn) return 'labels:' + labels.join(',');
    btn.click();
    return (btn.textContent || '').trim();
  })()`);
  check('language button present in the account popover', clicked, 'English');
  await sleep(600);
  const afterToggle = await userPage.ev(SNAP_FN);
  check('toggle flips the document to ltr without a reload', `${afterToggle.lang}/${afterToggle.dir}`, 'en/ltr');
  check('toggle swaps the menu text', afterToggle.labels.join('|') === enNav.replace(/ \| /g, '|'), true);
  check('toggle swaps the currency mark', afterToggle.currency.includes('SAR'), true);
  const stored = await userPage.ev(`localStorage.getItem('${LANG_KEY}')`);
  check('chosen language is persisted', stored, 'en');

  await userPage.goto('/Dashboard');
  await userPage.waitFor(`document.readyState === 'complete'`, 'reload');
  await sleep(1200);
  const afterReload = await userPage.ev(SNAP_FN);
  check('language survives a reload', `${afterReload.lang}/${afterReload.dir}`, 'en/ltr');
  await userPage.ev(setLangExpr('ar'));

  /* Signed-out screens are bilingual too. */
  for (const screen of AUTH_SCREENS) {
    const ar = await snapFor(anonPage, 'ar', screen);
    const en = await snapFor(anonPage, 'en', screen);
    check(`${screen.id} ar lang/dir`, `${ar.lang}/${ar.dir}`, 'ar/rtl');
    check(`${screen.id} en lang/dir`, `${en.lang}/${en.dir}`, 'en/ltr');
    check(`${screen.id} ar sidebar absent`, ar.sidebarLeft, null);
    check(`${screen.id} title differs by language`, ar.title !== en.title, true);
    check(`${screen.id} en title has no arabic`, /[\u0600-\u06FF]/.test(en.title), false);
  }

  console.log(fails.length === 0
    ? `\nALL ${total} BILINGUAL / RTL CHECKS PASSED`
    : `\n${fails.length}/${total} CHECKS FAILED:\n - ${fails.join('\n - ')}`);

  child.kill('SIGKILL');
  process.exit(fails.length === 0 ? 0 : 1);
})().catch((e) => {
  console.error('ERROR', e.message);
  process.exit(1);
});
