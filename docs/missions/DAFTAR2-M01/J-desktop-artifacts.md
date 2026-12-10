# Workstream J — desktop artifacts and certification (DAFTAR2-M01)

Status: **complete** for the three requested artifacts, built 2026-12-10 from source
commit `0c246ec` (`perf(state): one grouped invoice-line read instead of per-invoice N+1`).

Scope: package the accepted M01 baseline into independently runnable desktop programs.
No feature work, no architecture change, no new runtime dependency. Architecture C is
untouched: the packaged API is the same `app-auth` tree, only queried differently.

---

## 1. Artifacts

| # | File | Size (bytes) | SHA-256 |
|---|------|--------------|---------|
| 1 | `Daftar2-Setup-x64.exe` | 84,565,003 | `4a37b578f289597cc165b0c53330dfdd729c5e16835da514ebc038d316640c11` |
| 2 | `Daftar2-1.0.0-windows-x64.zip` | 123,826,383 | `d8f60ee82af019230841ee3ea5c48d4636be7caa59ab14c14b2187f96b51d4e6` |
| 3 | `Daftar2-1.0.0-macOS-x64.zip` | 117,311,250 | `1270f37a9b20571a6effe56849dac5702d684e60a7eeb7441490c75766e730a9` |

All three live in `app/release/` (git-ignored, as before).

- #2 and #3 are **portable**: unzip, then run `Daftar 2.exe` / open `Daftar 2.app`.
  No install, no admin rights.
- #1 is a per-user **installer** around the same portable folder: installs to
  `%LOCALAPPDATA%\Programs\Daftar 2`, adds a Start Menu entry, a desktop shortcut and an
  uninstaller. It never touches the company database — the books live in the app's own
  userData folder and survive uninstall.

## 2. How they were built (sequential, one at a time)

```
node scripts/package-macos.mjs     # -> release/Daftar 2-darwin-x64 + Daftar2-1.0.0-macOS-x64.zip
node scripts/package-win.mjs       # -> release/Daftar 2-win32-x64  + Daftar2-1.0.0-windows-x64.zip
node scripts/package-installer.mjs # -> release/Daftar2-Setup-x64.exe (NSIS)
```

Reused throughout: the existing `scripts/package-macos.mjs` / `scripts/package-win.mjs`,
the local `node_modules` (electron v32.3.3, `@electron/packager`), the already-built
`dist/` bundle, the prebuilt `better-sqlite3` binary per platform, and the custom `.icns`.

New in this workstream, nothing else:

- `app/scripts/installer-win.nsi` — NSIS installer script (bilingual English/Arabic UI,
  per-user install, shortcuts, uninstaller, version resource).
- `app/scripts/package-installer.mjs` — ~90-line wrapper that reads `package.json`'s
  version, checks the portable folder exists, and invokes `makensis`.

Toolchain note: `brew install nsis` spends tens of minutes rebuilding `xz`/`mingw-w64`
from source on this host, so the installer was built with the prebuilt macOS
`makensis` (v3.04) that ships inside electron-builder's `nsis-3.0.4.1` bundle, unpacked
to `~/.local/nsis` and driven via `NSISDIR`. Output is a normal NSIS installer.

## 3. Evidence that the shipped build is the audited build

The N+1 fix and everything accepted before it must be **inside** the artifacts, not only
in the repo. Checked in the packaged trees and inside the installer payload:

| Check | macOS artifact | Windows artifact | Setup payload |
|---|---|---|---|
| `arch-c.js` contains the grouped read (`linesByInvoice`, 4 hits) | yes | yes | yes (`7z e -so … resources/app-auth/src/arch-c.js`) |
| SQLite native module matches the platform | `Mach-O 64-bit bundle x86_64` | `PE32+ executable (DLL) x86-64` | same DLL in payload |
| App binary | `Mach-O 64-bit executable x86_64` | PE32+ `Daftar 2.exe` (186 MB, Electron 32.3.3) | PE32 NSIS self-extractor, 4,225 files |
| Archive integrity | `unzip -tq` clean | `unzip -tq` clean | `7z l` parses; `Uninstall.exe` embedded |

### Functional proof on the packaged backend

`app-auth/scripts/verify-packaged-build.mjs` starts the **packaged** macOS app's embedded
API against a throwaway data directory and exercises real business flows. Result, verbatim:

```
PACKAGED HEALTH {"ok":true,"service":"daftar-auth","db":"ok","smtp":"configured","engine":"sqlite","users":0}
REGISTER 201 / VERIFY 200 / LOGIN 200
  ok   company created in the packaged app
  ok   switched to the verification company
  ok   purchase posted in the packaged app
  ok   sale posted in the packaged app
  ok   receipt posted in the packaged app
  ok   supplier payment posted in the packaged app
  ok   trial balance returned rows
  ok   trial balance balances
  ok   inventory 600.00
  ok   receivables 650.00
  ok   cash 500.00
  ok   payables -850.00
  ok   balance sheet balances
  ok   assets = 1,600.00
  ok   liabilities = 1,000.00
  ok   net profit = 600.00
  ok   VAT net due = 0.00
  ok   VAT counts one sales document
  ok   AR open = 650.00
  ok   customer statement closes at 650.00
  ok   CSV export served

21/21 checks passed against the packaged backend
packaged report verification PASSED
```

This is the packaged artifact checking itself: signup, company creation, four postings,
trial balance (balanced), inventory/receivables/cash/payables balances, balance sheet,
VAT return, customer statement and a CSV download. Verified twice on the final build
during this workstream.

## 4. Regression sweep behind the artifacts

Full suite run at `0c246ec`, one process at a time, isolated databases per file:
`e2e 49`, `functional 35`, `inventory 27`, `fields-190 58`, `json-money 29`,
`concurrency 29`, `backup-restore 28`, `reports-reconcile 50`, `m01_02 76`,
`m01_03 66`, `migration-from-pre 17` — all exit 0 (464 checks).
`mcp/cert.mjs` first reported `Connection closed` in that batch because it was pointed at a
database file that did not exist (the read-only server refuses to start without one). Re-run
against the seeded `data/mcp-cert.sqlite`, the script's own default in `npm run verify:mcp`:
**20 passed, 0 failed** — tool surface, tenant isolation, money in integer cents, PII
redaction, 12/12 guard refusals, read-only enforcement, row cap.

N+1 fix, measured on 1,500 invoices, same machine, before → after:
`/api/state` p50 450.1 → 91.8 ms, export p50 380.6 → 112.8 ms, soak 4.6 → 8.6 req/s with
0 errors. No further benchmarking was run after that.

## 5. Previous releases preserved

Moved, not deleted, before the new build started, and left in place until the new ones
were verified:

```
app/release/previous/2026-12-10-prev/Daftar2-1.0.0-macOS-x64.zip    112,136,780  (2026-12-09)
app/release/previous/2026-12-10-prev/Daftar2-1.0.0-windows-x64.zip  118,589,629  (2026-12-08)
```

## 6. Disk space and cleanup

- Before packaging: `df -h /` → 7.5 GiB free on a 130 GiB volume (60% used).
  `app/release` now holds 1.1 GB total, of which 220 MB is the preserved previous release.
- Development servers, packaged-backend children, perf harness runs and browser sessions
  started during verification were terminated afterwards (`pkill` sweep + `pgrep` check).

## 7. Pending (recorded, not blocking delivery)

1. **Windows runtime execution** — cannot be launched on this macOS host (no Windows
   machine, no Wine). Structural and payload checks pass; first launch must be confirmed
   on a Windows x64 machine. This is the same external blocker recorded in the M01 plan.
2. **macOS signing/notarization** — the bundle is unsigned (`code object is not signed at
   all`), exactly like the previous release. First open needs right-click → Open (or
   `xattr -dr com.apple.quarantine`). Applesign requires a paid Developer ID, so it stays
   out of scope under the current budget constraint.
3. **Performance certification** — per the delivery instruction, no further benchmarking
   was run. The N+1 fix is committed, packaged and documented in
   `I-performance-reliability.md`; remaining performance certification items stay pending
   there rather than being re-measured before shipping.
4. **Production SMTP and real Windows runtime access** remain external blockers, as before.

## 8. Certification statement

At commit `0c246ec`, with Architecture C unchanged and the backend assertion suite,
frontend scenarios and packaged-build checks green, the three artifacts above are built
from that exact source and reproduce a working accounting application: authentication,
company setup, purchases, sales, receipts, supplier payments, inventory valuation, trial
balance, balance sheet, VAT return, ageing/statement reports, CSV export, backup/restore
and the read-only MCP surface. The macOS artifact was proven end-to-end by
`verify-packaged-build.mjs`; the Windows artifacts are proven structurally, with runtime
launch pending a Windows host.
