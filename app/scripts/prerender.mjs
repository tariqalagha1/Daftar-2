// Writes one index.html per screen so the build also works as plain static files.
// The app itself is a single page; each path gets its own copy of the shell and
// the router reads location.pathname.
import { mkdir, copyFile, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { allRoutes } from '../src/schema.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, '..', 'dist');
const shell = path.join(dist, 'index.html');

if (!existsSync(shell)) {
  console.error('dist/index.html is missing; run vite build first');
  process.exit(1);
}

const base = await readFile(shell, 'utf8');
let written = 0;

for (const route of allRoutes()) {
  const clean = route.replace(/^\/+|\/+$/g, '');
  if (!clean) continue;
  const dir = path.join(dist, clean);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'index.html'), base, 'utf8');
  written += 1;
}

await copyFile(shell, path.join(dist, '404.html'));
console.log(`prerender: wrote ${written} route shells + 404.html`);
