# DAFTAR2-PRESSURE-002 — checkpoint (2026-12-15)

## Root cause (Phase A) — established by direct instrumentation
SQLite 3.49.2 (better-sqlite3), WAL mode. `PRAGMA journal_mode=WAL`.

1. Two OS processes open the same database file: the API server (`src/server.js`)
   and `pressure-test/fixture.mjs` (runs right after server boot, imports
   `app-auth/src/db.js`, writes users/sessions directly, then `await pool.end()`
   and exits).
2. When the fixture process closes its last connection, SQLite checkpoints and
   **deletes `app.sqlite-wal` and `app.sqlite-shm`** even though the server
   process still has the database open. Observed live (probe12):
   - after server start: `-wal` inode 23705565, 646,872 bytes, held by server fd
   - after fixture exit: path `-wal` ABSENT; main db grew 397,312 -> 499,712
     (checkpoint of fixture frames); server fd still points at inode 23705565.
3. From then on every server commit is appended to the **unlinked** WAL inode.
   The server's own pooled connections see their writes (its own reconcile
   endpoint reports them), so HTTP 200 is returned with `saved:1, posted:1`.
   An independent connection to the file (new `sqlite3`/better-sqlite3 handle)
   sees none of the rows; a `SIGKILL` of the server frees the unlinked inode and
   the acknowledged rows are gone for good from the database file.
4. `PRAGMA wal_checkpoint(TRUNCATE)` (used at boot in `db-sqlite.js:308` and in
   `migrate.js:50` before the pre-migration copy) also deletes the `-wal` file
   in this build — same class of hazard whenever another process holds the db.
5. No harness masking: the same loss was reproduced with the app module alone
   (two node processes, `import db.js` + `close()`, no HTTP, no fixture).

## Evidence before the fix
- POST `/api/state/records` invoices probe-inv-1 -> 200
  `{"ok":true,"entity":"invoices","saved":1,"posting":{"posted":1,"entries":["INV-PROBE-1"]}}`
- independent read-only connection right after the 200: `probe-inv-1` absent
  from `c_invoice`; `-wal` absent from the path
- after SIGKILL + restart: `GET /api/state` has probe-inv-1 = false; RO read = 0
- control (probe11, server only, no second process): row durable, RO saw it,
  survived SIGKILL + restart -> the loss needs the second process's close.

## Fix (Phase B) — app-auth only, source of the accepted release backed up first
Backup: `backups/pressure-002-20261215-131524/accepted-release-source-before.tar.gz`
(sha256 46b6a6a4…fae4d9, 3,916 files hash-verified; release zips hashed too).

1. `app-auth/src/db-sqlite.js` `configureConnection`: `synchronous = FULL`
   (was NORMAL) — COMMIT is fsynced before it returns.
2. `app-auth/src/db-sqlite.js` `withTransaction`: after `COMMIT` and before
   returning to the caller (before HTTP 200), `wal_checkpoint(PASSIVE)` copies
   every committed frame it can into the main database file without waiting for
   locks. First implemented as `FULL`; an instrumented busy reader showed FULL
   stalled the HTTP response for 16,755 ms (busy_timeout) — PASSIVE answers in
   14 ms with the reader still open and the commit durable in the fsynced WAL
   (`pressure-test/busy-checkpoint-test.mjs`).
3. `app-auth/src/db-sqlite.js` `migrate()` and `app-auth/src/migrate.js`
   `backup()`: `wal_checkpoint(TRUNCATE)` -> `wal_checkpoint(FULL)` (never
   delete the `-wal` under another live process).

## Evidence after the fix (probe13, same fixture poison)
- after fixture exit: path `-wal` still ABSENT (SQLite still deletes on the
  fixture's close — not ours to change)
- POST probe-inv-1 -> 200; independent RO: has=1, c_invoice=3, c_journal_entry=7
- SIGKILL + restart: state has id = true; RO has row = 1

## Regression (all after the fix)
e2e 49/49, functional 35/35, inventory 27/27, fields-190 58/58, json-money 29/29,
concurrency 29/29, backup-restore 28/28, reports-reconcile 50/50, auth002 29/29,
m01_02 76/76, m01_03 66/66, migrate-auth002 23/23.
migration-from-pre 14/17 — 3 stale expectations (tests want level 3, app now
migrates to 4); identical 3 failures on unmodified code (git stash check).

## Phase A closure — why SQLite deletes a live WAL, and single-writer ownership

Mechanism (verified against SQLite `src/wal.c` and by OS lock probe
`~/.hermes/cache/scratch/lockprobe.py`): `sqlite3WalClose()` checkpoints with
TRUNCATE and unlinks `-wal` when it can take an **exclusive file lock** on the
database. Idle connections hold no file lock, so a closing process cannot tell
"no other connection" from "other connections are idle". Measured on this Mac:
- plain better-sqlite3 holder with a live/reading handle: shared lock held ->
  secondary close blocked from EXCLUSIVE -> WAL survives (the "successful
  control" is an artefact of its open read transaction; it is not a property
  the app can rely on).
- app-module holder (pool connections all idle after commit): EX lock free ->
  secondary close unlinks WAL. Same for appauth2 clone with migrations
  disabled. Not a pragma (bisected: journal_mode, busy_timeout, foreign_keys,
  synchronous, temp_store, mmap_size, cache_size) and not the DDL — it is
  SQLite's own last-writer deletion behaviour.

Structural fix — **single-writer ownership** in `db-sqlite.js`:
- `acquireOwnership()` in `openConnection()`: creates `<db>.owner` with
  `O_EXCL` recording `{pid, startedAt, script}`; any second process opening the
  same database gets `Error code=DB_OWNERSHIP` naming the owner pid and is
  refused before it can close a handle and delete the WAL. A lock whose pid is
  dead is taken over (verified after SIGKILL: takeover ok). `releaseOwnership()`
  runs on `pool.end()` and process exit; `pool.reset()` keeps ownership.
- Evidence: with P1 server module owning, a second app-module process is
  refused and `-wal` survives; a second raw better-sqlite3 process written by
  the app path is refused; stale-lock takeover after SIGKILL scores 1; all 13
  app-auth suites green after adapting m01_03 (scheduler now runs with the
  owning server stopped, then restarts it — same maintenance contract as the
  desktop build).
- Consequence for tooling: any migration/backup/restore runs inside the
  owning server or with the server stopped; scripts cannot open the live file.
- Harness adapted to the ownership model, not the defect masked: `fixture.mjs`
  is now two-phase (`FIXTURE_PHASE=seed` owns DB before server boot; `=api`
  uses HTTP only — memberships via `POST /api/companies/:id/members`).
  `run.mjs` setup runs seed -> startServer -> api. Read-only integrity probes
  stay raw better-sqlite3 `{readonly:true}` (readonly close never checkpoints
  or deletes the WAL).
- Limitation to record in final report: a foreign program that ignores the
  `.owner` contract (e.g. someone running the `sqlite3` CLI on the live file)
  is not blocked at the OS level; the server-side ownership guard covers every
  supported Daftar process. Recommended operational rule documented.

## Busy-checkpoint durability (instrumented, 2026-12-15)
`pressure-test/busy-checkpoint-test.mjs`: reader holds `BEGIN; SELECT` on a
readonly handle while the API commits an invoice through withTransaction.
- with post-COMMIT `wal_checkpoint(FULL)`: ack 200 but 16,755 ms latency
  (busy_timeout wait) — fixed.
- with `wal_checkpoint(PASSIVE)`: ack 200 in 14 ms; SIGKILL + restart:
  `busy-1` present in c_invoice (2 rows), 2 journal entries, integrity_check
  ok, foreign_key_check 0 violations. Durability rests on synchronous=FULL +
  intact WAL, not on the checkpoint completing.

## Regression after ownership + PASSIVE (2026-12-15)
e2e 49/49, functional 35/35, inventory 27/27, fields-190 58/58, json-money 29/29,
concurrency 29/29, backup-restore 28/28, reports-reconcile PASSED, auth002 29/29,
m01_02 76/76, m01_03 66/66, migrate-auth002 23/23.
migration-from-pre 14/17 — 3 stale expectations (tests want level 3, app now
migrates to 4); identical 3 failures on unmodified code (git stash check).
Harness baseline scenario re-run on the two-phase fixture: completed, 985
requests, trial balance balanced all tenants, ledger balanced, 314/314 docs
posted, 314 entries.

## Next: Phase C certification matrix, then Phase D harness reruns

## Phase C closure — 2026-12-15 (65/65 checks passing)

`pressure-test/phase-c-certify.mjs` (rewritten, 500 lines) runs green with **65 passed / 0 failed** on isolated DB `pressure-test/db/cert-2026-12-15T12-07-34-830Z/app.sqlite` → `results/phase-c-2026-12-15T12-07-34-830Z.json`.

Defect found and repaired (arch-c.js `saveInvoice`): a payload carrying line detail under the legacy `items` key (the shape used by the app's own functional test, the fixture and the load generator) was answered HTTP 200 as a header-only invoice with **every line silently dropped**. Repair: with no `lines` and a non-empty `items`, the API now refuses with 422 `lines_required` naming the supported field; header-only invoices without line payloads, and all valid `lines` payloads, are unchanged. Functional test, fixture, run.mjs payloads updated to the stored `lines` contract (totals unchanged at 1,150 / 115).

Ownership defect found by the concurrent-startup test and repaired (`db-sqlite.js acquireOwnership`): the old `open('wx')` + write left a window where a second starter read an empty owner file, treated it as stale, unlinked the winner's lock and ran migrations (duplicate-column crash; its closing connection then unlinked the live `-wal`). New lock creation is atomic: pid JSON written to a private temp file, then `link(2)`-ed into `<db>.owner` (EEXIST = someone else won). Unreadable owner content is retried briefly then refused as `DB_OWNERSHIP` (never unlinked as stale). Stale takeover re-checks the owner is still the same dead pid before unlinking. `releaseOwnership` is pid+identity guarded so another process cannot remove a live owner's file.

Phase C evidence highlights: invoice 2 lines total 230,000 cents, journal entry balanced; invalid `items` invoice 422 with zero rows; qty-0 invoice 422 with zero header/lines; changed-figure duplicate 409 with byte-identical before/after counts; same-number new-id 409; purchase 115,000 + line, stock 20−2+10=28 / 5−1=4, stock moves for sale and purchase; receipt payment row + balanced journal 400.00; expense journal voucher balanced 150.00 + daily-restrictions record persisted; inventory record persisted; unbalanced voucher 422 rolled back; 16 concurrent invoices all with 2 lines and 1 posting; tenant B zero visibility of tenant A and vice versa, same invoice number isolated per company; trial balance balanced; mid-flight SIGKILL of 12 concurrent invoice posts → acked all survived with lines, zero incomplete documents, stale owner recovered on restart; `integrity_check` ok, `foreign_key_check` 0; header = sum(lines) for every invoice, one posting per invoice; ownership edge suite: concurrent start → exactly one owner + loser DB_OWNERSHIP; second process refused and owner file unchanged; graceful SIGTERM removes owner; SIGKILL leaves stale owner, restart takes over; foreign process exit cannot remove live owner.

Regression after Phase C repairs — all 13 app-auth suites green: e2e 49, functional 35, inventory 27, fields-190 58, json-money 29, concurrency 29, backup-restore 28, reports-reconcile PASSED, auth002 29, m01_02 76, m01_03 66, migrate-auth002 23, migration-from-pre 17 (all 0 failed).

## Phase D progress — 2026-12-15

- baseline: 2,517 requests, 310/310 documents posted, trial balance balanced all tenants.
- ramp: 8 steps 1→128 workers, **0 errors every step**, max sustainable 16 workers (~98 rps), degraded at 32 (p95 565 ms), failed at 128 (p95 2,847 ms), 2,887/2,887 docs posted, integrity ok.
- isolation: 4,695 ops, 361 expected 409 business refusals, **0 isolation violations**, 524/524 posted, integrity ok, FK 0.
- recovery: mid-flight SIGKILL → 76 acked writes, 76 present, 0 missing; restart healthy in 1,127 ms; 4/4 post-restart invoices 200 posted=1; 74/74 posted; integrity ok, FK 0.
- auth: XFF spoof bypass false; register burst 10×201 + 5×429; login burst 60×429; existing session still works.
- soak (16 workers, 360 s): re-run after the final run.mjs payload patch — exit 0; 23,995 requests, **0 errors**, 6,114/6,114 documents posted, p50 206.91 ms / p95 519.99 ms / p99 793.36 ms; trial balance + ledger balanced all tenants (results/soak-2026-12-15T12-17-20-980Z.json, refreshed 15:23).
- sustained benchmark: `pressure-test/bench-sustained.mjs` written — 40 users / 5 companies / 60 min / 400 ops-min paced, real logins, persistent 30 s progress log + 2 min checkpoint, SQLite + trial-balance reconciliation.
- sustained benchmark FULL RUN: PASS — 24,000/24,000 ops, 0 refused, 0 unexpected, 0 transport, 0 SQLite busy; p50 16.3 ms / p95 169.7 ms / p99 256.8 ms / max 3.49 s; CPU avg 16.0% peak 85.9%; RSS avg 206 MB peak 265 MB; 7,341 invoices + 1,946 receipts + 1,128 purchases + 711 customers acked, 0 missing; 0 duplicate postings; integrity ok, FK 0; post-run reconciliation all 5 companies balanced (results/bench-reconcile-verify-2026-12-15T12-26-18-765Z.json).

## Release 1.0.1 — COMPLETE (2026-12-16, user GO received)

- Version 1.0.1 in the 4 package.json files, installer-win.nsi APPVER and both lockfiles; packaged trees confirmed 1.0.1.
- Committed: `d53ce1a` fix(persistence): single-writer DB ownership, non-destructive checkpoints, strict invoice line validation (v1.0.1); `4f056c6` test(release): packaged-runtime smoke test for v1.0.1. Working tree clean.
- Previous accepted release d0bf328 preserved at app/release/previous/2026-12-15-d0bf328/ (macOS zip 71b51d2a…, Windows zip c19d2e6a…, Setup a04b5099…); pre-change backup backups/pressure-002-20261215-131524/ (116 MB) untouched.
- Built sequentially and verified: `Daftar2-1.0.1-macOS-x64.zip` 117,338,977 B sha256 fdf69c16…; `Daftar2-1.0.1-windows-x64.zip` 123,853,465 B sha256 874a1584…; `Daftar2-Setup-x64.exe` 84,569,545 B sha256 344b7a32….
- app.asar sha256 ca51d173… byte-identical across macOS app, Windows portable and installer payload; dist 170/170 + app-auth/src 31/31 + desktop scripts byte-identical to source; unzip -tq clean; NSIS archive valid.
- Packaged-runtime smoke (macOS 1.0.1): results/packaged-smoke-2026-12-16T07-26-10-125Z.json — ok:true, 23/23 checks (registration, posting, DB ownership refusal, WAL untouched, SIGTERM release, SQLite commit/journal/post record, restart, API + SQLite persistence, trial balance).
- Manifests: app/release/RELEASE-MANIFEST-1.0.1-4f056c6.json/.md. Consolidated report: app/release/CERTIFICATION-REPORT-1.0.1.md.
- Limitations documented: physical Windows runtime certification pending; direct external SQLite access while Daftar owns the DB unsupported; trial-balance generation can exceed request timeout under heavy load (bench in-run company 0, 20 s timeout, post-run 90 s balanced); max-load ramp saturation above 16 workers.
- Cleanup: asar-101 / nsis-101 scratch, daftar-pkg-smoke temp profiles and the manifest generator removed; no build/server/bench processes running. Evidence JSONs/logs preserved.
- Open: physical Windows runtime certification (needs a Windows machine). No further work pending on macOS.
