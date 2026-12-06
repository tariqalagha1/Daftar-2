// Packages the shell in this folder (main.cjs + dist/ + icons/) as a Windows program.
// Run through `npm run build:win` in the app folder, which copies the built site
// into dist/ first. This file lives here so the desktop tools resolve from
// desktop/node_modules and the website keeps no desktop dependencies.
import { packager } from '@electron/packager';
import { readFileSync, existsSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const out = path.join(root, 'release');
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));

if (!existsSync(path.join(here, 'dist', 'index.html'))) {
  console.error('desktop/dist/index.html is missing — run `npm run build` in the app folder first.');
  process.exit(1);
}

const paths = await packager({
  dir: here,
  out,
  name: 'Daftar',
  executableName: 'Daftar',
  appVersion: pkg.version,
  buildVersion: pkg.version,
  platform: 'win32',
  arch: 'x64',
  icon: path.join(here, 'icons', 'icon.ico'),
  overwrite: true,
  prune: true,
  asar: true,
  appCopyright: `© ${new Date().getFullYear()} Daftar`,
  win32metadata: {
    CompanyName: 'Daftar',
    FileDescription: 'دفتر | Daftar',
    ProductName: 'Daftar',
    InternalName: 'Daftar',
    OriginalFilename: 'Daftar.exe',
  },
  ignore: [/^\/node_modules($|\/)/, /^\/package-lock\.json$/, /^\/pack\.mjs$/, /^\/README/i],
});

console.log('packaged into:');
for (const p of paths) console.log('  ' + p);

const folder = path.join(out, 'Daftar-win32-x64');
const exe = path.join(folder, 'Daftar.exe');
console.log(existsSync(exe) ? `Daftar.exe: ${exe}` : 'Daftar.exe was NOT produced');

// A short note for whoever unpacks the folder, then one zip to hand over.
if (existsSync(folder)) {
  writeFileSync(
    path.join(folder, 'README.txt'),
    [
      'دفتر | Daftar',
      '',
      'شغّل البرنامج بالنقر المزدوج على Daftar.exe',
      'Double-click Daftar.exe to start the program.',
      '',
      'لا يحتاج تثبيت. احتفظ بالمجلد كاملاً مع الملفات المجاورة له.',
      'No installation is needed. Keep this folder together — the other files',
      'beside Daftar.exe are part of the program.',
      '',
      'البيانات تُحفظ على هذا الجهاز فقط (في مساحة التخزين المحلية للتطبيق).',
      'Records, accounts and the language choice are saved on this PC only.',
      '',
    ].join('\r\n'),
    'utf8'
  );
  const zipPath = path.join(out, `Daftar-${pkg.version}-windows-x64.zip`);
  rmSync(zipPath, { force: true });
  const zip = spawnSync('zip', ['-q', '-r', zipPath, 'Daftar-win32-x64'], { cwd: out });
  console.log(zip.status === 0 ? `zip: ${zipPath}` : 'zip skipped (the `zip` tool is not available here)');
}
