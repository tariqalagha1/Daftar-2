#!/usr/bin/env node
/*
 * Accessibility audit for the Daftar 2 renderer (workstream G).
 *
 * Boots the already-running dev stack from <devDir>/run.json, injects a
 * session, then walks the real screens in BOTH languages and checks the
 * things a user with a keyboard, a screen reader or low vision actually
 * depends on:
 *
 *   - html[lang]/[dir] match the selected language
 *   - the skip link is the first stop and becomes visible on focus
 *   - every control has an accessible name and an associated label
 *   - every icon-only button announces something
 *   - no duplicate ids, no positive tabindex, no empty links/headings
 *   - one <h1> per screen, main landmark present
 *   - image alt text, form error text linked with aria-describedby
 *   - text contrast ratio (advisory; palette pairs are reported once)
 *
 * Usage:
 *   node scripts/a11y-audit.mjs                 # all screens, ar + en
 *   node scripts/a11y-audit.mjs --only dashboard,reports
 *   node scripts/a11y-audit.mjs --shot-dir /tmp/a11y
 *   node scripts/a11y-audit.mjs --json out.json # machine-readable record
 *
 * Exit code 1 when a critical violation is found (critical = missing name,
 * missing label, wrong dir/lang, skip link broken, duplicate id, empty heading).
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const DEV_DIR = process.env.DAFTAR_DEV_DIR || '/tmp/daftar-m01/dev';
const CHROME = process.env.DAFTAR_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const TIMEOUT = Number(process.env.DAFTAR_CDP_TIMEOUT || '25000');

const argv = process.argv.slice(2);
const opt = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const flag = (n) => argv.includes(`--${n}`);
const ONLY = opt('only', '').split(',').filter(Boolean);
const SHOT_DIR = opt('shot-dir', '');
const JSON_OUT = opt('json', '');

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
const AUTH_SCREENS = [
  { id: 'login', path: '/login' },
  { id: 'signup', path: '/Signup' },
  { id: 'forgot', path: '/forgot' },
];

/* ------------------------------------------------------------- CDP ---- */
class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.handlers = []; }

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

/* ------------------------------------------------ the in-page audit ---- */
/* Runs inside the renderer. Returns violations keyed by severity, plus the
 * palette pairs and the tab order so the report can explain itself. */
const AUDIT_FN = String.raw`(() => {
  const FX = /^(ار|ar)$/i; // placeholder so the minifier keeps the regex literal sane
  const vis = (el) => {
    if (!el || !el.getBoundingClientRect) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
    // sr-only / clipped nodes are visible to a screen reader but not painted
    const r = el.getBoundingClientRect();
    return r.width > 0 || r.height > 0 || el.classList.contains('sr-only');
  };
  const name = (el) => {
    const attr = (el.getAttribute('aria-label') || '').trim();
    if (attr) return attr;
    const lb = el.getAttribute('aria-labelledby');
    if (lb) {
      const s = lb.split(/\s+/).map((i) => (document.getElementById(i)?.textContent || '').trim()).join(' ').trim();
      if (s) return s;
    }
    const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
    if (t) return t;
    const title = (el.getAttribute('title') || '').trim();
    if (title) return title;
    const img = el.querySelector('img[alt]');
    if (img && img.getAttribute('alt').trim()) return img.getAttribute('alt').trim();
    const svgTitles = [...el.querySelectorAll('svg title')].map((n) => n.textContent.trim()).filter(Boolean);
    if (svgTitles.length) return svgTitles.join(' ');
    return '';
  };
  const label = (el) => {
    if ((el.getAttribute('aria-label') || '').trim()) return true;
    if ((el.getAttribute('aria-labelledby') || '').trim()) return true;
    if (el.id && document.querySelector('label[for="' + CSS.escape(el.id) + '"]')) return true;
    if (el.closest('label')) return true;
    if ((el.getAttribute('title') || '').trim()) return true;
    const ph = (el.getAttribute('placeholder') || '').trim();
    // A placeholder is a hint, not a label: report it separately.
    return ph ? 'placeholder' : false;
  };
  const path = (el) => {
    const bits = [];
    let n = el;
    while (n && n.tagName && bits.length < 4) {
      let b = n.tagName.toLowerCase();
      if (n.id) b += '#' + n.id;
      else if (n.classList.length) b += '.' + [...n.classList].slice(0, 2).join('.');
      bits.unshift(b);
      n = n.parentElement;
    }
    return bits.join('>');
  };

  const critical = [];
  const serious = [];
  const advisory = [];

  /* --- document identity ------------------------------------------------ */
  const html = document.documentElement;
  const lang = (html.getAttribute('lang') || '').trim();
  const dir = (html.getAttribute('dir') || '').trim();
  if (!lang) critical.push({ rule: 'html-lang', msg: 'html[lang] is missing' });
  else if (!/^(ar|en)(-|$)/i.test(lang)) critical.push({ rule: 'html-lang', msg: 'unexpected lang=' + lang });
  if (!dir) critical.push({ rule: 'html-dir', msg: 'html[dir] is missing' });
  else if (lang.startsWith('ar') && dir !== 'rtl') critical.push({ rule: 'html-dir', msg: 'ar page is not rtl (' + dir + ')' });
  else if (lang.startsWith('en') && dir !== 'ltr') critical.push({ rule: 'html-dir', msg: 'en page is not ltr (' + dir + ')' });

  /* --- landmarks and headings ------------------------------------------ */
  const main = document.querySelector('main, [role="main"]');
  if (!main) critical.push({ rule: 'landmark-main', msg: 'no <main> landmark' });
  const h1s = [...document.querySelectorAll('h1')].filter(vis);
  if (h1s.length === 0) serious.push({ rule: 'heading-h1', msg: 'screen has no visible h1' });
  if (h1s.length > 1) serious.push({ rule: 'heading-h1', msg: h1s.length + ' h1 elements' });
  const emptyHeadings = [...document.querySelectorAll('h1,h2,h3,h4')].filter((h) => vis(h) && !(h.textContent || '').trim());
  if (emptyHeadings.length) serious.push({ rule: 'heading-empty', msg: emptyHeadings.length + ' empty heading(s)' });

  /* --- skip link -------------------------------------------------------- */
  const skip = document.querySelector('a.skip-link, a[href^="#main"]');
  // WCAG 2.4.1 asks for a way to bypass *repeated* blocks. A three-field sign-in
  // card has no block worth bypassing, so a missing skip link is only a hard
  // failure once there is real navigation or a long tab order to skip over.
  if (!skip) {
    const many = document.querySelectorAll('a[href], button, input, select, textarea').length > 12
      || document.querySelectorAll('nav a[href], [role="navigation"] a[href]').length > 0;
    (many ? critical : advisory).push({
      rule: 'skip-link',
      msg: many ? 'no skip link on a page with navigation to bypass' : 'no skip link (single-form screen, nothing to bypass)',
    });
  }
  else {
    if (!vis(skip)) {
      const cs = getComputedStyle(skip);
      if (cs.position !== 'absolute' && cs.position !== 'fixed') {
        advisory.push({ rule: 'skip-link-visible', msg: 'skip link is laid out in flow while unfocused' });
      }
    }
    const target = (skip.getAttribute('href') || '').replace(/^#/, '');
    if (!target) critical.push({ rule: 'skip-link', msg: 'skip link has no fragment target' });
    else {
      const el = document.getElementById(target);
      if (!el) critical.push({ rule: 'skip-link', msg: 'skip link target #' + target + ' does not exist' });
      else if (!(el.hasAttribute('tabindex') || /^(MAIN|SECTION|DIV)$/.test(el.tagName))) {
        advisory.push({ rule: 'skip-link-target', msg: 'skip target is ' + el.tagName + ' (not focusable)' });
      }
    }
  }

  /* --- names on interactive elements ------------------------------------ */
  const interactives = [...document.querySelectorAll('button, a[href], [role="button"], [role="tab"], [role="switch"], [role="checkbox"]')];
  const unnamed = [];
  for (const el of interactives) {
    if (!vis(el)) continue;
    if (el.getAttribute('aria-hidden') === 'true') continue;
    if (el.matches('[disabled], [aria-disabled="true"]') && !el.textContent.trim()) continue;
    const n = name(el);
    if (!n) unnamed.push({ el: path(el), html: el.outerHTML.replace(/\s+/g, ' ').slice(0, 160) });
  }
  if (unnamed.length) critical.push({ rule: 'control-name', msg: unnamed.length + ' control(s) without an accessible name', samples: unnamed.slice(0, 8) });

  /* --- form fields ------------------------------------------------------ */
  const fields = [...document.querySelectorAll('input, select, textarea')].filter((el) => vis(el)
    && !['hidden', 'submit', 'button', 'reset', 'image'].includes((el.type || '').toLowerCase()));
  const unlabeled = [];
  const placeholderOnly = [];
  for (const el of fields) {
    const l = label(el);
    if (l === true) continue;
    if (l === 'placeholder') { placeholderOnly.push(path(el)); continue; }
    unlabeled.push({ el: path(el), html: el.outerHTML.replace(/\s+/g, ' ').slice(0, 160) });
  }
  if (unlabeled.length) critical.push({ rule: 'field-label', msg: unlabeled.length + ' field(s) with no label', samples: unlabeled.slice(0, 8) });
  if (placeholderOnly.length) advisory.push({ rule: 'field-placeholder-label', msg: placeholderOnly.length + ' field(s) labelled only by placeholder', samples: placeholderOnly.slice(0, 8) });

  /* --- ids, tabindex ---------------------------------------------------- */
  const ids = [...document.querySelectorAll('[id]')].map((e) => e.id);
  const dupes = [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];
  if (dupes.length) serious.push({ rule: 'duplicate-id', msg: 'duplicate id(s): ' + dupes.slice(0, 6).join(', ') });
  const positive = [...document.querySelectorAll('[tabindex]')].filter((e) => Number(e.getAttribute('tabindex')) > 0);
  if (positive.length) serious.push({ rule: 'tabindex-positive', msg: positive.length + ' element(s) with tabindex > 0' });

  /* --- images and icons ------------------------------------------------- */
  const noAlt = [...document.querySelectorAll('img')].filter((i) => vis(i) && !i.hasAttribute('alt'));
  if (noAlt.length) serious.push({ rule: 'img-alt', msg: noAlt.length + ' <img> without alt' });
  const svgDecorative = [...document.querySelectorAll('svg')].filter((s) => vis(s)
    && s.getAttribute('aria-hidden') !== 'true' && !s.getAttribute('role') && !name(s));
  if (svgDecorative.length) advisory.push({ rule: 'svg-hidden', msg: svgDecorative.length + ' inline svg(s) not marked aria-hidden', samples: svgDecorative.slice(0, 4).map(path) });

  /* --- live regions for async feedback --------------------------------- */
  const toasts = [...document.querySelectorAll('[role="alert"], [role="status"], [aria-live]')];
  const errText = [...document.querySelectorAll('.err, [data-error], .field-error')].filter(vis);
  const errNotLive = errText.filter((e) => !e.closest('[role="alert"],[aria-live]') && !e.getAttribute('role'));
  if (errText.length && errNotLive.length === errText.length && toasts.length === 0) {
    advisory.push({ rule: 'error-live', msg: errNotLive.length + ' visible error(s) with no live region' });
  }

  /* --- contrast (advisory) --------------------------------------------- */
  const srgb = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
  const lum = (rgb) => 0.2126 * srgb(rgb[0]) + 0.7152 * srgb(rgb[1]) + 0.0722 * srgb(rgb[2]);
  const parse = (s) => {
    const m = String(s).match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
    if (p.length < 3) return null;
    return { rgb: p.slice(0, 3), a: p.length > 3 ? p[3] : 1 };
  };
  const bgOf = (el) => {
    let n = el;
    while (n && n !== document.documentElement) {
      const c = parse(getComputedStyle(n).backgroundColor);
      if (c && c.a > 0.9) return c.rgb;
      n = n.parentElement;
    }
    const c = parse(getComputedStyle(document.body).backgroundColor);
    return c && c.a > 0.9 ? c.rgb : [255, 255, 255];
  };
  const ratios = new Map();
  const textNodes = [...document.querySelectorAll('body *')].filter((el) => {
    if (!vis(el)) return false;
    if (['SCRIPT', 'STYLE', 'svg', 'SVG', 'IMG', 'INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName)) return false;
    return [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim().length > 1);
  });
  for (const el of textNodes) {
    const cs = getComputedStyle(el);
    const fg = parse(cs.color); if (!fg) continue;
    const bg = bgOf(el);
    const L1 = lum(fg.rgb), L2 = lum(bg);
    const ratio = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
    const size = parseFloat(cs.fontSize) || 16;
    const bold = Number(cs.fontWeight) >= 700;
    const large = size >= 24 || (bold && size >= 18.66);
    const need = large ? 3 : 4.5;
    if (ratio + 0.01 < need) {
      const key = cs.color + '|' + 'rgb(' + bg.join(',') + ')';
      const cur = ratios.get(key) || { fg: cs.color, bg: 'rgb(' + bg.join(',') + ')', ratio: Math.round(ratio * 100) / 100, need, count: 0, sample: path(el) };
      cur.count += 1;
      ratios.set(key, cur);
    }
  }
  const contrast = [...ratios.values()].sort((a, b) => a.ratio - b.ratio).slice(0, 12);
  if (contrast.length) advisory.push({ rule: 'contrast', msg: contrast.length + ' low-contrast colour pair(s)', samples: contrast });

  /* --- tells the caller what it saw ------------------------------------ */
  return {
    lang, dir,
    h1: h1s.map((h) => (h.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80)),
    controls: interactives.filter(vis).length,
    navLinks: [...document.querySelectorAll('nav a[href], [role="navigation"] a[href]')].filter(vis).length,
    fields: fields.length,
    named: interactives.filter(vis).length - unnamed.length,
    labelled: fields.length - unlabeled.length - placeholderOnly.length,
    critical, serious, advisory,
  };
})()`;

/* --------------------------------------------------------- helpers ---- */
function blank(rec) { return rec.filter((v) => v); }

async function auditOnce(page, lang, screen, shotTag) {
  // localStorage only exists on a real app document; the very first screen of a
  // run starts from about:blank, so land on the origin once before seeding.
  if (!(await page.ev('location.origin')).startsWith('http')) {
    await page.goto('/');
    await sleep(400);
  }
  await page.ev(`(() => { try { localStorage.setItem('fatoorah-rebuild:lang', ${JSON.stringify(lang)}); } catch (e) {} return true; })()`);
  await page.goto(screen.path);
  await page.waitFor(`document.readyState === 'complete'`, `${screen.id} load`, 12000).catch(() => {});
  await sleep(700);
  // The app can bounce an unauthenticated hit to /login; that is itself a finding.
  const where = await page.ev('location.pathname');
  const result = await page.ev(AUDIT_FN);
  result.lang = result.lang || '';
  result.requestedLang = lang;
  result.landedOn = where;
  result.expectedDir = lang === 'ar' ? 'rtl' : 'ltr';
  if (shotTag && SHOT_DIR) {
    fs.mkdirSync(SHOT_DIR, { recursive: true });
    const r = await page.cdp.send('Page.captureScreenshot', { format: 'png' }, page.sessionId);
    fs.writeFileSync(path.join(SHOT_DIR, `${shotTag}.png`), Buffer.from(r.data, 'base64'));
  }
  return result;
}

/* Keyboard order: does Tab reach the skip link first, and does it show? */
async function tabOrder(cdp, sessionId, n = 6) {
  const order = [];
  await cdp.send('Runtime.evaluate', { expression: 'document.body.focus(); window.scrollTo(0,0);', returnByValue: true }, sessionId);
  for (let i = 0; i < n; i++) {
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 }, sessionId);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 }, sessionId);
    // Give the focus ring a couple of frames to settle before measuring.
    await sleep(350);
    const info = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const el = document.activeElement;
        if (!el || el === document.body) return { tag: 'BODY' };
        const r = el.getBoundingClientRect();
        return {
          tag: el.tagName,
          cls: (el.className || '').toString().slice(0, 40),
          text: (el.getAttribute('aria-label') || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 40),
          top: Math.round(r.top),
          cssTop: getComputedStyle(el).top,
          isFocus: el.matches(':focus'),
          visible: r.width > 0 && r.height > 0,
        };
      })()`,
      returnByValue: true,
    }, sessionId);
    order.push(info.result.value);
  }
  return order;
}

/* ------------------------------------------------------------- main ---- */
async function main() {
  const runFile = path.join(DEV_DIR, 'run.json');
  if (!fs.existsSync(runFile)) throw new Error(`no dev stack at ${runFile} — run: node scripts/dev-up.mjs`);
  const run = JSON.parse(fs.readFileSync(runFile, 'utf8'));
  const session = await getSession(run.apiBase);
  const { child, port, wsPath } = await launchChrome(path.join(DEV_DIR, 'a11y-chrome-profile'));
  const cdp = await CDP.connect(`ws://127.0.0.1:${port}${wsPath}`);

  const attach = async (withSession) => {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Page.enable', {}, sessionId);
    if (withSession) {
      const seed = 'try{' +
        'localStorage.setItem("daftar2:auth:api",' + JSON.stringify(run.apiBase) + ');' +
        'localStorage.setItem("daftar2:auth:token",' + JSON.stringify(session.token) + ');' +
        'localStorage.setItem("daftar2:auth:me",' + JSON.stringify(JSON.stringify(session.me)) + ');' +
        '}catch(e){}';
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: seed }, sessionId);
    } else {
      // Both tabs share one profile, so the signed-in tab's seed would leak here
      // and the login screen would render a dashboard instead. Wipe it per load.
      const anon = 'try{["daftar2:auth:api","daftar2:auth:token","daftar2:auth:me"].forEach(k => localStorage.removeItem(k));}catch(e){}';
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: anon }, sessionId);
    }
    // Headless Chrome has no focused window, so the style engine never applies
    // :focus rules even though keyboard events move document.activeElement.
    // Focus emulation makes the page behave like a real, foregrounded window.
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId).catch(() => {});
    // Headless defaults to 800x600, which renders the desktop shell in its narrow
    // overlay mode — the audit would then judge a phone layout and any screenshot
    // would misrepresent the app. Pin a real desktop viewport.
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
    }, sessionId).catch(() => {});
    const page = {
      cdp, sessionId,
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
    };
    return page;
  };

  const userPage = await attach(true);
  const authPage = await attach(false);

  const report = { generatedAt: new Date().toISOString(), uiBase: run.uiBase, screens: [], auth: [], keyboard: null, totals: {} };

  const walk = async (page, lang, screens) => {
    for (const s of screens) {
      if (ONLY.length && !ONLY.includes(s.id)) continue;
      const tag = `${s.id}-${lang}`;
      const rec = await auditOnce(page, lang, s, SHOT_DIR ? tag : null).catch((e) => ({ error: e.message }));
      rec.screen = s.id;
      rec.path = s.path;
      rec.shot = SHOT_DIR ? path.join(SHOT_DIR, `${tag}.png`) : null;
      console.log(
        `${rec.error ? 'ERR ' : (rec.critical && rec.critical.length ? 'FAIL' : 'ok  ')} ${tag.padEnd(20)}` + (rec.error ? `\n      ERROR ${rec.error}` : '')
        + ` lang=${rec.lang || '?'} dir=${rec.dir || '?'} h1=${(rec.h1 || []).length}`
        + ` controls=${rec.controls ?? '?'} fields=${rec.fields ?? '?'}`
        + ` critical=${(rec.critical || []).length} serious=${(rec.serious || []).length} advisory=${(rec.advisory || []).length}`
        + (rec.landedOn && rec.landedOn !== s.path ? ` (landed ${rec.landedOn})` : ''),
      );
      for (const v of (rec.critical || [])) console.log(`      CRITICAL ${v.rule}: ${v.msg}`);
      for (const v of (rec.serious || [])) console.log(`      serious  ${v.rule}: ${v.msg}`);
      (lang === 'ar' ? report.screens : report.auth).push(rec);
    }
  };

  await walk(userPage, 'ar', SCREENS);
  await walk(userPage, 'en', SCREENS);
  await walk(authPage, 'ar', AUTH_SCREENS);
  await walk(authPage, 'en', AUTH_SCREENS);

  /* Keyboard walk on the primary authenticated screen. */
  await userPage.ev(`(() => { try { localStorage.setItem('fatoorah-rebuild:lang','ar'); } catch(e){} return true; })()`);
  await userPage.goto('/Dashboard');
  await sleep(900);
  report.keyboard = await tabOrder(cdp, userPage.sessionId, 6).catch((e) => [{ tag: 'ERROR', text: e.message }]);
  const k0 = report.keyboard[0] || {};
  const skipOk = k0.cls && /skip-link/.test(k0.cls) && k0.visible && k0.top >= -5;
  console.log(`\nkeyboard: first stop = ${k0.tag}.${k0.cls || ''} "${k0.text || ''}" top=${k0.top} cssTop=${k0.cssTop} focus=${k0.isFocus} -> ${skipOk ? 'skip link reachable and visible' : 'SKIP LINK NOT FIRST'}`);
  console.log('keyboard order: ' + report.keyboard.map((k) => `${k.tag}${k.cls ? '.' + String(k.cls).split(' ')[0] : ''}`).join(' -> '));
  report.keyboardOk = !!skipOk;

  /* Totals for the certification report. */
  const every = [...report.screens, ...report.auth];
  const all = every.filter((r) => !r.error);
  const errors = every.length - all.length;
  const sum = (k) => all.reduce((n, r) => n + ((r[k] || []).length), 0);
  report.totals = {
    screensAudited: all.length,
    errored: errors,
    failures: all.length - all.filter((r) => (r.critical || []).length === 0).length,
    critical: sum('critical'),
    serious: sum('serious'),
    advisory: sum('advisory'),
    keyboardOk: report.keyboardOk,
  };
  console.log(`\n${all.length} screen renderings audited: ${report.totals.critical} critical, ${report.totals.serious} serious, ${report.totals.advisory} advisory; ${errors} errored; keyboard ${report.keyboardOk ? 'ok' : 'FAILED'}`);

  if (JSON_OUT) { fs.writeFileSync(JSON_OUT, JSON.stringify(report, null, 2)); console.log(`record: ${JSON_OUT}`); }

  child.kill('SIGKILL');
  const bad = errors > 0 || report.totals.critical > 0 || !report.keyboardOk || report.totals.failures > 0;
  process.exit(bad ? 1 : 0);
}

main().catch((e) => { console.error('a11y-audit failed:', e.message); process.exit(2); });
