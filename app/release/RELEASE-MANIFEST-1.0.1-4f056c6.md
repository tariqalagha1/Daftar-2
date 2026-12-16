# Daftar 2 — Release Manifest 1.0.1

Source commit: `4f056c6d8f006124dbad0eed7e4100d2c8d25596` — test(release): packaged-runtime smoke test for v1.0.1 (registration, posting, ownership, restart, persistence)  
Commit date: 2026-12-16 10:27:24 +0300  
Working tree: clean  
Generated: 2026-12-16 10:43:36 +03:00

## Distribution artifacts

| File | Size (bytes) | SHA-256 | Built | Status |
| --- | --- | --- | --- | --- |
| `Daftar2-1.0.1-macOS-x64.zip` | 117,338,977 | `fdf69c1615a023d1744848b47816cbbfede479ac6ec408cb977b506c539fdb59` | 2026-12-16 10:25 | current — portable zip (macOS x64) |
| `Daftar2-1.0.1-windows-x64.zip` | 123,853,465 | `874a15840a4efa3d0fbea6eb5dc01cefd2e49079ebbe9f15f5e6fdc9d255fdc4` | 2026-12-16 10:28 | current — portable zip (Windows x64) |
| `Daftar2-Setup-x64.exe` | 84,569,545 | `344b7a32a6848ec2a8fa4f963635a18ccef1e2bf5ecc68b7fc25b173d6acfb69` | 2026-12-16 10:37 | current — NSIS installer (Windows x64) |

## Rollback baseline (preserved)

Accepted previous release `d0bf328b1c2643f12e0a7512e8f9fdfd90562c00`, copied to `previous/2026-12-15-d0bf328/` before any 1.0.1 modification.

| File | Size (bytes) | SHA-256 |
| --- | --- | --- |
| `previous/2026-12-15-d0bf328/Daftar2-1.0.0-macOS-x64.zip` | 117,336,287 | `71b51d2a3605f1dc3ddb62ebb60f2ba61f9d017fe0c870759945cc905b8cc9ab` |
| `previous/2026-12-15-d0bf328/Daftar2-1.0.0-windows-x64.zip` | 123,850,784 | `c19d2e6a2833e990ac48cf9aaeae612362ae5746e26882c6239af89ea9e497cd` |
| `previous/2026-12-15-d0bf328/Daftar2-Setup-x64.exe` | 84,568,250 | `a04b50992f27feb668738e0617e7242947054b476222f83e6b9f62da7b8c8e70` |
| `previous/2026-12-15-d0bf328/RELEASE-MANIFEST-1.0.0-d0bf328.json` | 4,137 | `c23a6c2ade067033fcd36e0c866dd42fe8c7cb6bbad693f0697d48c314ef365b` |
| `previous/2026-12-15-d0bf328/RELEASE-MANIFEST-1.0.0-d0bf328.md` | 3,189 | `3a870a407b07730e2e6de801f57cdd4964575302b2b65e0279216dd43236ebd8` |

Verified pre-change backup: `backups/pressure-002-20261215-131524/` (`accepted-release-source-before.tar.gz` + `README.txt`, ~116 MB, gitignored).

## Verification

- `app.asar` SHA-256 `ca51d173a00e7084cddb33f660b6395ec1e90dc414d5e408ada31301c00124a9` — byte-identical in the macOS app, the Windows portable folder and the installer payload (333 files in the asar).
- `dist/` — 170/170 files byte-identical to a fresh `npm run build` of the release source; renderer bundle `dist/assets/index-CTJT5Sh6.js` SHA-256 `4fd08f9fbef269cefd264ff3a39411a7d090629d428743dc8ce148eb2e982b53`, 346,196 bytes.
- `app-auth/src/` — 31/31 files byte-identical to source in both packaged trees; packaged `app-auth/package.json` reports `1.0.1`.
- Desktop scripts (`main.cjs`, `preload.cjs`, `backend.cjs`, `test-backend.cjs`, `package.json`) byte-identical between the extracted asar and `app/desktop/`.
- `app-auth/src/db-sqlite.js` and the packaged copy hash-identical; version metadata consistent at `1.0.1` across the four package manifests, two lockfiles and `installer-win.nsi` (`APPVER`).
- `unzip -tq` clean on both portable zips; `Daftar2-Setup-x64.exe` is a valid NSIS archive whose `resources/app.asar` matches the rebuilt portable folder.

## Verification of packaged runtime (v1.0.1)

`pressure-test/results/packaged-smoke-2026-12-16T07-26-10-125Z.json`: **23/23 checks passed**, `ok: true`.
Packaged app under test: `/Users/tariqalagha/Documents/Craft Anything/Daftar-2/app/release/Daftar 2-darwin-x64/Daftar 2.app`. Covers: packaged Electron runtime (ELECTRON_RUN_AS_NODE): registration, login, invoice posting with lines, trial balance, single-writer DB ownership refusal of a second process, graceful shutdown/restart, persistence read back from SQLite.

## Certification

- **Phase C durability certification: PASS** — 65/65 checks, 0 failed (`pressure-test/results/phase-c-2026-12-15T12-07-34-830Z.json`).
- **Phase D pressure testing: PASS within verified scope** — baseline, ramp, tenant isolation, auth/rate limits, SIGKILL recovery, 6-minute soak and 60-minute sustained benchmark (7/7 verdict flags true, post-run reconciliation `ok: true`). Full detail: `CERTIFICATION-REPORT-1.0.1.md`.
- **macOS runtime: PASS** — packaged-runtime smoke test on the 1.0.1 build.
- **Windows runtime: PENDING** — requires physical Windows testing. Artifacts are content-verified, integrity-checked and hashed only.

## Known limitations

- Physical Windows runtime certification remains pending. Windows artifacts are content-verified and hashed only; they have not been launched on a Windows machine.
- Direct external SQLite access while Daftar owns the database is unsupported. The single-writer ownership guard covers Daftar processes only; opening the live database file with an external sqlite3 client can still interfere with WAL state.
- Trial-balance generation can exceed the existing request timeout under heavy load. The sustained benchmark's in-run trial balance for company 0 hit the 20 s client timeout; re-requesting the same database after the run with a 90 s timeout returned balanced reports for all 5 companies.
- Maximum-load ramp testing showed saturation at higher request rates. Ramp steps: 1 worker 78.4 rps, 2 / 84.3, 4 / 93.2, 8 / 91.9, 16 / 98.4, 32 / 93.4 (p95 565 ms, first degraded), 64 / 82.3 (p95 1,190 ms), 128 / 75.5 (p95 2,847 ms, first failing); 0 errors and 2,887/2,887 documents posted across all steps.

## Cleanup

- Temporary build/extraction scratch removed (`asar-101`, `nsis-101` scratch copies), packaged-smoke temp profiles deleted under `/var/folders/*/*/T/daftar-pkg-smoke-*`, no build or server processes left running.
- All certification evidence preserved: `pressure-test/results/*.json`, `pressure-test/results/*.log`, `pressure-test/CHECKPOINT-PRESSURE-002.md`, `app/release/SQLITE-CERTIFICATION.md`.

## Note

Pressure measurements in this release were taken on 2026-12-15 from the PRESSURE-002 working tree (base `65d0ae99`, dirty) which became commit `d53ce1a`; the binaries were built from release commit `4f056c6` with the identical `app-auth/src`, `app-auth/db` and desktop sources (verified by hash/cmp above). No benchmark was re-run for this release, as instructed.
