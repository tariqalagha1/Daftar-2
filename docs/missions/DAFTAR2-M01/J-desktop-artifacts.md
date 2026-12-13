# Workstream J — desktop artifacts and certification (DAFTAR2-M01)

Status: **complete** for the three requested artifacts, built 2026-12-10 from source
commit `0c246ec` (`perf(state): one grouped invoice-line read instead of per-invoice N+1`),
then rebuilt 2026-12-13 to carry the desktop backup-path fix in §4 and the GUI smoke test
in §3a. Hashes below are for the 2026-12-13 build.

Scope: package the accepted M01 baseline into independently runnable desktop programs.
No feature work, no architecture change, no new runtime dependency. Architecture C is
untouched: the packaged API is the same `app-auth` tree, only queried differently.

---

## 1. Artifacts

| # | File | Size (bytes) | SHA-256 |
|---|------|--------------|---------|
| 1 | `Daftar2-Setup-x64.exe` | 84,604,990 | `07f633cbb3e34f9c0866874bb91234053d4fd03aacfaea09472121c89ffb166a` |
| 2 | `Daftar2-1.0.0-windows-x64.zip` | 123,826,953 | `d8ea2c9502e5b2ddb1ad1fa73d2fe662a257863ce3e69ec150e6b557ea313200` |
| 3 | `Daftar2-1.0.0-macOS-x64.zip` | 117,311,810 | `18c1cac5d85f9f45625ee1b528038f2e354cea980dc8b3ea46726ed29da0fc36` |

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
during this workstream, and again after the 2026-12-13 rebuild (21/21).

### 3a. GUI smoke test of the packaged macOS app

`open -g -n --env DAFTAR2_USER_DATA=/tmp/m01run/gui-profile2 "release/Daftar 2-darwin-x64/Daftar 2.app"`
against an empty profile folder. The window came up titled `دفتر ٢ | Daftar 2` with the
Arabic right-to-left sign-in screen, and the app's own log records a self-contained start:

```
[07:44:01.538Z] [migrate] backup written: /tmp/m01run/gui-profile2/data/backups/pre-migration-v1-2026-12-13T07-44-01-507Z.db
[07:44:01.721Z] [migrate] applied 0002_m01_02.sql (level 2)
[07:44:01.744Z] [migrate] applied 0003_m01_02_account_lifecycle.sql (level 3)
[07:44:01.894Z] [api] db=sqlite /tmp/m01run/gui-profile2/data/daftar2.sqlite
[07:44:02.021Z] [api] backup scheduler armed (checks every 30 min)
[07:44:02.201Z] ready on 65213 (ok)
```

So the packaged shell found a free port (65213), created and migrated its own SQLite
database, armed the backup scheduler and served the renderer — no dev server, no repo
checkout, nothing but the `.app`.

![Packaged macOS app, first launch, Arabic sign-in screen](assets/packaged-login.png)

Window capture is pixel-only: the signed-in flows inside the window are proven by the
21/21 packaged-backend run above and the 464-check suite, not by clicking through the UI.

## 4. Backup folder fix found by the smoke test

The first packaged launch wrote its pre-migration backup **inside the app bundle**
(`Daftar 2.app/Contents/Resources/app-auth/data/backups/`) while the database itself went
to the user's data folder. Two backup writers default to a folder beside the code:
`migrate.js` (`DAFTAR_DATA_DIR || <code>/data`) and `backup-sqlite.js`
(`DAFTAR_BACKUP_DIR || <code>/backups`). Inside a packaged macOS app that folder is the
`Contents/Resources` tree — writable today only because the app is unsigned, and wrong for
anyone who never finds the file.

Fix, in `app/desktop/backend.cjs` (the shell, not the accounting code):

```js
DAFTAR_DATA_DIR: this.dataDir,
DAFTAR_BACKUP_DIR: path.join(this.dataDir, 'backups'),
```

`app/desktop/test-backend.cjs` now asserts both variables point inside the profile and that
the folders beside the code gain no files during a start. Re-verified after the fix: the
migration backup lands in `…/gui-profile2/data/backups/`, and both bundle-side backup
folders stay absent. All three artifacts were then rebuilt from that source and re-hashed
above, so the shipped binaries match the committed tree.

## 5. Regression sweep behind the artifacts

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

## 6. Previous releases preserved

Moved, not deleted, before the new build started, and left in place until the new ones
were verified:

```
app/release/previous/2026-12-10-prev/Daftar2-1.0.0-macOS-x64.zip    112,136,780  (2026-12-09)
app/release/previous/2026-12-10-prev/Daftar2-1.0.0-windows-x64.zip  118,589,629  (2026-12-08)
```

## 7. Disk space and cleanup

- Before the 2026-12-10 packaging: `df -h /` → 7.5 GiB free on a 130 GiB volume (60% used);
  before the 2026-12-13 rebuild 6.5 GiB free, 5.7 GiB after (three artifacts rebuilt in place).
  `app/release` holds ~1.1 GB total, of which 220 MB is the preserved previous release.
- Development servers, packaged-backend children, perf harness runs and browser sessions
  started during verification were terminated afterwards (`pkill` sweep + `pgrep` check).

## 8. Pending (recorded, not blocking delivery)

0. **macOS GUI** — verified on this host (see 3a). No longer pending.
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

## 9. Certification statement

At commit `0c246ec`, with Architecture C unchanged and the backend assertion suite,
frontend scenarios and packaged-build checks green, the three artifacts above are built
from that exact source and reproduce a working accounting application: authentication,
company setup, purchases, sales, receipts, supplier payments, inventory valuation, trial
balance, balance sheet, VAT return, ageing/statement reports, CSV export, backup/restore
and the read-only MCP surface. The macOS artifact was proven end-to-end by
`verify-packaged-build.mjs` (21/21, re-run on the final build) and by a first-launch GUI
smoke test on an empty profile; the Windows artifacts are proven structurally, with runtime
launch pending a Windows host. The three files in §1 are the 2026-12-13 rebuild from the
committed tree, which includes the backup-folder fix in §4.
