# DAFTAR2-M01 — persistent checkpoint index

Mission: deliver the complete, usable, secure and AI-ready Daftar 2 desktop
application on top of the certified DAFTAR2-FUNC-001 engine baseline.

Host: Intel macOS 15.7.3 (x64). Stack locked: JavaScript / React / Node.js /
Electron / SQLite (Architecture C) / better-sqlite3. Original Daftar and the
PostgreSQL rollback baseline are preserved untouched.

## Certified baseline (must not regress)

| Suite (`cd app-auth && node test/<s>.mjs`) | Assertions | Status |
|---|---|---|
| e2e | 49 | PASS |
| functional | 35 | PASS |
| inventory | 27 | PASS |
| fields-190 | 58 | PASS |
| json-money | 29 | PASS |
| concurrency | 29 | PASS |
| backup-restore | 28 | PASS |
| reports-reconcile | 50 | PASS |
| **Total** | **305** | **0 failures** |

Packaged-backend assertions: 21/21 (see `docs/FUNC-001-FINAL-REPORT.md`).

## Workstream state

| WS | Scope | State |
|---|---|---|
| A | Financial reporting interface (10 statements) | **DONE** — see `A-reports-interface.md` |
| B | Complete business GUI, packaged-app verification | **DONE** (M01-02) — packaged backend 21/21, GUI harness 8/8 |
| C | Authentication, security, email pipeline | **DONE** (M01-02) — dev-mailbox verified; production SMTP blocked |
| D | Administration | **DONE** (M01-02) — users, roles, sessions, account deactivation |
| E | Communication (templates, notifications) | **DONE** (M01-02) — template-scoped verification mail |
| F | Data protection UI over certified backup engine | **DONE** (M01-03 @ `b96d0f3`) — 66/66 + 21/21 + 8/8 |
| G | UX: bilingual/RTL, a11y, dashboard, search | **DONE** @ `6dde7e4` — dashboard PASS, 8/8 search, a11y 0 critical/0 serious, 8/8 UI |
| H | AI / MCP read-only certification | **DONE** — `app-auth/mcp`, `npm run verify:mcp` 20/20, lab 13/13, negative control 16/4, see `H-ai-mcp-readonly.md` |
| I | Performance and reliability measurement | not started |
| J | Final delivery, artifacts, consolidated report | not started |

## External blockers (recorded, not worked around)

1. **Production transactional email — BLOCKED.** No verified production SMTP /
   provider credentials are available. Integration and isolated development
   verification proceed against the local outbox. No credential value is ever
   stored in this repository or in any report.
2. **Windows x64 runtime verification — BLOCKED.** No Windows host available.
   The Windows artifact can be produced (electron-builder cross-target) but its
   runtime acceptance cannot be executed here.

## Execution rules learned

- Every test harness binds a port; fixed ports 8791–8801 caused false
  "harness: fetch failed" results when two runs overlapped. `app-auth/test/_ports.mjs`
  now allocates a free port dynamically and takes a per-suite single-run lock.
  Never run the suite loop twice concurrently.
- `app-auth/data/` holds test databases, outbox and lock files — excluded from
  release artifacts.
