// Packages the shell in this folder as a self-contained macOS application.
//
// Unlike pack.mjs (Windows), this build also carries the API: the whole app-auth
// tree — source, schema, production node_modules — is staged into
// Resources/app-auth, and its native SQLite driver is replaced by the copy that
// was rebuilt for this Electron ABI. Electron then starts that server as a child
// process, so the packaged program opens with no PostgreSQL and no extra step.
//
// Run: node scripts/package-macos.mjs   (from the app folder)

import { packager } from '../desktop/node_modules/@electron/packager/dist/index.js';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.join(here, '..');
const desktop = path.join(appDir, 'desktop');
const repo = path.join(appDir, '..');
const authSrc = path.join(repo, 'app-auth');

const stage = path.join(appDir, 'build', 'stage');
const stagedAuth = path.join(stage, 'app-auth');
const out = path.join(appDir, 'release');
const pkg = JSON.parse(readFileSync(path.join(appDir, 'package.json'), 'utf8'));

const freshDist = path.join(appDir, 'dist');
if (!existsSync(path.join(freshDist, 'index.html'))) {
  console.error('dist/index.html is missing — run `npm run build` in the app folder first.');
  process.exit(1);
}

// The packager ships `desktop/` wholesale, so the renderer must be copied into
// desktop/dist for every package run. Skipping this shipped a stale renderer
// (new routes were built into dist/ but never reached the .app).
const shippedDist = path.join(desktop, 'dist');
console.log('syncing renderer -> desktop/dist …');
rmSync(shippedDist, { recursive: true, force: true });
cpSync(freshDist, shippedDist, { recursive: true });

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
// Production dependencies only; .env, tests, scripts and data never ship.
const rsync = spawnSync('rsync', [
  '-a',
  '--exclude', '.cache',
  '--exclude', '*.md',
  '--exclude', 'better-sqlite3',
  path.join(authSrc, 'node_modules') + '/',
  path.join(stagedAuth, 'node_modules') + '/',
], { stdio: 'inherit' });
if (rsync.status !== 0) { console.error('staging node_modules failed'); process.exit(1); }

// The native driver must match Electron's ABI, not the host Node's.
const electronCopy = path.join(desktop, 'node_modules', 'better-sqlite3');
if (!existsSync(path.join(electronCopy, 'build', 'Release', 'better_sqlite3.node'))) {
  console.error('no Electron-rebuilt better-sqlite3 — run `npx electron-rebuild -f -w better-sqlite3` in desktop/ first.');
  process.exit(1);
}
cpSync(electronCopy, path.join(stagedAuth, 'node_modules', 'better-sqlite3'), { recursive: true });

// Prove the staged driver loads on the runtime it will ship with, before packing.
const electronBin = path.join(desktop, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron');
const probe = spawnSync(electronBin, [
  '-e',
  `const D=require(${JSON.stringify(path.join(stagedAuth, 'node_modules', 'better-sqlite3'))});` +
  `const db=new D(':memory:');console.log('staged-driver-ok',db.prepare('select sqlite_version() v').get().v);`,
], { cwd: desktop, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8' });
console.log((probe.stdout || '').trim() || (probe.stderr || '').trim());
if (probe.status !== 0) { console.error('staged native driver failed to load'); process.exit(1); }

console.log('packaging …');
const paths = await packager({
  dir: desktop,
  out,
  name: 'Daftar 2',
  executableName: 'Daftar 2',
  appBundleId: 'sa.daftar2.app',
  appCategoryType: 'public.app-category.business',
  appVersion: pkg.version,
  buildVersion: pkg.version,
  platform: 'darwin',
  arch: 'x64',
  icon: path.join(desktop, 'icons', 'icon.icns'),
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

const bundle = path.join(out, 'Daftar 2-darwin-x64', 'Daftar 2.app');
const exe = path.join(bundle, 'Contents', 'MacOS', 'Daftar 2');
if (!existsSync(exe)) { console.error('Daftar 2.app was NOT produced'); process.exit(1); }

// packager 18 ignores the custom .icns for darwin; drop ours in so the Dock and
// Finder show the Daftar mark rather than the stock Electron icon.
const resDir = path.join(bundle, 'Contents', 'Resources');
const icnsSrc = path.join(desktop, 'icons', 'icon.icns');
if (existsSync(icnsSrc)) {
  for (const name of ['electron.icns', 'icon.icns']) {
    const target = path.join(resDir, name);
    if (existsSync(target)) cpSync(icnsSrc, target);
  }
  const plist = path.join(bundle, 'Contents', 'Info.plist');
  const xml = readFileSync(plist, 'utf8');
  const fixed = xml.includes('<key>CFBundleIconFile</key>')
    ? xml.replace(/(<key>CFBundleIconFile<\/key>\s*<string>)[^<]*(<\/string>)/, '$1electron.icns$2')
    : xml.replace('</dict>\n</plist>', '<key>CFBundleIconFile</key><string>electron.icns</string></dict>\n</plist>');
  writeFileSync(plist, fixed);
  console.log('icon: custom .icns installed');
}
console.log(`app: ${bundle}`);

writeFileSync(
  path.join(out, 'INSTALL-macOS.txt'),
  [
    'دفتر ٢ | Daftar 2',
    '',
    '1. اسحب "Daftar 2.app" إلى مجلد التطبيقات (Applications).',
    '2. افتح البرنامج بالنقر المزدوج على أيقونته.',
    '3. لا يحتاج PostgreSQL ولا أي خطوة أخرى: قاعدة البيانات تُنشأ تلقائياً داخل مجلد التطبيق.',
    '',
    '1. Drag "Daftar 2.app" into Applications.',
    '2. Double-click the icon to open the program.',
    '3. No PostgreSQL and no other step: the database is created automatically inside',
    '   ~/Library/Application Support/Daftar 2/data/daftar2.sqlite',
    '',
    'ملاحظة: التطبيق غير موقّع بشهادة Apple Developer، لذا في أول تشغيل:',
    'انقر بزر الفأرة الأيمن على الأيقونة ← Open ← Open.',
    'Note: this build is not signed with an Apple Developer certificate, so on first launch',
    'right-click the icon → Open → Open.',
    '',
  ].join('\n'),
  'utf8'
);

const zipPath = path.join(out, `Daftar2-${pkg.version}-macOS-x64.zip`);
rmSync(zipPath, { force: true });
const zip = spawnSync('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', bundle, zipPath], { cwd: out });
console.log(zip.status === 0 ? `zip: ${zipPath}` : 'zip failed');
