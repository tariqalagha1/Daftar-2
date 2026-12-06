// Opens the program on this computer: `npm run app`.
//
// The same shell that becomes Daftar.exe on Windows runs here too, so the
// program can be looked at while it is being changed. It copies the built site
// into desktop/dist, installs the desktop tools once, then starts the window in
// the background and returns, so the terminal stays free.
import { existsSync, rmSync, cpSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';

const root = process.cwd();
const desktop = path.join(root, 'desktop');

if (!existsSync(path.join(root, 'dist', 'index.html'))) {
  console.error('dist/ is missing — run `npm run build` first.');
  process.exit(1);
}

rmSync(path.join(desktop, 'dist'), { recursive: true, force: true });
cpSync(path.join(root, 'dist'), path.join(desktop, 'dist'), { recursive: true });

if (!existsSync(path.join(desktop, 'node_modules', 'electron', 'package.json'))) {
  console.log('installing the desktop tools (first run only, about 100 MB)…');
  const install = spawnSync('npm', ['install', '--no-audit', '--no-fund'], {
    cwd: desktop,
    stdio: 'inherit',
  });
  if (install.status !== 0) {
    console.error('could not install the desktop tools in desktop/');
    process.exit(1);
  }
}

// Resolve the Electron program the tools installed, then start the shell with it.
const requireFromDesktop = createRequire(path.join(desktop, 'package.json'));
const electronBinary = requireFromDesktop('electron');

const child = spawn(electronBinary, [desktop], { detached: true, stdio: 'ignore' });
child.unref();
console.log(`started the program (pid ${child.pid}); close its window when you are done`);
