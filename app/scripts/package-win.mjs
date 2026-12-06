// Prepares and builds the Windows program: `npm run build:win`.
//
// 1. checks the website is built (dist/index.html)
// 2. copies dist/ into desktop/dist, where the desktop shell looks for it
// 3. installs the desktop tools in desktop/ (first run only)
// 4. hands over to desktop/pack.mjs, which packages release/Daftar-win32-x64
//
// None of this touches the website build itself, so `npm run build` stays a
// plain React + Vite build with no desktop dependencies.
import { existsSync, rmSync, cpSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const root = process.cwd();
const desktop = path.join(root, 'desktop');

if (!existsSync(path.join(root, 'dist', 'index.html'))) {
  console.error('dist/ is missing — run `npm run build` first.');
  process.exit(1);
}
if (!existsSync(path.join(desktop, 'package.json'))) {
  console.error('desktop/ is missing — the desktop shell should be there.');
  process.exit(1);
}

rmSync(path.join(desktop, 'dist'), { recursive: true, force: true });
cpSync(path.join(root, 'dist'), path.join(desktop, 'dist'), { recursive: true });
console.log('copied dist/ into desktop/dist');

if (!existsSync(path.join(desktop, 'node_modules', 'electron', 'package.json'))) {
  console.log('installing the desktop tools (first run only)…');
  const install = spawnSync('npm', ['install', '--no-audit', '--no-fund'], {
    cwd: desktop,
    stdio: 'inherit',
  });
  if (install.status !== 0) {
    console.error('could not install the desktop tools in desktop/');
    process.exit(1);
  }
}

const build = spawnSync('node', [path.join(desktop, 'pack.mjs')], { stdio: 'inherit' });
process.exit(build.status ?? 1);
