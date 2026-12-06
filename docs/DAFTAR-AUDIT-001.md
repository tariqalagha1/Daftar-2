# DAFTAR-AUDIT-001 — Comprehensive Technical Assessment of Daftar 2

Date: 2026-12-06 · Target: `Daftar-2` @ commit `5a7afae` · Method: static inspection + live runtime probes + test execution. **No architectural change was implemented during this assessment.**

## 1. Inventory and code metrics

| Area | Size | Notes |
|---|---|---|
| Frontend `app/src` | 6,279 LOC (4,521 JSX/JS + CSS), 16 `.jsx` files | React 18 + Vite + react-router |
| Entity model `app/src/schema.js` | 916 LOC, 36 entities | field/validation metadata drives all forms and the API payload |
| Client store `app/src/store.js` | 226 LOC | localStorage cache + API sync |
| API client `app/src/api.js` | 155 LOC | bearer-token fetch wrapper |
| API `app-auth/src` | 2,393 LOC, 10 files | routes (`auth`, `companies`, `state`), sessions, mail, permissions |
| SQL schema | 11 tables, 9 indexes, 185 lines | PostgreSQL |
| Desktop shell | 297 LOC (`main.cjs` + `preload.cjs`) | Electron, custom `app://` protocol |
| E2E suite | 286 LOC | 49 assertions, black-box over HTTP |
| Built bundle | 1.2 MB `dist`, 150 prerendered route shells | largest asset 239 KB (≈77 KB gzip) |
| Dependencies | frontend 2 prod / 2 dev; API 3 prod / 0 dev | very small surface |

No `.github/` workflows, no ESLint config, no TypeScript, no CI gate.

## 2. Architecture as found

```
React SPA (16 pages, 150 prerendered routes)
  └── store.js  ── localStorage cache (daftar2:state:) + optimistic writes
        └── api.js ── HTTP bearer token
              └── app-auth (Node, port 8788)
                    ├── auth: scrypt(N=16384…) + per-password salt, constant-time compare
                    ├── sessions: opaque bearer tokens in auth_session
                    ├── tenancy: membership(role) gate on every company route
                    └── PostgreSQL 5433/daftar2
Electron shell: contextIsolation=true, nodeIntegration=false, sandbox=true, app:// protocol
```

Strength: the security spine is sound — scrypt with constant-time verification, server-side sessions with revocation, rate-limited logins, don't-leak-existence password recovery, single-use tokens, tenant checks that survive same-id cross-tenant writes (all proven by the e2e suite).

## 3. Data layer — the main structural finding

Business data is **not** modelled relationally. Every entity (invoice, customer, journal line …) is a JSON document in one generic table:

```sql
tenant_record(company_id uuid, entity_key text, record_id text, data jsonb,
              legacy_id text, deleted_at timestamptz, …)
  PRIMARY KEY (company_id, entity_key, record_id)
```

and `GET /api/state` loads **every non-deleted row for the company** (`SELECT … WHERE company_id = $1 … ORDER BY entity_key, created_at`), then the client sorts/filters in memory into `daftar2:state:` localStorage.

Implications measured:
- **No per-entity constraints, FKs between business records, or typed columns** — referential integrity lives only in `schema.js` + UI validation; a bad write through the API is only limited by the entity validator.
- **No `jsonb` GIN index** — the 9 indexes cover auth/tenant columns only; any server-side filtering of business fields is a sequential scan.
- **Read amplification**: whole-company state per sync. Harmless at `TOTAL_RECORDS 11` (synthetic data), linear cost growth at thousands of records on a modest laptop.
- **Schema flexibility is real** — 36 entities with zero DDL churn. That is the trade the original design made, and it is worth keeping in mind before "normalizing everything".

## 4. API surface and security posture

- 25+ route handlers across `routes/auth.js`, `routes/companies.js`, `routes/state.js`; `/api/health`, `/api/meta` public, everything else 401 without a bearer token (verified).
- CSRF exposure effectively nil (token in header), but the token is persisted in **`localStorage`** (`app/src/api.js:50-56`) → any XSS becomes full session theft. No CSP is declared in `index.html` or on the Electron protocol handler.
- Mail goes to a filesystem **outbox** by default (`smtp.provider: "outbox"`), so password-reset/verification mail is not deliverable until SMTP is configured — expected for a dev baseline, a launch blocker for production.
- `npm audit --omit=dev`: frontend **0** vulnerabilities; API **1 high** — `nodemailer` (advisory range fixed in 7.0.7+); it is only exercised when a real SMTP transport is configured.
- Secrets handled correctly: `app-auth/.env` is present locally, `.env.example` is the template, `.env` is git-ignored and absent from both the backup and the repository.

## 5. Frontend

- 16 pages / 150 prerendered shells, bilingual AR/EN, RTL layout, brand injected from `/api/meta`.
- Business logic concentrated in three large files: `schema.js` 916, `Signup.jsx` 344, `Settings.jsx` 315, `Layout.jsx` 277 — the rest are thin pages. This is a healthy shape for a prototype but `schema.js` will become the bottleneck for validation, migration and test strategy.
- No frontend tests, no lint, no type checking: regressions in the 36 entity forms are only caught end-to-end by hand.

## 6. Desktop shell

- 280-line `main.cjs` + 17-line `preload.cjs`, custom `app://` protocol serving `desktop/dist`, single-instance lock, macOS menu, external-link guard. `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false` — correct posture.
- Running unbundled, the macOS menu shows "Electron" rather than "Daftar 2" (packaging/`electron-builder` step not part of this baseline). Cosmetic, not functional.
- Update path: none (no auto-update channel). Acceptable while unsigned/unnotarized.

## 7. Quality gates observed

| Gate | State |
|---|---|
| API e2e | **49 passed / 0 failed** (`npm test`, real run against 8788) |
| Entity coverage test | PASS — *"every existing business entity is exposed (36, matches desktop schema.js)"* |
| Tenant isolation tests | PASS — cross-tenant read blocked, same-id write cannot overwrite |
| Frontend tests / types / lint | none |
| CI | none |
| Backup | tarball + per-file hashes + restore drill (`RESTORE_VERIFIED=YES`) |
| Database backup | **no automated `pg_dump`** for `daftar2` yet |
| Dependency audit | 1 high (`nodemailer`), otherwise clean |

## 8. Findings, ranked

| # | Severity | Finding | Evidence |
|---|---|---|---|
| F1 | High (production) | Session bearer token persisted in `localStorage`; no CSP → XSS = token theft | `app/src/api.js:50-56`; no `Content-Security-Policy` in `index.html`/`main.cjs` |
| F2 | High (deploy) | Mail is outbox-only; password reset / invites undeliverable until SMTP set | `/api/meta` → `smtp.provider: "outbox"` |
| F3 | Medium | All business records are `jsonb` blobs; no integrity constraints, no business-field indexes, whole-company state read per sync | `schema.sql` `tenant_record`; `routes/state.js:76` |
| F4 | Medium | No frontend tests or lint; 36 entity forms unguarded | repo has no test/lint config |
| F5 | Medium | 1 high advisory in `nodemailer` | `npm audit` |
| F6 | Low | No CI pipeline; regressions rely on manual runs | no `.github/` |
| F7 | Low | No automated database backup for `daftar2` | no dump script/cron |
| F8 | Low | Menu bar shows "Electron" until properly packaged | live window inspection |

Nothing found at critical level: authentication, session revocation, password hashing, tenant isolation and rate limiting all behaved correctly under test.

## 9. Architecture decision inputs (evidence only — no decision taken)

**SQLite (approved direction).** Feasible: the schema uses `uuid`, `timestamptz`, `jsonb`, `ILIKE`-style lower-indexes — all expressible in SQLite (`TEXT` UUIDs, ISO-8601 TEXT, JSON1 functions, `COLLATE NOCASE`). The generic `tenant_record` design actually *helps*: no 36-table migration is required, only 11 system tables. Cost centres: (a) `SELECT count(*)::int` and `now()` casts need rewriting; (b) single-writer concurrency (WAL + `busy_timeout`) replaces MVCC — fine for one desktop user, the intended deployment; (c) no server-side `jsonb` operators → keep the current "filter in JS" model, or add generated columns for hot fields. Estimated scope: schema translation (11 tables, 9 indexes) + query rewrites in `state.js`/`companies.js` + connection layer swap in `db.js`. No application-architecture change is implied by SQLite itself.

**Rust.** No evidence in this audit justifies a rewrite: the API is 2,393 LOC, has 49 passing behavioural tests and no measured performance problem at realistic scale. Any Rust work would cost the security spine (scrypt/session code already correct) without a demonstrated bottleneck.

**Tauri.** Would shrink the shell (297 LOC Electron → similar LOC Tauri) and the bundle, but the shell is not a pain point; the real portability issue is *serving the API* — today the desktop app needs a local Node server on 8788. Tauri would still need that sidecar (or an embedded Rust/SQLite core), which is precisely the undecided SQLite+Rust question. Recommendation order that follows from the evidence: SQLite port first (smallest, approved), then measure, then decide whether the Node sidecar stays.

## 10. Recommended next steps (not started)

1. Move the session token out of `localStorage` and add a strict CSP (F1).
2. Configure SMTP, or gate password-reset behind an admin-assisted flow until then (F2).
3. Add `pg_dump`-based daily backup for `daftar2` + a restore drill script (F7).
4. Add ESLint + a handful of Vitest tests around `schema.js` (F4), then a minimal CI job running `npm test` (F6).
5. Upgrade `nodemailer` (F5).
6. Plan the SQLite port as an isolated branch of `app-auth` behind the same 49-test suite (F3/§9) — the e2e suite is the acceptance gate.

## 11. Unknowns / blockers

- **SMTP credentials** — not available; mail parity beyond the outbox cannot be verified.
- **Production data volume** — the original Daftar DB holds 11 users; record counts at real scale are unknown, so F3's cost is projected, not measured, beyond synthetic data.
- **Packaging/signing identity** — no signing certificate in scope; the desktop artifact is intentionally unpackaged in this baseline.
