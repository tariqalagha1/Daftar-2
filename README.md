# Daftar 2 — دفتر ٢

Arabic-first, bilingual (Arabic / English) offline accounting desktop app for small businesses — customers, suppliers, products and stock, sales, purchases, double-entry accounting, HR and payroll, payments, reports, and multi-user local auth. Runs fully offline on Electron + SQLite.

- **Version:** 1.0.0
- **Certified source commit:** `d0bf328` (this tree adds docs, manual and release notes only)
- **Platforms:** macOS x64 (runtime **PASS**), Windows x64 (artifacts built and byte-verified, runtime **PENDING physical hardware**)

## Downloads

The installable builds are attached to the [v1.0.0 release](../../releases/tag/v1.0.0) (binaries are kept out of git history — two of them exceed GitHub's 100 MB file limit):

| File | Platform | Size |
|---|---|---|
| `Daftar2-1.0.0-macOS-x64.zip` | macOS x64 | 117 MB |
| `Daftar2-1.0.0-windows-x64.zip` | Windows x64 portable | 124 MB |
| `Daftar2-Setup-x64.exe` | Windows x64 installer | 85 MB |

Hashes, sizes and certification status are recorded in `app/release/RELEASE-MANIFEST-1.0.0-d0bf328.md` (and `.json`).

## User manual

`docs/manual/` — bilingual, print-ready manual (21 chapters + appendix of every screen and its fields):

- `daftar2-manual-ar.pdf` / `.html` — Arabic
- `daftar2-manual-en.pdf` / `.html` — English
- `index.html` — landing page linking both
- `src/` — the generator (`make.py`, `content_ar.py`, `content_en.py`); the appendix is generated from `app/src/schema.js`

## Repository layout

| Path | Contents |
|---|---|
| `app/` | React + Vite renderer, Electron desktop shell (`app/desktop`), packaging scripts (`app/scripts`), schema (`app/src/schema.js`) |
| `app-auth/` | Local auth / SQLite service: routes, services, migrations (`app-auth/db`), tests, benchmarks, reports |
| `docs/` | Mission reports, evidence screenshots (`docs/evidence/auth002`), user manual (`docs/manual`) |
| `app/release/` | Release manifest and install notes (binaries are in the GitHub release, not in git) |
| `scripts/`, `reference/`, `src/` | Build helpers and reference material |

## Build (developer notes)

```bash
cd app
npm install          # renderer deps
npm run build        # vite build + prerender
npm run app          # launch the desktop app from source
npm run build:win    # package Windows portable build
```

macOS packaging and the Windows installer are driven by `app/scripts/package-macos.mjs` / `app/scripts/package-installer.mjs`.

## Documentation in this repo

- `docs/manual/` — User manual (AR/EN)
- `docs/evidence/auth002/` — AUTH-002 acceptance screenshots used in the manual
- `docs/DAFTAR-AUDIT-001.md`, `docs/DAFTAR2-INIT-001-REPORT.md`, `docs/FUNC-001-FINAL-REPORT.md` — audit and verification reports
- `docs/missions/` — mission records
- `DAFTAR2-DB-001-FINAL-REPORT.md`, `SQLITE-CERTIFICATION.md` — database certification
