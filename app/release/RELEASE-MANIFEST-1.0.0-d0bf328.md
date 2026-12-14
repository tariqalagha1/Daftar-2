# Daftar 2 — Release Manifest 1.0.0

Source commit: `d0bf328b1c2643f12e0a7512e8f9fdfd90562c00` — fix(signup): unshadow COPY.company so the review plan shows the company label  
Commit date: 2026-12-13 13:28:40 +0300  
Working tree: clean  
Generated: 2026-12-13 14:19:40 +0300

## Distribution artifacts

| File | Size (bytes) | SHA-256 | Built | Status |
|---|---|---|---|---|
| `Daftar2-1.0.0-macOS-x64.zip` | 117,336,287 | `71b51d2a3605f1dc3ddb62ebb60f2ba61f9d017fe0c870759945cc905b8cc9ab` | 2026-12-13 13:13 | current — verified contains d0bf328 |
| `Daftar2-1.0.0-windows-x64.zip` | 123,850,784 | `c19d2e6a2833e990ac48cf9aaeae612362ae5746e26882c6239af89ea9e497cd` | 2026-12-13 13:59 | current — rebuilt 13:59 (was stale) |
| `Daftar2-Setup-x64.exe` | 84,568,250 | `a04b50992f27feb668738e0617e7242947054b476222f83e6b9f62da7b8c8e70` | 2026-12-13 14:17 | current — rebuilt 14:17 (was stale) |

## Rollback baselines (preserved)

| File | Size (bytes) | SHA-256 | Date |
|---|---|---|---|
| `previous/2026-12-13-prev/Daftar2-1.0.0-macOS-x64.zip` | 117,336,287 | `71b51d2a3605f1dc3ddb62ebb60f2ba61f9d017fe0c870759945cc905b8cc9ab` | 2026-12-13 |
| `previous/2026-12-13-prev/Daftar2-1.0.0-windows-x64.zip` | 123,826,953 | `d8ea2c9502e5b2ddb1ad1fa73d2fe662a257863ce3e69ec150e6b557ea313200` | 2026-12-13 |
| `previous/Daftar2-Setup-x64.exe` | 84,604,990 | `07f633cbb3e34f9c0866874bb91234053d4fd03aacfaea09472121c89ffb166a` | 2026-12-13 |
| `previous/Daftar2-1.0.0-windows-x64.zip` | 123,826,953 | `d8ea2c9502e5b2ddb1ad1fa73d2fe662a257863ce3e69ec150e6b557ea313200` | 2026-12-13 |
| `previous/2026-12-10-prev/Daftar2-1.0.0-macOS-x64.zip` | 112,136,780 | `4b507db8a6571f7f857309595923b4c704d1bbdca73031c2cbbcd7067e9ac15c` | 2026-12-09 |
| `previous/2026-12-10-prev/Daftar2-1.0.0-windows-x64.zip` | 118,589,629 | `664fe2edf28ee04e6edaef09b781f16d669dfb33fea454bce5b6e993a52d6540` | 2026-12-08 |

## Verification

- app.asar is byte-identical across all three artifacts (178 entries each).
- `dist/` — 170/170 files byte-identical to a fresh `npm run build` of `d0bf328` in every artifact.
- Renderer bundle `dist/assets/index-CTJT5Sh6.js` SHA-256 `4fd08f9f…b53`, 346,196 bytes.
- `app-auth/src/` — 31/31 files byte-identical to source in every artifact.
- Desktop scripts (`main.cjs`, `preload.cjs`, `backend.cjs`, `test-backend.cjs`, `desktop/package.json`) byte-identical.
- `unzip -t` clean on both zips; installer is a valid NSIS-3 Unicode archive whose `resources/app.asar` matches the rebuilt portable folder.

## Certification

- **macOS runtime: PASS** — DAFTAR2-AUTH-002 GUI acceptance approved. Evidence: `~/Desktop/daftar-auth002-evidence/`.
- **Windows runtime: PENDING** — requires physical Windows testing. Artifacts are content-verified only.

## Cleanup

- Temporary recovery-code files deleted after confirming the test account (`nour`) exists only in the isolated profile.
- No Daftar 2, node or makensis processes running; port 9333 free.

## Note

The pre-rebuild Windows zip and installer could not be kept byte-exact because the build tools rewrote those exact paths in place; rollback for Windows rests on the preserved 12:47 baseline under `previous/`.
