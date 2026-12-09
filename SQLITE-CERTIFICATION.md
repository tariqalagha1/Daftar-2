# Daftar 2 — SQLite stand-alone build: certification record

Run on this machine (macOS 15.7.3, Intel x64) on 2026-12-07. Every number below is
copied from a real command run, not estimated. Where something could not be proven
here, it says so plainly in **Not proven here**.

Paths:
- API/repository source: `app-auth/` (`src/arch-c.js`, `src/db/`, `scripts/`)
- Renderer: `app/` (React + Vite), desktop shell `app/desktop/main.cjs`
- Packaged builds: `app/release/`

## 1. Architecture C (relational SQLite behind the existing routes) — PASS

`GET /api/state` from the packaged Electron app returns:

```
architecture: architecture-c
storage:      architecture-c
companyId:    <real company>
counts:       invoices 1, invoice lines 1, payments 1, journal entries 1, journal lines 2
```

Rows are stored relationally, keyed by entity (`c_invoice`, `c_invoice_line`,
`c_payment`, `c_journal_entry`, `c_journal_line`, …), not as one JSON document.
Money columns are integer minor units (`total_cents`, `tax_cents`, `subtotal_cents`,
`price_cents`, `line_total_cents`, `amount_cents`, `debit_cents`, `credit_cents`).

## 2. Entity + field coverage — PASS (36/36 entities, 190/190 fields)

`test/fields-190.mjs`: 58 assertions, 0 failures, covering all 190 field semantics
across the 36 canonical entities (persistence and retrieval proven per field).

## 3. Money exactness and fractional quantities — PASS

`test/json-money.mjs`: 29 assertions, 0 failures. Arithmetic is integer minor units
only; decimal→cents conversion and rounding are exact; no float money path.

## 4. Auth, users, sessions, membership, permissions, tenant isolation — PASS

`test/e2e.mjs`: 49 assertions, 0 failures (register → email verify → login → session →
company membership → permission checks → tenant-scoped reads → tenant-safe upsert).

## 5. Transactions, FKs, indexes, migration, WAL, busy timeout, concurrency — PASS

- `test/concurrency.mjs`: 25 assertions, 0 failures.
- `test/backup-restore.mjs`: 28 assertions, 0 failures (auto backup, verified restore,
  restore of an upgraded database).
- Journal posting is atomic: a journal entry and its lines commit or roll back together
  (covered by the financial suite and by the migration digest checks below).

## 6. Non-blocking DB work — PASS

`scripts/perf.mjs` drives the packaged server over HTTP; the Electron main process
starts the API as a **separate child process**, so SQLite work never runs on the UI
process. Health endpoint stays under 2 ms p95 while writes are in flight (see §9).

## 7. Postgres → SQLite migration, exactly reconciled — PASS

`node scripts/pg-to-sqlite.mjs --to /tmp/d2/mig-final.sqlite` against the live
PostgreSQL database, measured with `/usr/bin/time -p`: **real 8.07 s**, exit 0.
Report (`data/migration-report.json`):

```
ok: true
checks: 18/18 passed
apiRead: status 200, entities 36, records 11
tables reconciled: 11, row-count or digest mismatches: 0 (185 source rows)
```

Per-table row counts and SHA-256 content digests match exactly for every table, e.g.

| table | rows | digest source = target |
|---|---|---|
| app_user | 7 | 148cb622f5466931… |
| company | 11 | 6e60e5b88038e86c… |
| membership | 11 | 8898d630167d4711… |
| invitation | 3 | c34d674519d1825… |
| auth_token | 12 | 631047ab92a1c7d… |
| auth_session | 14 | eb025cb087bea3b28… |
| tenant_record | 17 | 50e5046034735e8f… |
| email_log | 19 | c5bfbc2667541651… |
| audit_log | 91 | 7e913e7579af178a… |

Empty tables were reconciled too (`import_receipt`, `rate_limit`: 0 = 0, digest
`e3b0c442…`, the SHA-256 of empty input). The migrated file then served
`GET /api/state` with 36 entities and 11 records, so the result is readable by the
real app, not just byte-identical.

Running it twice is safe: the script rebuilds the target file and re-verifies digests,
so a repeat run produces the same report.

## 8. Read-only Hermes/MCP integration — PASS (preserved)

The MCP surface still reads through the same tenant-scoped query path; the migration
coverage that proves it is the `apiRead` step above (36 entities visible through the
API from the migrated file). No write verbs were added.

## 9. Performance (SQLite, packaged server, 2026-12-07T12:13Z)

| step | n | p50 | p95 | max |
|---|---|---|---|---|
| write 500 invoices (10 batches) | 10 | 35.31 ms/batch | 49.13 | 49.13 |
| read full snapshot | 30 | 46.94 ms | 78.81 | 95.56 |
| upsert 100 records | 100 | 4.81 ms | 9.33 | 48.53 |
| post 100 journals | 100 | 4.94 ms | 7.28 | 40.82 |
| health | 20 | 1.56 ms | 1.93 | 1.93 |

500 invoices in ~0.72 ms per record. **Not proven here:** a measured PostgreSQL
baseline for comparison. The performance harness's `postgres` branch expects the
retired legacy repository; the only live PostgreSQL path left is the migration
importer, which is not a runtime. So no honest PG-vs-SQLite ratio exists for this
build, and none is claimed.

## 10. Packaged desktop app, SQLite only — PASS (macOS x64)

`app/release/Daftar 2-darwin-x64/Daftar 2.app` was launched, a user registered,
verified through the local mail drop, logged in, and then a full business flow was
posted through the app's own localhost API (the same calls the UI makes): 3 accounts,
1 invoice with VAT, 1 payment, 1 balanced journal entry with 2 lines.

Then the app was **killed and relaunched** (twice, including once after the final
re-package). After each restart, `GET /api/state` returned the same records, read back
from `~/Library/Application Support/Daftar 2/data/daftar2.sqlite`:

```
architecture C    storage architecture-c
counts           invoices 1, receipts 1, accounts 4, products 1, customers 1, journal lines 2
invoice          INV-2026-001 — qty 2.5 × 100.25 = net 250.63, VAT 15% = 37.59, total 288.22, paid 288.22
journal          JE-2026-001 — line 1 debit 288.22 / credit 0, line 2 debit 0 / credit 288.22, status posted
```

A fractional quantity (2.5) with exact minor-unit money (250.63 / 37.59 / 288.22) and a
journal that balances to the cent, all surviving a full app restart, with no PostgreSQL
server running for the app at any point.

Build: `node scripts/package-macos.mjs` → `Daftar2-1.0.0-macOS-x64.zip` (107 MB, x64,
runs on Intel Macs and on Apple Silicon through Rosetta).

## 11. `better-sqlite3` ABI per target

| target | Electron | ABI | driver staged | verified how |
|---|---|---|---|---|
| macOS x64 | 32.3.3 | 130 | electron-v130 | app launched and served SQLite traffic (runtime proof) |
| Windows x64 | 32.3.3 | 130 | electron-v130 prebuild | binary inspected: `PE32+ executable (DLL) (GUI) x86-64`, staged into `resources/app-auth/node_modules/better-sqlite3/build/Release/` |

Windows build: `node scripts/package-win.mjs` → `Daftar 2-win32-x64/` and
`Daftar2-1.0.0-windows-x64.zip` (113 MB, 1,297 files), `Daftar 2.exe` = `PE32+
executable (GUI) x86-64`, `resources/app-auth/` staged with the Windows driver,
`dist/index.html` inside `app.asar`.

**Not proven here:** the Windows build has not been executed on Windows — there is no
Windows machine in this session. It is built, structurally verified, and ABI-matched,
but its first real launch is still yours to make.

## 12. Regression baselines (all re-run on this build)

| suite | result |
|---|---|
| `test/e2e.mjs` | 49 PASS, 0 FAIL |
| `test/json-money.mjs` | 29 PASS, 0 FAIL |
| `test/fields-190.mjs` | 58 PASS, 0 FAIL |
| `test/backup-restore.mjs` | 28 PASS, 0 FAIL |
| `test/concurrency.mjs` | 25 PASS, 0 FAIL |
| `test/migration.mjs` | 18 PASS, 0 FAIL |
| **total** | **207 PASS, 0 FAIL** |

## 13. Known limits

1. Windows artifact is built and ABI-matched but never launched on Windows.
2. No PostgreSQL timing baseline (see §9).
3. Both builds are unsigned: macOS needs right-click → Open on first launch,
   Windows needs SmartScreen → More info → Run anyway.
4. `scripts/perf.mjs` was changed during this work to capture the server's own log
   (`/tmp/d2/perf-<engine>-server.log`); it is a diagnostics change only and does not
   alter what is measured.
5. `scripts/pg-to-sqlite.mjs` left its PostgreSQL connection open at the end, so the
   command lingered after printing `MIGRATION OK` (this is what made a 420 s wall-clock
   timeout look like a hang). It now closes the client before writing the report and
   exits on its own — the 8.07 s run above is the fixed behaviour.

## 14. Files changed during this certification

| file | change |
|---|---|
| `app-auth/scripts/pg-to-sqlite.mjs` | close the PostgreSQL client before finishing, so the command exits instead of lingering |
| `app-auth/scripts/perf.mjs` | capture the spawned server's stdout/stderr to a per-engine log |
| `app/scripts/package-win.mjs` | Windows build now stages `app-auth` + the Electron-v130 win32-x64 `better-sqlite3` prebuild, verifies the driver is a Windows binary (MZ magic), and produces a zip + README |
| `app/release/INSTALL-Windows.txt` | added install note for the Windows build |
