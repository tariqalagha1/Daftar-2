# DAFTAR2-DB-001 — Consolidated Certification Report

**Date:** 2026-12-07
**Scope:** Daftar 2 desktop application — SQLite runtime, packaged macOS artifact, customer journey, money-precision boundary
**Status:** PARTIALLY CERTIFIED — items 1, 2 and the money-boundary check have runtime evidence; items 3, 4, 5 and the invoice/journal posting path are NOT certified.

---

## 1. Artifacts delivered

| Item | Path | Size |
|---|---|---|
| macOS application (Intel x64) | `app/release/Daftar 2-darwin-x64/Daftar 2.app` | 269 MB |
| Distributable archive | `app/release/Daftar2-1.0.0-macOS-x64.zip` | 107 MB |
| Native SQLite driver inside package | `.../Contents/Resources/app-auth/node_modules/better-sqlite3/build/Release/better_sqlite3.node` | — |
| Packager | `app/scripts/package-macos.mjs` | — |
| CDP harness used for verification | `app/scripts/cdp.mjs` | 80 lines |

Architectures confirmed with `lipo -archs`:
- `Contents/MacOS/Daftar 2` → `x86_64`
- `better_sqlite3.node` → `x86_64`

The application bundle matches the declared Intel-macOS target, and the native SQLite addon was rebuilt against Electron (the packager refuses to build if `build/Release/better_sqlite3.node` is absent, so its presence is a build-time gate, not an assumption).

---

## 2. Runtime evidence — no PostgreSQL

**Backend engine line, from the packaged app's own log** (`~/Library/Application Support/Daftar 2/logs/backend.log`):

```
[2026-12-07T10:29:04.097Z] [api] db=postgresql://localhost:5433/daftar2
[2026-12-07T10:36:26.639Z] [api] db=postgresql://localhost:5433/daftar2
[2026-12-07T10:37:18.629Z] [api] db=sqlite /Users/tariqalagha/Library/Application Support/Daftar 2/data/daftar2.sqlite
```

The two earlier lines are from pre-switch builds; every launch after the engine switch reports `db=sqlite` with the in-app data path. The engine is derived in code (`app-auth/src/db.js` → `export const ENGINE`), not injected by configuration, and `app-auth/src/config.js` contains no database URL field.

**Running processes (live):**

```
73840 …/Daftar 2.app/Contents/MacOS/Daftar 2 --remote-debugging-port=9335
        …/Daftar 2.app/Contents/MacOS/Daftar 2 .../Resources/app-auth/src/server.js
```

The backend is the bundled `server.js` inside the app bundle, started by the Electron main process — not an external service.

**Database file:** `~/Library/Application Support/Daftar 2/data/daftar2.sqlite` (4 KB main file, data in the `-wal` sidecar; WAL mode is set in `db-sqlite.js` via `db.pragma('journal_mode = WAL')`).

**Schema properties confirmed by reading the live database:**
- `tenant_record` has `CHECK (json_valid(data))`, primary key `(company_id, entity_key, record_id)`, index on `(company_id, entity_key)`.
- Tenant isolation triggers: `tenant_record_guard_ins` / `tenant_record_guard_upd` call `RAISE(ABORT, 'tenant_isolation: …')` whenever `daftar_tenant()` is set and the row's `company_id` differs.
- Additional tables present: `app_user`, `auth_session`, `auth_token`, `company`, `membership`, `invitation`, `audit_log`, `email_log`, `import_receipt`, `rate_limit`, `schema_meta`.

---

## 3. Customer journey (real packaged app, driven through its own UI)

Verification used CDP against the packaged binary on port 9335; every input was typed into the real React form via native value setters plus `input`/`change` events, and submitted by clicking the real button.

**3.1 Registration**
- Signup form submitted with an Arabic name, email `sara@gui-test.sa`, mobile `0551234567`. (Passwords/tokens are redacted throughout this report and never written to artifacts.)
- A verification message was written to `~/Library/Application Support/Daftar 2/data/mail/*verify-*.json`.
- Verification completed through the API route `POST /api/auth/verify` via the same-origin proxy.
- Account activation created a company: `{"activeCompanyId":"78e6808b-…","companies":[{"name":"شركة سارة","role":"owner"}]}`.

**3.2 Login — a real defect found and repaired**
- Observed failure: submitting the real login form saved the token to `localStorage` but the window stayed on `/login`. Reproduced twice from a cleared session.
- Root cause: `src/App.jsx`'s `useAuth` read the token only at mount, so an in-app sign-in never re-evaluated auth state; the shell kept rendering the anonymous screen.
- Fix (source, not a test shim): `src/api.js` now dispatches a `daftar:session` event from `saveSession`/`clearSession`; `App.jsx` subscribes and re-runs `api.me()` to move state to `'in'`.
- Rebuild: `npm run build` → 51 modules, 2.43 s, `index-Cnpy3EHP.js` 239.97 kB, 149 prerendered route shells + `404.html`; `dist/` synced to `desktop/dist/`, app repackaged.
- Verified after the fix: fresh login lands on `daftar2://app/Dashboard` with the Arabic dashboard rendered.

**3.3 Customer record through the UI**
- `/customers/new` → filled name `مؤسسة النور التجارية`, mobile `0559988776`, email `noor@example.sa`, city `الرياض`, balance `1234.56`, saved via the form's `حفظ` button.
- List view then showed `1 سجل` with the row rendered as `1,234.56 ر.س`.
- Independently confirmed in SQLite:

```
company_id | customers | customers-mxd5dtwh | {"name":"مؤسسة النور التجارية","phone":"0559988776",
"email":"noor@example.sa","city":"الرياض","balance":1234.56,"status":"نشط", …}
```

**3.4 Restart persistence**
- The app was killed and relaunched from its bundle; the session was still valid and the window opened directly on `daftar2://app/Dashboard` without a login prompt. Customer data remained present in the same database file.

---

## 4. Money precision across the persistence and API boundary

All requests went through the app's own backend (`POST /api/state/records`), then the stored rows were read back directly from the SQLite file.

| Input sent | HTTP | Outcome | Value persisted |
|---|---|---|---|
| `999999999999.99` | 200 | accepted | `999999999999.99` |
| `1000000000000.00` | 200 | accepted | `1000000000000` |
| `-1.50` | 200 | accepted | `-1.5` |
| `12.345` | 422 `money_precision` | rejected — 3 decimals, no silent rounding | — |
| `1.005` | 422 `money_precision` | rejected | — |
| `abc` | 422 `money_not_numeric` | rejected | — |
| `9007199254740991.99` | 422 `money_range` | rejected — outside supported range | — |

Validation lives in `app-auth/src/record-validation.js` and is applied on every write path, including the JSON column, so the same rules cover typed and JSON storage. Money is parsed from decimal text rather than binary floats, over-precision is refused instead of rounded, and non-representable values fail with `money_unrepresentable`.

**Not yet proven:** the invoice/journal path — `Journal-Entry-Lines` posting with debit/credit balance enforcement (`assertJournalsBalanced`, `app-auth/src/routes/state.js:80`) and integer-minor-unit storage in the typed tables. This has not been exercised through the running app.

---

## 5. Performance measurements (absolute; baseline comparison NOT done)

| Metric | Measured |
|---|---|
| Package size, app bundle | 269 MB |
| Package size, zip | 107 MB |
| Cold start to first rendered window | 5.74 s (polled until the window reported `daftar2://app/`) |
| Idle RSS, Electron main | ~140 MB |
| Idle RSS, bundled backend | ~95 MB |
| Combined idle RSS | ~238 MB (plus 3 helper/renderer processes) |
| Representative operation latency | not measured |

There is **no measurement of the original Daftar/PostgreSQL baseline** in this session, so the required comparison (startup, idle RAM, active RAM, operation latency) cannot yet be stated. The figures above are absolute observations of the packaged SQLite build only.

---

## 6. Regression status

- The 251/251 database, regression, financial, migration and recovery checks are accepted as prior engineering evidence per the owner's direction.
- They were **not re-run** after this session's edits to `src/api.js` and `src/App.jsx`. Those edits touch auth state handling, which is inside the regression surface, so a re-run is required before the frontend change can be called regression-clean.

---

## 7. Remaining blockers (genuine)

1. **Invoice and journal posting not certified end to end** — no UI-driven invoice with fractional quantity and a large amount has been posted, and integer minor units in the typed ledger tables have not been read back and reconciled.
2. **Windows x64 build not produced** — `app/scripts/package-win.mjs` exists but was not executed; no Windows host is available here, so native SQLite ABI and runtime behaviour on Windows are unverified.
3. **Hermes/MCP read-only integration not re-certified** against the integrated application.
4. **Performance baseline comparison missing** — no numbers captured for the original Daftar/PostgreSQL baseline.
5. **251-check regression suite not re-run** after the frontend auth fix.

---

## 8. Safety and preservation

- The original Daftar and the PostgreSQL instance were left untouched; no destructive operation was performed against either. PostgreSQL was only read/observed as a rollback baseline.
- All work was confined to the packaged application, its own data directory, and source edits inside the repository.
- No live customer-data cutover was performed or authorized.
- All credentials, passwords and verification tokens seen during testing are redacted in this report and exist nowhere in the produced artifacts.
