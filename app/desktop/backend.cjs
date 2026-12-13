// Supervisor for the local authentication/state API.
//
// Daftar 2 must open with no PostgreSQL server, no terminal and no separate
// "start the backend" step, so the shell starts the API itself as a child
// process of the same Electron binary (ELECTRON_RUN_AS_NODE=1). The child is a
// plain Node process, which is why the native SQLite driver has to be the
// Electron-rebuilt copy: it is the only ABI that binary can load.
//
// Responsibilities kept deliberately small: choose a free loopback port, start
// the child with a database inside the app's own userData folder, wait until it
// answers /api/health, and shut it down when the app quits. Anything the child
// prints goes to userData/logs/backend.log so a failure is diagnosable instead
// of invisible.

const { spawn } = require('node:child_process');
const net = require('node:net');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function ping(port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/health', timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => {
        try { resolve(res.statusCode === 200 ? JSON.parse(body) : null); } catch { resolve(null); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Backend {
  constructor({ serverDir, sqliteModule, dataDir, logDir }) {
    this.serverDir = serverDir;
    this.sqliteModule = sqliteModule;
    this.dataDir = dataDir;
    this.logDir = logDir;
    this.port = null;
    this.child = null;
    this.stopping = false;
    this.restarts = 0;
    this.logStream = null;
  }

  get baseUrl() {
    return `http://127.0.0.1:${this.port}`;
  }

  log(line) {
    try {
      if (!this.logStream) {
        fs.mkdirSync(this.logDir, { recursive: true });
        this.logStream = fs.createWriteStream(path.join(this.logDir, 'backend.log'), { flags: 'a' });
      }
      this.logStream.write(`[${new Date().toISOString()}] ${line}\n`);
    } catch { /* logging must never take the app down */ }
  }

  env() {
    return {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      PORT: String(this.port),
      APP_URL: this.baseUrl,
      API_URL: this.baseUrl,
      DAFTAR_DB: 'sqlite',
      // Tells the API it runs inside the desktop shell, so credentials go to the
      // macOS Keychain instead of a key file next to the database.
      DAFTAR_DESKTOP: '1',
      DAFTAR_SQLITE_PATH: path.join(this.dataDir, 'daftar2.sqlite'),
      DAFTAR_SQLITE_MODULE: this.sqliteModule,
      // Both backup writers default to folders beside the code, which inside a
      // packaged app is the read-only Contents/Resources tree. Point them at the
      // person's own data folder so backups survive upgrades and are findable.
      DAFTAR_DATA_DIR: this.dataDir,
      DAFTAR_BACKUP_DIR: path.join(this.dataDir, 'backups'),
      OUTBOX_DIR: path.join(this.dataDir, 'mail'),
      NODE_ENV: 'production',
    };
  }

  async start(deadlineMs = 45000) {
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.port = await freePort();
    this.spawnChild();
    const started = Date.now();
    while (Date.now() - started < deadlineMs) {
      if (this.child && this.child.exitCode !== null) break;
      const health = await ping(this.port);
      if (health && health.ok) {
        this.log(`ready on ${this.port} (${health.db})`);
        return health;
      }
      await sleep(300);
    }
    const tail = this.readTail();
    throw new Error(`The local database service did not start.\n\n${tail}`);
  }

  spawnChild() {
    const entry = path.join(this.serverDir, 'src', 'server.js');
    if (!fs.existsSync(entry)) throw new Error(`Server entry not found: ${entry}`);
    this.log(`spawn ${entry} on port ${this.port}`);
    this.child = spawn(process.execPath, [entry], {
      cwd: this.serverDir,
      env: this.env(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child.stdout.on('data', (d) => this.log(String(d).trimEnd()));
    this.child.stderr.on('data', (d) => this.log(String(d).trimEnd()));
    this.child.on('exit', (code, signal) => {
      this.log(`child exited code=${code} signal=${signal}`);
      if (this.stopping) return;
      // A crash mid-session is restarted a few times so a transient failure does
      // not take the window down; repeated failure is surfaced, not hidden.
      if (this.restarts >= 3) return;
      this.restarts += 1;
      setTimeout(async () => {
        if (this.stopping || !this.port) return;
        this.spawnChild();
        const health = await ping(this.port, 2000);
        if (health && health.ok) this.log('restarted');
      }, 500 * this.restarts);
    });
  }

  readTail(lines = 20) {
    try {
      const file = path.join(this.logDir, 'backend.log');
      if (!fs.existsSync(file)) return '';
      return fs.readFileSync(file, 'utf8').split('\n').slice(-lines).join('\n');
    } catch { return ''; }
  }

  async stop() {
    this.stopping = true;
    const child = this.child;
    if (!child || child.exitCode !== null) return;
    await new Promise((resolve) => {
      const done = () => resolve();
      child.once('exit', done);
      child.kill('SIGTERM');
      setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } done(); }, 4000);
    });
  }
}

module.exports = { Backend, freePort, ping };
