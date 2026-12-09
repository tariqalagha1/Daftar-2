# CHECKPOINT — DAFTAR2-M01-01

Updated: 2026-12-09 (verification complete)

## State: M01-01 DONE — all evidence below was read from the real runs

**Defects fixed (working tree)**
1. `app/src/pages/Reports.jsx` — payload-shape crash + stale-response race.
   Every response now passes `normaliseReport(meta.id, raw)` (`asArray`/`asObject`/
   `asBlock`, balance-sheet & income-statement `sec()` coercion, totals defaulted),
   a `reqSeq` counter discards out-of-order responses, and a mismatched
   `res.report` throws `Report payload mismatch: asked for <id>, received <report>`.
2. `app/src/router.jsx` — link interception now only rewrites same-document
   `/…` hrefs; `blob:`/`data:`/`mailto:`/`file:` URLs stay with the browser
   (intercepting the CSV `blob:` URL threw `SecurityError` and tore down the route).

**Reproduction (A/B, pre-fix tree)** — `/tmp/daftar-m01/evidence-prefix-crash.txt`
```
{"fatal":"reports screen never rendered: waitFor timed out: reports screen",
 "errors":[], "where":"{\"href\":\"http://127.0.0.1:49702/reports\",\"path\":\"/reports\", …}"}
```
Sidebar rendered, main pane empty, at `/reports` — the reported defect, reproduced
in the Vite dev runtime (no Electron rebuild needed).

**Frontend regression harness** — `app/scripts/ui-harness.mjs` (CDP, reuses the
dev stack + SQLite DB + cached session + persistent Chrome profile, dynamic port):
`node scripts/ui-harness.mjs --relogin --shot-dir /tmp/daftar-m01/shots`
→ exit 0, `/tmp/daftar-m01/harness-run.log`:
```
sequence ok 3051ms tables=2  rapid   ok 2166ms tables=1  empty  ok 2697ms tables=2
dates    ok 13630ms tables=2 company ok 2360ms tables=1  failed ok 3305ms tables=1
payload  ok 1598ms tables=1  export  ok 1849ms tables=1
{"summary":{"scenarios":8,"passed":8,"failed":[]}}
```
`dates` note: `customer-statement` and `stock-on-hand` have no date filter (skip-tolerant).
Print is verified through the report iframe (`postMessage({__daftarPrint:1})` →
`window.__printHits`), CSV through the real download; screenshots per scenario.

**Backend auth/business suites** — 8 files run individually,
`/tmp/daftar-m01/suites.log`: **305 assertions, all exit=0**
(e2e, functional, inventory 27/27, fields-190, json-money, concurrency,
backup-restore, reports-reconcile 50/50).

**Route reconciliation** — `app/scripts/route-inventory.mjs --json`
(`/tmp/daftar-m01/routes-summary.txt`):
`{"entities":36,"manifestShells":150,"shellsOnDisk":150,"resolvable":150}`.

**Packaged build** — `rsync -a --delete dist/ desktop/dist/` →
`node scripts/package-macos.mjs` → `release/Daftar 2-darwin-x64/Daftar 2.app`
+ `release/Daftar2-1.0.0-macOS-x64.zip` (`unzip -t` clean).
Headless verification of the *shipped* backend (same binary via
`ELECTRON_RUN_AS_NODE`, same `Resources/app-auth` tree and native
`better-sqlite3`, no window opened) — `/tmp/daftar-m01/pkg-verify.log`:
```
PACKAGED HEALTH {"ok":true,…,"engine":"sqlite"}
REGISTER 201 · VERIFY 200 · LOGIN 200
21/21 checks passed against the packaged backend
packaged report verification PASSED
```

**No debug instrumentation in `src/`** — grep for `console.log|debugger|__daftar|__printHits`
returns nothing; all harness hooks live test-side in `scripts/ui-harness.mjs`.

## Reusable artifacts
- `app/scripts/ui-harness.mjs` — 8-scenario frontend regression suite
  (`--only <name>`, `--relogin`, `--shot-dir`, `DAFTAR_DEV_DIR`).
- `app/scripts/route-inventory.mjs` — routes vs prerendered shells (`--json`).
- `/tmp/daftar-m01/pkg-verify.mjs` — original headless packaged-backend probe;
  now **promoted** and reusable: `app-auth/scripts/verify-packaged-build.mjs`
  via `npm run verify:packaged` (exit 0, 21/21 twice). Path overridable with
  `DAFTAR_PKG_APP` / `DAFTAR_PKG_DATA`. Also added `npm run test:suites`
  (the 8 files, 305 assertions).
- Dev state reused throughout: `/tmp/daftar-m01/dev/{run.json,daftar2.sqlite,session.json,chrome-profile}`.

## Next action
M01-02. Before shipping: set production email credentials and re-run
`npm run test:suites && npm run verify:packaged` against a fresh package.

## Blockers
- Production email credentials — external, out of scope.
- Windows x64 runtime — no host, out of scope.
