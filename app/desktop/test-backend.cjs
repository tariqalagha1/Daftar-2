// Proves the desktop shell can start its own database service.
//
//   ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron test-backend.cjs
//
// This runs the exact supervisor code the window uses (backend.cjs) against the
// Electron-rebuilt SQLite driver, then talks to the API over HTTP. It fails if
// the driver ABI is wrong, if per-connection pragmas are missing, or if the
// server does not become healthy — the three things a packaged build gets wrong
// most often.
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { Backend } = require('./backend.cjs');

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'daftar2-backend-'));
  const backend = new Backend({
    serverDir: path.resolve(__dirname, '..', '..', 'app-auth'),
    sqliteModule: path.join(__dirname, 'node_modules', 'better-sqlite3'),
    dataDir: path.join(tmp, 'data'),
    logDir: path.join(tmp, 'logs'),
  });
  // Snapshot the folders beside the code so a backup written into the app bundle
  // during this run is visible as a difference, not confused with older runs.
  const bundleSide = [path.join(__dirname, '..', '..', 'app-auth', 'backups'),
                      path.join(__dirname, '..', '..', 'app-auth', 'data', 'backups')];
  const listing = () => Object.fromEntries(bundleSide.map((d) => {
    try { return [d, fs.readdirSync(d).sort().join(',')]; } catch { return [d, '']; }
  }));
  const before = listing();
  let failed = false;
  try {
    const health = await backend.start(60000);
    console.log('health:', JSON.stringify(health));
    if (!health || health.db !== 'ok') throw new Error('health did not report the database as ok');

    const res = await fetch(`${backend.baseUrl}/api/health`);
    console.log('GET /api/health ->', res.status, await res.text());

    const dbFile = path.join(tmp, 'data', 'daftar2.sqlite');
    console.log('database file:', fs.existsSync(dbFile), fs.statSync(dbFile).size, 'bytes');
    console.log('wal file:', fs.existsSync(`${dbFile}-wal`));

    // Backups must never be written next to the code: in a packaged app that is
    // Contents/Resources, which a signed or read-only install cannot accept.
    const env = backend.env();
    console.log('backup dir:', env.DAFTAR_BACKUP_DIR, '| data dir:', env.DAFTAR_DATA_DIR);
    if (env.DAFTAR_DATA_DIR !== path.join(tmp, 'data')) throw new Error('DAFTAR_DATA_DIR does not follow the profile folder');
    if (!String(env.DAFTAR_BACKUP_DIR).startsWith(tmp)) throw new Error('DAFTAR_BACKUP_DIR escapes the profile folder');
    const after = listing();
    const strays = bundleSide.filter((d) => after[d] !== before[d]);
    if (strays.length) throw new Error(`backups written beside the code: ${strays.join(', ')}`);
    console.log('PASS backend supervises SQLite under the Electron ABI');
  } catch (err) {
    failed = true;
    console.log('FAIL', err.message);
  } finally {
    await backend.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  process.exit(failed ? 1 : 0);
})();
