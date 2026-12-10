// Daftar 2 — build the Windows installer (Workstream J).
//
// Wraps the portable folder already produced by package-win.mjs into
// release/Daftar2-Setup-x64.exe with NSIS. Nothing is rebuilt: this script only
// checks that the folder is there, then runs makensis.
//
// makensis lookup order:
//   1. $NSIS_MAKENSIS (absolute path)
//   2. `makensis` on PATH
//   3. ~/.local/nsis/mac/makensis (the macOS build shipped inside the
//      electron-builder nsis bundle; requires NSISDIR to be set by this script)
//
// Usage: node scripts/package-installer.mjs

import { existsSync, readFileSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '..');
const pkg = JSON.parse(readFileSync(path.join(appDir, 'package.json'), 'utf8'));

const version = pkg.version || '1.0.0';
const srcDir = path.join(appDir, 'release', 'Daftar 2-win32-x64');
const outFile = path.join(appDir, 'release', 'Daftar2-Setup-x64.exe');
const script = path.join(here, 'installer-win.nsi');

if (!existsSync(path.join(srcDir, 'Daftar 2.exe'))) {
  console.error(`missing portable build: ${path.join(srcDir, 'Daftar 2.exe')}`);
  console.error('run `node scripts/package-win.mjs` first');
  process.exit(1);
}

function findMakensis() {
  if (process.env.NSIS_MAKENSIS) return { bin: process.env.NSIS_MAKENSIS, nsisDir: process.env.NSISDIR };
  const which = spawnSync('which', ['makensis'], { encoding: 'utf8' });
  if (which.status === 0 && which.stdout.trim()) {
    return { bin: which.stdout.trim(), nsisDir: process.env.NSISDIR };
  }
  const local = path.join(os.homedir(), '.local', 'nsis', 'mac', 'makensis');
  if (existsSync(local)) {
    return { bin: local, nsisDir: path.join(os.homedir(), '.local', 'nsis') };
  }
  return null;
}

const m = findMakensis();
if (!m) {
  console.error('makensis not found. Set NSIS_MAKENSIS=/abs/path/to/makensis (and NSISDIR).');
  process.exit(1);
}

console.log(`source folder : ${srcDir}`);
console.log(`output        : ${outFile}`);
console.log(`makensis      : ${m.bin}`);
console.log(`version       : ${version}`);

const args = [
  '-V2',
  `-DAPPVER=${version}`,
  `-DSRCDIR=${srcDir}`,
  `-DOUTFILE=${outFile}`,
  script,
];
const env = { ...process.env };
if (m.nsisDir) env.NSISDIR = m.nsisDir;

const run = spawnSync(m.bin, args, { stdio: 'inherit', env, cwd: appDir });
if (run.status !== 0) {
  console.error(`makensis failed with status ${run.status}`);
  process.exit(run.status || 1);
}

if (!existsSync(outFile)) {
  console.error('makensis reported success but no installer was written');
  process.exit(1);
}
const mb = (statSync(outFile).size / 1048576).toFixed(1);
console.log(`setup: ${outFile} (${mb} MB)`);
