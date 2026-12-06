# DAFTAR2-INIT-001 — Independent Project Initialization Report

Date: 2026-12-06 · Owner: Tariq Alagha · Status: **COMPLETE (initialization + audit); no architectural change implemented**

## 1. Project paths

| Item | Path |
|---|---|
| Original Daftar (untouched, source of truth) | `/Users/tariqalagha/Documents/Craft Anything/app-fatoorah-sa-2` |
| New independent project **Daftar 2** | `/Users/tariqalagha/Documents/Craft Anything/Daftar-2` |
| Backup set | `/Users/tariqalagha/Daftar-Backups/DAFTAR2-INIT-001/` |
| Backup script | `/Users/tariqalagha/Documents/Craft Anything/daftar2-backup.sh` |
| Synthetic data seeder | `Daftar-2/scripts/seed-synthetic.mjs` |
| Audit report | `Daftar-2/docs/DAFTAR-AUDIT-001.md` |

Original layout inspected: `app/` (React + Vite frontend, 16 pages, `src/schema.js` entity model), `app/` `desktop/` (Electron shell), `app-auth/` (Node API — Express-style routes, `pg` access, `db/schema.sql`, `test/e2e.mjs`).

## 2. Backup — created and verified restorable

- Tarball: `daftar-source-20261206-130444.tar.gz`, 7,470,582 bytes, **289 files**
- SHA-256: `309701e332a371d3b8c3e60ea1af54ac4bd0df4a340af606d4573d26188a90a4`
- Manifest verification of the *live original* against the recorded per-file hashes: **289 / 289 OK, 0 mismatches** → the original has not changed since the snapshot was taken.
- Restore drill: extraction into `stage-*/` was re-hashed (`restored-sha256-*.txt`) and diffed against `source-sha256-*.txt` → `RESTORE_VERIFIED=YES`.
- Excluded from the archive (regenerable or secret, declared in the README): `node_modules/`, `release/`, `dist/`, `desktop/dist/`, `app-auth/data/outbox/`, `app-auth/.env`, `*.log`, `.DS_Store`.
- Restore procedure is written into `BACKUP-README-20261206-130444.txt` (`tar xzf … && npm ci && cp .env.example .env`).

## 3. Git baseline (independent repository)

- Repository root: `Daftar-2/` — `git init -b main`
- Baseline commit: `5a7afae8caba4d0af159443dd9fce7d45e8f9dea` — "Daftar 2 baseline: independent sibling of Daftar (app + app-auth), isolated identifiers, synthetic seed script"
- Tracked files: 72 · `.git` size 812 KB · **no `.env` tracked**, no `node_modules/`, no `dist/`, no `data/`
- `.gitignore` additionally excludes tooling/session artifacts copied from the original working folder (`investigation.cany`, `capture/`, `checks/`, `inbox/`, `attachments/`, `craft.json`, `feed.json`, `transcript.json`, `usage.json`, `build-activity.log`).

## 4. Original preserved — evidence

- Not a Git repo (checked), so integrity is proven by hash: 289/289 files still match the pre-copy manifest (section 2).
- All Daftar 2 edits were written inside `Daftar-2/` only.
- Original API still healthy on its own port: `GET http://127.0.0.1:8787/api/health` → `{"ok":true,"db":"ok","users":11}` — original business records untouched.

## 5. Isolation applied (exact differences vs original)

Source diff `diff -rq` between the two trees returns **only** isolation edits:

| File | Change |
|---|---|
| `app-auth/src/config.js`, `app-auth/scripts/migrate.mjs` | port `8788`, database `postgresql://localhost:5433/daftar2` |
| `app-auth/src/mail.js` | `X-Daftar-App: daftar2` |
| `app/desktop/package.json` | name `daftar2-desktop`, productName `Daftar 2` |
| `app/desktop/main.cjs` | window title `دفتر ٢ \| Daftar 2`, fallback page `Daftar 2`, separate userData dir |
| `app/desktop/preload.cjs` | bridge `window.daftar2Auth`, CLI prefix `--daftar2-api=` |
| `app/src/api.js` | storage keys `daftar2:auth:token` / `daftar2:auth:me` / `daftar2:auth:api` |
| `app/src/store.js` | cache prefix `daftar2:state:` |
| `app/src/App.jsx`, `app/index.html` | brand `Daftar 2` / `دفتر ٢` |

Runtime separation: API 8788 (original 8787), PostgreSQL database `daftar2` (original `daftar`), Electron userData `/Users/tariqalagha/Library/Application Support/Daftar 2` (original `…/Daftar`), localStorage namespace `daftar2:*`, build output inside `Daftar-2/app/dist`.

## 6. Runtime evidence

| Check | Result |
|---|---|
| Daftar 2 API health | `GET http://127.0.0.1:8788/api/health` → `{"ok":true,"service":"daftar-auth","db":"ok","smtp":"outbox"}` |
| Database | PostgreSQL 19.0 (Postgres.app), database `daftar2`, 11 tables, migrations applied |
| Synthetic data | `node scripts/seed-synthetic.mjs` → `TOTAL_RECORDS 11` (2 invoices, 2 products, 2 customers, 3 accounts, 2 journal-entry lines) for company `SYNTHETIC Trading Co` |
| Frontend build | `npm run build` (Vite) succeeded; `dist` copied to `app/desktop/dist` |
| Desktop launch | `electron desktop` running; AX window title read back via System Events = **"دفتر ٢ \| Daftar 2"** |
| Brand in bundle | `دفتر ٢` present in built JS bundle and `index.html` |

## 7. Functional parity vs original

| Parity check | Original | Daftar 2 | Verdict |
|---|---|---|---|
| `/api/health`, `/api/meta` | 200 / 200 | 200 / 200 | identical contract |
| `/api/auth/me`, `/api/state` (unauthenticated) | 401 / 401 | 401 / 401 | identical |
| unknown route `/api/nope` | 404 | 404 | identical |
| `GET /api/meta` body | brand `Daftar` / `دفتر`, url 8787 | brand `Daftar 2` / `دفتر ٢`, url 8788 | **only** brand/url differ (intended) |
| Prerendered route shells | 150 `index.html` | 150 `index.html` | identical route surface |
| Auth/tenant e2e suite | — | `npm test` → **49 passed, 0 failed** | behaviour verified on Daftar 2 |
| Whole-company entity coverage | — | `every existing business entity is exposed (36, matches desktop schema.js)` PASS | schema parity confirmed |
| Source tree | — | diff = isolation edits only (section 5) | no feature drift |

Parity conclusion: Daftar 2 is behaviourally the same application as Daftar, differing only in identity, storage namespace, port and database.

## 8. Genuine blockers

None. Two open decisions (deliberately not actioned): the SQLite direction and the Rust/Tauri question — see `DAFTAR-AUDIT-001.md` §9.
