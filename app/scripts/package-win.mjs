// Prepares and builds the Windows program: `npm run build:win`.
//
// Like the macOS build, this one carries the API: the whole app-auth tree —
// source, schema, production node_modules — is staged into Resources/app-auth,
// and its native SQLite driver is replaced by the prebuilt Windows x64 binary
// for this Electron ABI. Electron then starts that server as a child process,
// so the packaged program opens with no PostgreSQL and no extra step.
//
// 1. checks the website is built (dist/index.html)
// 2. copies dist/ into desktop/dist, where the desktop shell looks for it
// 3. installs the desktop tools in desktop/ (first run only)
// 4. stages app-auth + the Windows better-sqlite3 binary, then packages
//    release/Daftar 2-win32-x64 with @electron/packager
//
// None of this touches the website build itself, so `npm run build` stays a
// plain React + Vite build with no desktop dependencies.
import { packager } from '../desktop/node_modules/@electron/packager/dist/index.js';
import { existsSync, rmSync, mkdirSync, cpSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.join(here, '..');
const desktop = path.join(appDir, 'desktop');
const repo = path.join(appDir, '..');
const authSrc = path.join(repo, 'app-auth');
const out = path.join(appDir, 'release');
const pkg = JSON.parse(readFileSync(path.join(appDir, 'package.json'), 'utf8'));

if (!existsSync(path.join(appDir, 'dist', 'index.html'))) {
  console.error('dist/ is missing — run `npm run build` first.');
  process.exit(1);
}
if (!existsSync(path.join(desktop, 'package.json'))) {
  console.error('desktop/ is missing — the desktop shell should be there.');
  process.exit(1);
}

rmSync(path.join(desktop, 'dist'), { recursive: true, force: true });
cpSync(path.join(appDir, 'dist'), path.join(desktop, 'dist'), { recursive: true });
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

// ---- stage app-auth -------------------------------------------------------
const stage = path.join(appDir, 'build', 'stage-win');
const stagedAuth = path.join(stage, 'app-auth');
console.log('staging app-auth …');
rmSync(stage, { recursive: true, force: true });
mkdirSync(stagedAuth, { recursive: true });
for (const part of ['src', 'db', 'package.json']) {
  cpSync(path.join(authSrc, part), path.join(stagedAuth, part), { recursive: true });
}
// record-validation.js imports '../../app/src/schema.js' — the entity catalogue
// lives in the renderer package, so that one file has to travel with the API.
const stagedSchema = path.join(stage, 'app', 'src');
mkdirSync(stagedSchema, { recursive: true });
cpSync(path.join(appDir, 'src', 'schema.js'), path.join(stagedSchema, 'schema.js'));

const rsync = spawnSync('rsync', [
  '-a',
  '--exclude', '.cache',
  '--exclude', '*.md',
  '--exclude', 'better-sqlite3',
  path.join(authSrc, 'node_modules') + '/',
  path.join(stagedAuth, 'node_modules') + '/',
], { stdio: 'inherit' });
if (rsync.status !== 0) { console.error('staging node_modules failed'); process.exit(1); }

// ---- native driver: prebuilt Windows x64 binary for this Electron ABI ------
const electronVersion = JSON.parse(
  readFileSync(path.join(desktop, 'node_modules', 'electron', 'package.json'), 'utf8')
).version;
const bs3Version = JSON.parse(
  readFileSync(path.join(authSrc, 'node_modules', 'better-sqlite3', 'package.json'), 'utf8')
).version;
// Electron/Node ABI (module version) per Electron release.
const ELECTRON_ABI = { '32.3.3': 130, '33.0.0': 132, '33.2.0': 132, '34.0.0': 134 };
const electronAbi = ELECTRON_ABI[electronVersion];
if (!electronAbi) {
  console.error(
    `unknown Electron ABI for ${electronVersion} — add it to ELECTRON_ABI in scripts/package-win.mjs`
  );
  process.exit(1);
}

const url = `https://github.com/WiseLibs/better-sqlite3/releases/download/v${bs3Version}/` +
  `better-sqlite3-v${bs3Version}-electron-v${electronAbi}-win32-x64.tar.gz`;
const tgz = path.join(stage, 'better-sqlite3-win32-x64.tar.gz');
console.log('downloading the Windows driver …', url);
const dl = spawnSync('curl', ['-sL', '--max-time', '180', '-o', tgz, url], { stdio: 'inherit' });
if (dl.status !== 0 || !existsSync(tgz) || readFileSync(tgz).length < 10000) {
  console.error('could not download the Windows driver');
  process.exit(1);
}

const modDir = path.join(stagedAuth, 'node_modules', 'better-sqlite3');
cpSync(path.join(authSrc, 'node_modules', 'better-sqlite3'), modDir, {
  recursive: true,
  filter: (src) => path.basename(src) !== 'build',
});
rmSync(path.join(modDir, 'build'), { recursive: true, force: true });
const untar = spawnSync('tar', ['-xzf', tgz, '-C', modDir], { stdio: 'inherit' });
if (untar.status !== 0) { console.error('could not unpack the Windows driver'); process.exit(1); }

const nodeFile = path.join(modDir, 'build', 'Release', 'better_sqlite3.node');
const magic = existsSync(nodeFile) ? readFileSync(nodeFile).subarray(0, 2).toString('latin1') : '';
if (magic !== 'MZ') {
  console.error(`staged driver is not a Windows binary (magic ${JSON.stringify(magic)}) — ${nodeFile}`);
  process.exit(1);
}
console.log(
  `staged Windows driver: better-sqlite3 ${bs3Version} electron-v${electronAbi} win32-x64`
);

// ---- package --------------------------------------------------------------
const paths = await packager({
  dir: desktop,
  out,
  name: 'Daftar 2',
  executableName: 'Daftar 2',
  appVersion: pkg.version,
  buildVersion: pkg.version,
  platform: 'win32',
  arch: 'x64',
  icon: path.join(desktop, 'icons', 'icon.ico'),
  overwrite: true,
  prune: false,
  asar: true,
  appCopyright: `© ${new Date().getFullYear()} Daftar`,
  extraResource: [stagedAuth, path.join(stage, 'app')],
  ignore: [
    /^\/node_modules($|\/)/,
    /^\/pack\.mjs$/,
    /^\/icons\/icon\.iconset($|\/)/,
    /^\/build($|\/)/,
    /^\/README/i,
  ],
});

console.log('packaged into:');
for (const p of paths) console.log('  ' + p);

const folder = path.join(out, 'Daftar 2-win32-x64');
const exe = path.join(folder, 'Daftar 2.exe');
console.log(existsSync(exe) ? `Daftar 2.exe: ${exe}` : 'Daftar 2.exe was NOT produced');

// A short note for whoever unpacks the folder, then one zip to hand over.
if (existsSync(folder)) {
  writeFileSync(
    path.join(folder, 'README.txt'),
    [
      'دفتر 2 | Daftar 2',
      '',
      'شغّل البرنامج بالنقر المزدوج على Daftar 2.exe',
      'Double-click Daftar 2.exe to start the program.',
      '',
      'لا يحتاج تثبيت ولا PostgreSQL. احتفظ بالمجلد كاملاً.',
      'No installation and no PostgreSQL needed. Keep this folder together.',
      '',
      'البيانات تُحفظ على هذا الجهاز فقط (في مساحة التخزين المحلية للتطبيق).',
      'Records stay on this PC only (in the app’s local storage area).',
      '',
    ].join('\r\n'),
    'utf8'
  );
  const zipPath = path.join(out, `Daftar2-${pkg.version}-windows-x64.zip`);
  rmSync(zipPath, { force: true });
  const zip = spawnSync('zip', ['-q', '-r', '-y', zipPath, 'Daftar 2-win32-x64'], { cwd: out, stdio: 'inherit' });
  console.log(zip.status === 0 ? `zip: ${zipPath}` : 'zip skipped (the `zip` tool is not available here)');
}
