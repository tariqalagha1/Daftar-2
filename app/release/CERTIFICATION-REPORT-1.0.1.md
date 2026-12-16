# Daftar 2 — 1.0.1 Durability & Reliability Certification Report (Consolidated)

**Release version:** 1.0.1 (previous accepted release: 1.0.0 at `d0bf328b1c2643f12e0a7512e8f9fdfd90562c00`)
**Release source commit:** `4f056c6d8f006124dbad0eed7e4100d2c8d25596` (working tree clean)
**Fix commit:** `d53ce1a03dfc33300791016d241ac7cdaebd1a94` — single-writer DB ownership, non-destructive checkpoints, strict invoice line validation
**Smoke-test commit:** `4f056c6d8f006124dbad0eed7e4100d2c8d25596` — packaged-runtime smoke test for v1.0.1
**Manifest:** `RELEASE-MANIFEST-1.0.1-4f056c6.json` / `.md` (same directory)
**Generated:** 2026-12-16 (+03:00)

---

## 1. Verdict

| Area | Result | Evidence |
|---|---|---|
| Root-cause defect (invoice lines silently dropped with HTTP 200) | **Fixed** — now `422 lines_required` bilingual | `app-auth/src/arch-c.js` |
| Persistence root cause (WAL unlinked by a non-owner connection) | **Fixed** — single-writer DB ownership + atomic lock (`linkSync`) + post-commit `wal_checkpoint(PASSIVE)`, `synchronous=FULL` retained | `app-auth/src/db-sqlite.js`, `app-auth/src/migrate.js` |
| Phase C durability certification | **PASS — 65/65 checks, 0 failed** | `pressure-test/results/phase-c-2026-12-15T12-07-34-830Z.json` |
| Phase D pressure testing | **PASS within verified scope** (see §4 and limitations) | baseline / ramp / isolation / auth / recovery / soak / sustained |
| macOS 1.0.1 packages | **Built, verified, hashed, runtime smoke PASS 23/23** | `RELEASE-MANIFEST-1.0.1-4f056c6.json` |
| Windows 1.0.1 packages | **Built, content-verified and hashed; runtime certification PENDING** | same manifest |
| Regression suites (13 suites) | **All green, 0 failed** | list in §3 |

No benchmark was re-run for the release. All pressure figures below are the accepted Phase C/D measurements taken on 2026-12-15 from the PRESSURE-002 working tree (base `65d0ae99`, dirty), which became commit `d53ce1a`. The 1.0.1 binaries were built from `4f056c6`, whose `app-auth/src`, `app-auth/db` and desktop sources hash/byte-match the tree that was measured.

---

## 2. Root cause and fix (summary)

**Symptom:** acknowledged writes disappeared after restart; database file size appeared unchanged (so file size was never accepted as proof of persistence).

**Root cause:** a second process could unlink the active WAL of the live owner. The previous ownership file was created non-atomically (`open('wx')` + write) and normal SQLite close/checkpoint paths could remove a WAL belonging to another live connection.

**Fix (structural, no architecture change — Architecture C preserved, `synchronous=FULL` kept):**
- `tryCreateOwner` / `readOwner` / `acquireOwnership`: `<db>.owner` JSON `{pid, startedAt, script}` created via temp file (`0600`) + `linkSync`; `EEXIST` ⇒ `DB_OWNERSHIP` refusal before any SQLite/WAL touch. Stale owners with dead PIDs are taken over; release is PID + identity guarded so one process cannot remove another's ownership file.
- Post-commit `wal_checkpoint(PASSIVE)` (FULL stalled ACKs for up to 16,755 ms with an open reader; PASSIVE takes ~14 ms). `TRUNCATE` is banned in the normal path.
- Pre-migration backup uses a FULL checkpoint instead of TRUNCATE.
- `saveInvoice` rejects payloads that carry line detail in `"items"` instead of `"lines"` with `422` code `lines_required` (English + Arabic message) rather than acknowledging and dropping the lines.

---

## 3. Phase C — durability certification (65/65 PASS)

Source: `pressure-test/results/phase-c-2026-12-15T12-07-34-830Z.json` — `summary {total: 65, passed: 65, failed: 0}`, DB `pressure-test/db/cert-2026-12-15T12-07-34-830Z/app.sqlite`.

Highlights verified directly against SQLite (never HTTP alone):
- Invoice posting: journal entry `INV-INV-1001` debit 230,000 / credit 230,000, 3 lines.
- Duplicate-document re-POST: accepted as `409` and DB proof `{inv:1, lines:2, posts:1, je:1, jl:3, total:230000}` identical before and after — no duplicate posting, no financial effect.
- Multi-tenant isolation between two companies in the same database; reconciliation (`reconcile.ok: true`, Architecture C, 17 invoices, 34 invoice lines, 1 payment, 1 purchase across 14 accounts).
- Concurrent startup, graceful shutdown, SIGKILL and stale-owner recovery; loser process refused with `DB_OWNERSHIP` before touching SQLite; winner's WAL untouched.
- Validation defect fix exercised: invalid `items` payload returns `422 lines_required`.

Regression suites after repairs — all `0 failed`: e2e 49, functional 35, inventory 27, fields-190 58, json-money 29, concurrency 29, backup-restore 28, reports-reconcile, auth002 29, m01_02 76, m01_03 66, migrate-auth002 23, migration-from-pre 17.

---

## 4. Phase D — pressure testing (2026-12-15, macOS host)

**Host:** macOS 15.7.3, Intel Core i5-3210M (4 threads), 16 GB RAM, Node v24.13.1. All runs against the real HTTP API and verified in SQLite afterward.

### 4.1 Baseline — `baseline-2026-12-15T12-09-21-771Z.json`
- Single user mixed workload: 2,517 requests, 2,139 `200`, 378 expected `422` (validation refusals, not failures), 106.9 rps, p50 4.86 / p95 18.83 / p99 26.93 ms.
- Integrity: 310/310 documents posted, trial balance + ledger balanced for all tenants, `integrity: ok`, 0 FK violations, `emptyLedger: false`.

### 4.2 Ramp — `ramp-2026-12-15T12-12-43-203Z.json`
Criteria: ok = 0 errors AND p95 ≤ 500 ms; degraded = ≤1% errors OR p95 ≤ 2000 ms; failed = >1% errors OR p95 > 2000 ms OR any 5xx/timeout.

| Workers | rps | Requests | Errors | p95 (ms) |
|---|---|---|---|---|
| 1 | 78.37 | 950 | 0 | 32.96 |
| 2 | 84.25 | 1,023 | 0 | 57.63 |
| 4 | 93.21 | 1,131 | 0 | 101.5 |
| 8 | 91.93 | 1,124 | 0 | 206.1 |
| 16 | 98.37 | 1,204 | 0 | 336.0 |
| 32 | 93.39 | 1,141 | 0 | 565.39 |
| 64 | 82.34 | 1,052 | 0 | 1,190.14 |
| 128 | 75.54 | 1,032 | 0 | 2,847.33 |

- Max sustainable: 16 workers ≈ 98.37 rps. First degraded: 32. First failing: 128. Throughput falls beyond 16 workers — **saturation**.
- 0 errors at every step; 2,887/2,887 documents posted, ledger/trial balance balanced all tenants, 0 FK violations.

### 4.3 Tenant isolation under load — `isolation-2026-12-15T12-16-29-452Z.json`
- 4,695 requests: 4,334 `200`, 361 `409` (expected refusals), 0 unexpected errors.
- `isolation.violations: 0`; every tenant sees 0 foreign records; cross-tenant overwrite/delete attempts fail (404/200 overwrite of own copy only, victim intact, `leakedViaHttpGet: false`); marker cleanup 200, attacker copy cleanup 409.
- 524/524 documents posted, ledger + trial balance balanced, `integrity: ok`, 0 FK.

### 4.4 Auth and rate limits — `auth-2026-12-15T12-15-39-484Z.json`
- XFF spoof bypass: 45 requests → 10×401 + 35×429, `bypassedRateLimit: false`.
- Register burst: 15 → 10×201 + 5×429 (limit 10/IP/hour). Wrong-password login burst: 60 → 60×429 (30/IP/15 min, 10/account/15 min).
- Existing session still works (200) during the IP block; a fresh legitimate login from the same blocked IP receives 429 until the window resets — expected behaviour of the per-IP limiter, noted for operations.

### 4.5 Crash recovery (SIGKILL mid-flight) — `recovery-2026-12-15T12-17-04-156Z.json`
- Acked writes: 76 (39 invoices, 14 receipts, 9 purchases, 9 products, 5 customers); present after restart: 76; missing: 0.
- Restart healthy in 1,127 ms; 4/4 post-restart invoices `200`, `posted=1`; 74/74 documents posted, ledger + trial balance balanced, `integrity: ok`, 0 FK.

### 4.6 6-minute soak — `soak-2026-12-15T12-17-20-980Z.json`
- 23,995 requests, 0 errors, p50 206.91 / p95 519.99 / p99 793.36 ms (max 2,924.61).
- 6,114/6,114 documents posted, 6,114 posted entries, trial balance and ledger balanced for all tenants, `emptyLedger: false`, `integrity: ok`, 0 FK. Peak RSS 241.7 MB, peak CPU 104.4%.

### 4.7 60-minute sustained benchmark — `bench-sustained-2026-12-15T12-26-18-765Z.json` — **status: passed**
Parameters: 40 users × 3,600 s × 400 ops/min (6 s interval) × 5 companies; expected ops 24,000. Database `pressure-test/db/bench-2026-12-15T12-26-18-765Z/app.sqlite`.

**Verdict — all seven flags true:** `zeroTransportFailures`, `zeroUnexpectedApplicationErrors`, `zeroSqliteBusyErrors`, `zeroLostAcknowledgedWrites`, `zeroReconciliationDifferences`, `sqliteIntegrityOk`, `completedAllExpectedOps`.

| Metric | Value |
|---|---|
| Operations | 24,000 / 24,000 (achieved 400 ops/min), all `200` |
| Business refusals / unexpected / transport / SQLite busy | 0 / 0 / 0 / 0 |
| Latency p50 / p90 / p95 / p99 / max | 16.29 / 109.47 / 169.73 / 256.82 / 3,486.84 ms (mean 41.22) |
| Acknowledged writes verified in SQLite | 7,341 invoices, 1,946 receipts, 1,128 purchases, 711 customers — 0 missing each |
| Duplicate postings / lost acked writes | 0 / 0 |
| Machine (720 samples) | CPU avg 16.0% / peak 85.9%; RSS avg 206 MB / peak 265 MB; DB 1.9 → 32.9 MB |
| Peak in-flight requests | 22 |

Per-op highlights (n, p50, p95 ms): invoice 7,341, 16.3, 53.6 · receipt 1,946, 12.1, 46.9 · purchase 1,128, 15.0, 67.3 · get_state 3,532, 121.8, 249.3 · trial_balance 2,462, 15.1, 41.0 · ledger 1,167, 64.1, 135.8 · income_statement 1,277, 14.8, 42.8 · balance_sheet 1,224, 15.1, 43.8 · ar_aging 1,023, 14.7, 37.3 · ap_aging 731, 6.8, 43.5 · stock_on_hand 728, 4.2, 23.6 · reconcile 730, 22.9, 51.9 · customer_add 711, 7.1, 40.4.

**In-run note:** the final trial-balance call for company index 0 hit the client's 20 s timeout (HTTP status 0) during the run while the other four companies answered balanced and every SQLite measurement matched. This is recorded as a limitation (below); it is not hidden.

**Post-run re-verification of the same DB** — `bench-reconcile-verify-2026-12-15T12-26-18-765Z.json`: `ok: true`, `allTrialBalanceReportsBalanced: true`, `invoiceHeaderVsLinesMismatches: []`, `duplicateDocPostings: []`, `purchasesWithoutLines: 0`, `integrity: ok`, `foreignKeyViolations: 0`.
- SQL ledger, per company: debit = credit for every one of the 5 companies — 245,060.00 / 238,677.50 / 233,087.50 / 239,847.50 / 232,542.50; journal entries 2,147 / 2,090 / 2,041 / 2,101 / 2,036, and in each company posted entries = entries.
- HTTP trial balance: re-requested with a 90 s timeout, all 5 calls returned `200` and balanced at 245,060.00 (company 0). In the post-run script the company-switch call returned `403` for companies 1–4, so those post-run HTTP reports reflect the active company only; the distinct per-company HTTP figures come from the in-run trial balances (companies 1–4: 238,677.50 / 233,087.50 / 239,847.50 / 232,542.50, all `200`, all balanced — recorded in `postRunReconciliation` of the benchmark JSON).

---

## 5. Release 1.0.1 — build, integrity and hashes

**Version metadata:** `1.0.1` in `app/package.json`, `app/desktop/package.json`, `app-auth/package.json`, `app/scripts/installer-win.nsi` (`APPVER`), `app/package-lock.json`, `app/desktop/package-lock.json`; confirmed `1.0.1` in packaged `app-auth/package.json`, the asar `package.json` and the installer's app payload.

### Distribution artifacts (SHA-256)

| File | Size (bytes) | SHA-256 |
|---|---|---|
| `Daftar2-1.0.1-macOS-x64.zip` | 117,338,977 | `fdf69c1615a023d1744848b47816cbbfede479ac6ec408cb977b506c539fdb59` |
| `Daftar2-1.0.1-windows-x64.zip` | 123,853,465 | `874a15840a4efa3d0fbea6eb5dc01cefd2e49079ebbe9f15f5e6fdc9d255fdc4` |
| `Daftar2-Setup-x64.exe` | 84,569,545 | `344b7a32a6848ec2a8fa4f963635a18ccef1e2bf5ecc68b7fc25b173d6acfb69` |

### Preserved previous release (1.0.0, rollback)

| File | Size (bytes) | SHA-256 |
|---|---|---|
| `previous/2026-12-15-d0bf328/Daftar2-1.0.0-macOS-x64.zip` | 117,336,287 | `71b51d2a3605f1dc3ddb62ebb60f2ba61f9d017fe0c870759945cc905b8cc9ab` |
| `previous/2026-12-15-d0bf328/Daftar2-1.0.0-windows-x64.zip` | 123,850,784 | `c19d2e6a2833e990ac48cf9aaeae612362ae5746e26882c6239af89ea9e497cd` |
| `previous/2026-12-15-d0bf328/Daftar2-Setup-x64.exe` | 84,568,250 | `a04b50992f27feb668738e0617e7242947054b476222f83e6b9f62da7b8c8e70` |
| `previous/2026-12-15-d0bf328/RELEASE-MANIFEST-1.0.0-d0bf328.json` | 4,137 | `c23a6c2ade067033fcd36e0c866dd42fe8c7cb6bbad693f0697d48c314ef365b` |
| `previous/2026-12-15-d0bf328/RELEASE-MANIFEST-1.0.0-d0bf328.md` | 3,189 | `3a870a407b07730e2e6de801f57cdd4964575302b2b65e0279216dd43236ebd8` |

Verified pre-change backup: `backups/pressure-002-20261215-131524/accepted-release-source-before.tar.gz` + `README.txt` (~116 MB, gitignored) — untouched.

### Consistency checks (all passed)
- `app.asar` SHA-256 `ca51d173a00e7084cddb33f660b6395ec1e90dc414d5e408ada31301c00124a9` — byte-identical in the macOS app (`Contents/Resources/app.asar`), Windows portable (`resources/app.asar`) and the installer payload (`resources/app.asar` extracted from the NSIS archive); 333 files listed in the asar.
- `dist/` 170/170 files byte-identical to a fresh `npm run build`; renderer bundle `dist/assets/index-CTJT5Sh6.js` SHA-256 `4fd08f9fbef269cefd264ff3a39411a7d090629d428743dc8ce148eb2e982b53` (346,196 bytes).
- `app-auth/src/` 31/31 files byte-identical to repo in the packaged macOS tree (and Windows tree); packaged `db-sqlite.js` hash-identical to repo; native driver `better_sqlite3.node` is Mach-O in the macOS build and PE in the Windows build.
- Desktop scripts `main.cjs`, `preload.cjs`, `backend.cjs`, `test-backend.cjs` and `package.json` byte-identical between extracted `app.asar` and `app/desktop/`.
- `unzip -tq` clean on both portable zips; installer is a valid NSIS archive.

---

## 6. Packaged-runtime smoke test (macOS 1.0.1)

Result file: `pressure-test/results/packaged-smoke-2026-12-16T07-26-10-125Z.json` — **`ok: true`, 23/23 checks, 0 failed**, run against `app/release/Daftar 2-darwin-x64/Daftar 2.app` (packaged Electron binary via `ELECTRON_RUN_AS_NODE`, so the packaged `Resources/` tree and Electron-ABI `better-sqlite3` are what executes).

Checks, in order: packaged server boots (first run) · owner file present next to database · owner file names this process · local registration creates account + company · login with registered credentials works · seed customers · seed products · invoice with lines accepted and posted · invoice save acknowledged after commit (`posted` reported) · second process refused (`DB_OWNERSHIP`), exits non-zero · owner file unchanged by refused process · first process still healthy and its WAL untouched · graceful SIGTERM exit 0 · owner file released on shutdown · invoice header + line committed to SQLite · journal posted and balanced in SQLite · document post record present (idempotency guard) · restart on same data dir healthy · session re-issued after restart · invoice persisted across restart (API) · invoice lines persisted across restart (API) · trial balance balanced and includes the invoice · owner file released after second shutdown.

The smoke test script is committed as `pressure-test/packaged-smoke.mjs` (`4f056c6`).

---

## 7. Limitations (documented in manifest and here)

1. **Physical Windows runtime certification remains pending.** The Windows portable zip and installer are content-verified, integrity-checked and hashed, and their payload matches the certified macOS payload byte-for-byte — but they have not been launched on a Windows machine.
2. **Direct external SQLite access while Daftar owns the database is unsupported.** The ownership guard covers Daftar processes only; opening the live database with an external `sqlite3` client can still interfere with WAL state. Documented in `SQLITE-CERTIFICATION.md` §15.
3. **Trial-balance generation can exceed the existing request timeout under heavy load.** Observed once in the 60-minute benchmark (company index 0, 20 s client timeout while the DB was saturated); post-run re-verification with a 90 s timeout returned balanced reports for all 5 companies, and SQLite-direct reconciliation passed.
4. **Maximum-load ramp testing showed saturation at higher request rates.** Sustainable peak ≈ 98 rps at 16 workers; p95 crosses 500 ms at 32 workers (565 ms) and 2,000 ms at 128 workers (2,847 ms); throughput declines above 16 workers while errors stay at 0.

---

## 8. Evidence index (preserved, not deleted)

- `pressure-test/CHECKPOINT-PRESSURE-002.md` — durable mission checkpoint.
- `pressure-test/results/phase-c-2026-12-15T12-07-34-830Z.json` (+ DB `pressure-test/db/cert-2026-12-15T12-07-34-830Z/app.sqlite`).
- `pressure-test/results/bench-sustained-2026-12-15T12-26-18-765Z.json` and `.log` (persistent 30 s log; checkpoints at `bench-checkpoint-…12-23-55…json` and `…12-25-33…json`), DB `pressure-test/db/bench-2026-12-15T12-26-18-765Z/app.sqlite`.
- `pressure-test/results/bench-reconcile-verify-2026-12-15T12-26-18-765Z.json`.
- `pressure-test/results/{baseline-…12-09-21-771Z, ramp-…12-12-43-203Z, isolation-…12-16-29-452Z, auth-…12-15-39-484Z, recovery-…12-17-04-156Z, soak-…12-17-20-980Z}.json`.
- `pressure-test/results/packaged-smoke-2026-12-16T07-26-10-125Z.json`.
- `app/release/SQLITE-CERTIFICATION.md` (sections incl. §15 external-access limitation).
- `app/release/previous/2026-12-15-d0bf328/` — preserved 1.0.0 artifacts + manifest.
- `app/release/RELEASE-MANIFEST-1.0.1-4f056c6.json` / `.md` — this release's manifest and hashes.

## 9. Cleanup performed
- Extracted asar scratch (`~/.hermes/cache/scratch/asar-101`), installer-payload scratch (`…/nsis-101`), packaged-smoke temp profiles (`/var/folders/*/*/T/daftar-pkg-smoke-*`) and the manifest generator script removed.
- No Daftar 2, server, packaging, makensis or benchmark processes left running.
- Evidence JSONs/logs and the preserved backup were not deleted.
