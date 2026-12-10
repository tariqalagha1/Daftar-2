// Route inventory: reconciles the shells the build writes with the screens the
// router can actually answer. Run after `npm run build`:
//   node scripts/route-inventory.mjs [--json]
// Prints the count of prerendered shells, the count that resolve to a real
// component, and every shell the router would answer with NotFound. This is the
// evidence behind the "150 vs 51" note in the mission file.

import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { allRoutes, entities } from '../src/schema.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, '..', 'dist');

// Exactly the branch order used by App.jsx, so the report cannot drift from the
// app: /Dashboard, /settings, /reports are literal, everything else is an
// entity path plus one of '', /new, /edit, /view.
function screenFor(p) {
  if (p === '/Dashboard') return 'Dashboard';
  if (p === '/settings') return 'Settings';
  if (p === '/reports') return 'Reports';
  if (p === '/Admin') return 'Admin';
  if (p === '/' || p === '/login' || p === '/Signup') return 'Auth';
  const match = entities
    .map((e) => ({ e, rest: p.startsWith(e.path) ? p.slice(e.path.length) : null }))
    .filter((m) => m.rest !== null)
    .sort((a, b) => b.e.path.length - a.e.path.length)[0];
  if (!match) return null;
  const { rest } = match;
  if (rest === '' || rest === '/') return 'ListPage';
  if (rest === '/new') return 'FormPage:new';
  if (rest === '/edit') return 'FormPage:edit';
  if (rest === '/view') return 'ViewPage';
  return null;
}

// Shells are counted from disk when dist/ exists, otherwise from the manifest
// the prerenderer follows; both are reported so a stale build is visible.
async function shellsOnDisk() {
  try {
    await stat(dist);
  } catch {
    return null;
  }
  const out = [];
  const walk = async (dir, prefix) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) await walk(path.join(dir, entry.name), `${prefix}/${entry.name}`);
      else if (entry.name === 'index.html') out.push(prefix || '/');
    }
  };
  await walk(dist, '');
  return out.sort();
}

const routes = allRoutes();
const resolved = routes.map((r) => ({ route: r, screen: screenFor(r) }));
const unresolved = resolved.filter((r) => !r.screen).map((r) => r.route);

const byComponent = {};
for (const { screen } of resolved) {
  if (!screen) continue;
  byComponent[screen] = (byComponent[screen] || 0) + 1;
}

const onDisk = await shellsOnDisk();
const diskSet = new Set((onDisk || []).map((p) => p.replace(/\/+$/, '') || '/'));
const missingOnDisk = onDisk ? routes.filter((r) => !diskSet.has(r.replace(/\/+$/, '') || '/')) : [];

const report = {
  entities: entities.length,
  manifestShells: routes.length,
  shellsOnDisk: onDisk ? onDisk.length : null,
  resolvable: resolved.filter((r) => r.screen).length,
  unresolved,
  byComponent,
  missingOnDisk,
};

if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2));
else {
  console.log(`entities            ${report.entities}`);
  console.log(`manifest shells     ${report.manifestShells}`);
  console.log(`shells on disk      ${report.shellsOnDisk === null ? 'dist/ not built' : report.shellsOnDisk}`);
  console.log(`resolve to a screen ${report.resolvable}`);
  console.log(`would 404           ${unresolved.length}${unresolved.length ? ' -> ' + unresolved.join(', ') : ''}`);
  console.log(`missing from dist   ${onDisk ? missingOnDisk.length : 'n/a'}`);
  console.log('screens:');
  for (const [k, v] of Object.entries(byComponent).sort()) console.log(`  ${String(v).padStart(3)}  ${k}`);
}

process.exit(unresolved.length || missingOnDisk.length ? 1 : 0);
