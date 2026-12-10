// Desktop shell for Daftar (دفتر).
//
// The website is pre-built into dist/ (one index.html per route), so this file
// only has to do three things: give the pages a real origin so the browser
// storage the app relies on keeps working, serve dist/ over that origin, and
// put it in a window.

const { app, BrowserWindow, Menu, protocol, shell, screen, dialog, net } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');

const DIST = path.join(__dirname, 'dist');
const ICON = path.join(__dirname, 'icons', 'icon.ico');
const SCHEME = 'daftar2';
const HOST = 'app';

// Where the authentication API lives. A packaged build can be pointed at a
// hosted server with DAFTAR_API_URL; otherwise the shell starts a local one on
// a free loopback port (see backend.cjs) and points the window at it.
const { Backend } = require('./backend.cjs');
let API_BASE = (process.env.DAFTAR2_API_URL || '').replace(/\/+$/, '');
let backend = null;

// The API source and its native database module sit beside the shell in
// development and inside Resources/ once packaged.
function backendPaths() {
  const dev = !app.isPackaged;
  return {
    serverDir: dev
      ? path.resolve(__dirname, '..', '..', 'app-auth')
      : path.join(process.resourcesPath, 'app-auth'),
    // Packaged builds carry one self-contained app-auth tree, including its
    // production node_modules, so the native driver resolves its own `bindings`
    // dependency instead of relying on a sibling folder.
    sqliteModule: dev
      ? path.join(__dirname, 'node_modules', 'better-sqlite3')
      : path.join(process.resourcesPath, 'app-auth', 'node_modules', 'better-sqlite3'),
  };
}

// Daftar 2 runs beside the original Daftar: its own app name, its own
// Application Support folder and its own custom scheme, so the two apps can
// never read each other's storage.
app.setName('Daftar 2');
// Isolation: packaging verification and mission tests run against a throwaway
// profile with a synthetic company, never the owner's live data. Honour an
// explicit --user-data-dir (Chromium's own switch) or DAFTAR2_USER_DATA, and
// fall back to the per-app Application Support folder only when neither is set.
{
  const flag = process.argv.find((a) => a.startsWith('--user-data-dir='));
  const override = process.env.DAFTAR2_USER_DATA || (flag ? flag.split('=').slice(1).join('=') : '');
  app.setPath('userData', override ? path.resolve(override) : path.join(app.getPath('appData'), 'Daftar 2'));
}

// A plain file:// page has no storage worth having; a "standard, secure"
// custom scheme behaves like https, so localStorage (where Daftar keeps its
// records, accounts and language choice) survives between runs.
protocol.registerSchemesAsPrivileged([
  {
    scheme: SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  },
]);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
};

// Never let a crafted address read a file outside dist/.
function insideDist(target) {
  const rel = path.relative(DIST, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

async function isFile(target) {
  try {
    return (await fsp.stat(target)).isFile();
  } catch (e) {
    return false;
  }
}

async function pick(pathname) {
  let p = decodeURIComponent(pathname);
  if (p.endsWith('/')) p += 'index.html';
  const direct = path.join(DIST, p);
  if (insideDist(direct) && (await isFile(direct))) return direct;
  // "/Invoices" is a folder holding index.html, exactly like the static site.
  const asFolder = path.join(DIST, p, 'index.html');
  if (insideDist(asFolder) && (await isFile(asFolder))) return asFolder;
  const fallback = path.join(DIST, 'index.html');
  return (await isFile(fallback)) ? fallback : null;
}

// The window lives on the secure custom origin, so a direct http://127.0.0.1
// call from the page counts as mixed content and Chromium blocks it. Requests
// to daftar2://api/* are forwarded to the local service instead, which keeps
// everything on one origin and needs no relaxed browser flags.
async function proxyApi(request) {
  const cors = {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type,authorization,x-requested-with',
    'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    'cache-control': 'no-store',
  };
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  const url = new URL(request.url);
  // Callers already address /api/... explicitly, so the path is forwarded as
  // written; the backend also owns a few non-/api routes (e.g. /v/verify).
  const target = `${API_BASE}${url.pathname}${url.search}`;
  const headers = new Headers();
  request.headers.forEach((value, key) => {
    if (!['host', 'origin', 'referer', 'connection', 'content-length'].includes(key)) headers.set(key, value);
  });
  const init = { method: request.method, headers };
  if (!['GET', 'HEAD'].includes(request.method)) init.body = Buffer.from(await request.arrayBuffer());
  const res = await net.fetch(target, init);
  const out = new Headers(cors);
  res.headers.forEach((value, key) => {
    if (!['content-encoding', 'transfer-encoding', 'content-length', 'access-control-allow-origin'].includes(key)) {
      out.set(key, value);
    }
  });
  return new Response(Buffer.from(await res.arrayBuffer()), { status: res.status, headers: out });
}

// No inline script, no remote script, no plugin, no frame: the window only ever
// runs the bundle that shipped inside the installer. Style attributes stay
// allowed because the UI positions a few things inline.
const CSP = [
  "default-src 'self' daftar2:",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: daftar2:",
  "font-src 'self' data:",
  "connect-src 'self' daftar2:",
  "media-src 'self' data: blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

async function serve(request) {
  const url = new URL(request.url);
  if (url.hostname === 'api') return proxyApi(request);
  if (url.hostname && url.hostname !== HOST) {
    return new Response('Not found', { status: 404 });
  }
  const file = await pick(url.pathname === '' ? '/' : url.pathname);
  if (!file) return new Response('dist/ is missing — run npm run build', { status: 404 });
  const body = await fsp.readFile(file);
  const type = TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
  const headers = { 'content-type': type };
  if (type.startsWith('text/html')) headers['content-security-policy'] = CSP;
  return new Response(body, { headers });
}

// Laptops are often narrower than 1440x940, so the window never opens bigger
// than the screen: it is clamped to the space the taskbar leaves, then centred.
function windowSize() {
  const area = screen.getPrimaryDisplay().workAreaSize;
  return {
    width: Math.min(1440, Math.max(760, area.width - 40)),
    height: Math.min(940, Math.max(560, area.height - 60)),
  };
}

// Remember where the person last had the window, so the program reopens the
// same way. Kept in Electron's own folder for this app, never beside the exe.
function stateFile() {
  return path.join(app.getPath('userData'), 'window-state.json');
}

function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    if (!Number.isFinite(s.width) || !Number.isFinite(s.height)) return null;
    if (s.width < 760 || s.height < 540) return null;
    // Reuse the old spot only while it is still on a screen the person has
    // (a window saved on a big monitor would otherwise open off-screen).
    if (Number.isFinite(s.x) && Number.isFinite(s.y)) {
      const onScreen = screen.getAllDisplays().some((d) => {
        const a = d.workArea;
        return (
          s.x >= a.x - 60 &&
          s.y >= a.y - 10 &&
          s.x < a.x + a.width - 160 &&
          s.y < a.y + a.height - 120
        );
      });
      if (!onScreen) {
        delete s.x;
        delete s.y;
      }
    }
    return s;
  } catch (e) {
    return null;
  }
}

function saveState(win) {
  try {
    const b = win.getNormalBounds();
    fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
    fs.writeFileSync(stateFile(), JSON.stringify({ ...b, maximized: win.isMaximized() }), 'utf8');
  } catch (e) {
    // A window that cannot remember its place is not worth a message.
  }
}

function createWindow() {
  const fit = windowSize();
  const saved = loadState();
  const placed =
    saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)
      ? { x: saved.x, y: saved.y }
      : { center: true };
  const iconFile = ICON;
  const win = new BrowserWindow({
    width: saved ? Math.min(saved.width, fit.width) : fit.width,
    height: saved ? Math.min(saved.height, fit.height) : fit.height,
    ...placed,
    minWidth: Math.min(900, fit.width),
    minHeight: Math.min(620, fit.height),
    show: false,
    backgroundColor: '#fafafa',
    title: 'دفتر ٢ | Daftar 2',
    ...(fs.existsSync(iconFile) ? { icon: iconFile } : {}),
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      spellcheck: false,
      preload: path.join(__dirname, 'preload.cjs'),
      // Sandboxed preloads cannot read env vars, so the API address travels
      // as an argument; preload.cjs exposes exactly that one value. It points
      // at the app's own origin, which the main process proxies to the local
      // service (see proxyApi) so the page never talks http off-origin.
      additionalArguments: [`--daftar2-api=${SCHEME}://api`],
    },
  });

  win.once('ready-to-show', () => {
    win.show();
    if (saved && saved.maximized) win.maximize();
  });
  win.setMenuBarVisibility(false);
  // This window has no business asking for the camera, the microphone, the
  // location or OS notifications; refuse every request and every check.
  win.webContents.session.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  win.webContents.session.setPermissionCheckHandler(() => false);
  // The program keeps its own title per screen; a page may not rename the window.
  win.on('page-title-updated', (ev) => ev.preventDefault());
  // Anything that wants a browser window gets the person's browser instead.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (ev, url) => {
    if (!url.startsWith(`${SCHEME}://${HOST}/`)) {
      ev.preventDefault();
      if (url.startsWith('http://') || url.startsWith('https://')) shell.openExternal(url);
    }
  });

  // The bar is hidden, so the keys a person expects have to be wired here:
  // F11 for full screen, Ctrl +/-/0 for larger or smaller text.
  win.webContents.on('before-input-event', (ev, input) => {
    if (input.type !== 'keyDown') return;
    const ctrl = input.control || input.meta;
    const wc = win.webContents;
    if (input.key === 'F11') {
      win.setFullScreen(!win.isFullScreen());
      ev.preventDefault();
      return;
    }
    if (ctrl && (input.key === '+' || input.key === '=')) {
      wc.setZoomLevel(Math.min(wc.getZoomLevel() + 0.5, 3));
      ev.preventDefault();
      return;
    }
    if (ctrl && input.key === '-') {
      wc.setZoomLevel(Math.max(wc.getZoomLevel() - 0.5, -3));
      ev.preventDefault();
      return;
    }
    if (ctrl && input.key === '0') {
      wc.setZoomLevel(0);
      ev.preventDefault();
    }
  });

  // Remember the size and place for next time.
  const remember = () => {
    if (!win.isMinimized() && !win.isFullScreen()) saveState(win);
  };
  win.on('resize', remember);
  win.on('move', remember);
  win.on('maximize', remember);
  win.on('unmaximize', remember);
  win.on('close', () => saveState(win));

  win.loadURL(`${SCHEME}://${HOST}/`);
  return win;
}

app.setAppUserModelId('sa.daftar2.app');

// A second copy would fight the first over the same saved records.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const [win] = BrowserWindow.getAllWindows();
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
}

// The bar stays hidden, but its shortcuts (copy, paste, reload) keep working.
const menu = Menu.buildFromTemplate([
  { label: 'Daftar 2', submenu: [{ role: 'reload' }, { role: 'forceReload' }, { type: 'separator' }, { role: 'quit' }] },
  { role: 'editMenu' },
  { role: 'viewMenu' },
]);

app.whenReady().then(async () => {
  protocol.handle(SCHEME, serve);
  if (!fs.existsSync(path.join(DIST, 'index.html'))) {
    // Still open a window so the person sees a message instead of nothing.
    const win = new BrowserWindow({ width: 640, height: 360, backgroundColor: '#fafafa' });
    win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
      '<body style="font-family:system-ui;padding:32px;text-align:center">'
      + '<h2>Daftar 2</h2><p>The pages are not built yet. Run <code>npm run build</code> in the app folder.</p></body>'
    ));
    return;
  }
  Menu.setApplicationMenu(menu);

  // No PostgreSQL, no terminal, no second step: the window only opens once the
  // database service is answering, so the first screen a person sees is a
  // working one. If it cannot start, say why instead of showing a blank page.
  if (!API_BASE) {
    try {
      const { serverDir, sqliteModule } = backendPaths();
      backend = new Backend({
        serverDir,
        sqliteModule,
        dataDir: path.join(app.getPath('userData'), 'data'),
        logDir: path.join(app.getPath('userData'), 'logs'),
      });
      await backend.start();
      API_BASE = backend.baseUrl;
    } catch (err) {
      const win = new BrowserWindow({ width: 720, height: 460, backgroundColor: '#fafafa', title: 'دفتر ٢ | Daftar 2' });
      const message = String(err && err.message ? err.message : err).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
      win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
        '<body style="font-family:system-ui;padding:32px;line-height:1.6">'
        + '<h2>Daftar 2 could not start its database</h2>'
        + `<pre style="white-space:pre-wrap;background:#f4f4f5;padding:16px;border-radius:8px">${message}</pre>`
        + '<p>The log is in the app&#39;s Application Support folder, under logs/backend.log.</p></body>'
      ));
      return;
    }
  }

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}).catch((err) => {
  // Startup failures must leave a trace on disk, not just a dialog.
  try {
    const dir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'startup-error.log'), `${new Date().toISOString()} ${err && err.stack ? err.stack : err}\n`);
  } catch (e) { /* nothing else we can do */ }
  dialog.showErrorBox('Daftar 2 could not start', String(err && err.message ? err.message : err));
  app.quit();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// The child holds the SQLite file; it must close cleanly (WAL checkpoint) so the
// next launch does not have to recover a hot journal.
app.on('before-quit', async (ev) => {
  if (!backend) return;
  ev.preventDefault();
  const b = backend;
  backend = null;
  try { await b.stop(); } finally { app.quit(); }
});
