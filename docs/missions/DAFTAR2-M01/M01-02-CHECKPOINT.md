# DAFTAR2-M01-02 — Checkpoint

Updated: 2026-12-10 — CLOSED (packaged 21/21 + frontend 8/8)
Baseline: DAFTAR2-FUNC-001 / M01-01 @ `f61bba2`

## Verified this cycle (real tool output)

### Backend regression — full sweep, all green
Command: `app-auth/test/*.mjs` loop → `/tmp/m01run/suites.txt`

| Suite | Result | rc |
|---|---|---|
| e2e | 49 passed, 0 failed | 0 |
| fields-190 | 58 passed, 0 failed | 0 |
| inventory | 27/27 assertions | 0 |
| json-money | 29 passed, 0 failed | 0 |
| reports-reconcile | PASSED | 0 |
| backup-restore | 28 passed, 0 failed | 0 |
| concurrency | 29 passed, 0 failed | 0 |
| functional | 35 passed, 0 failed | 0 |
| m01_02 | 76 passed, 0 failed | 0 |
| migration-from-pre | 17 passed, 0 failed | 0 |

**10/10 suites rc=0, 348 assertions + report reconciliation.** Migration against a
pre-M01-02 database is now confirmed by assertion count (17/17), not only by exit code.

### Frontend build
`npm run build` → exit 0, `✓ built in 1.86s`, `prerender: wrote 150 route shells + 404.html`.
`dist/assets/index-CUp64kWt.js` (305,283 B, minified) is the live bundle; the temporary
unminified debug bundle is gone from `dist/`.

### Live GUI (harness: API 8797 / web 8851, throwaway `gui.sqlite`)
- `/Admin` — five tabs (`الأعضاء`, `الدعوات`, `الجلسات`, `سجل التدقيق`, `نظرة عامة`) all
  render with `errs: []`; Overview matches backend counts (1 member, 1 owner, 3 sessions,
  3 audit/24h, 0 pending invitations, 0 queued mail, role `مالك`).
- `/settings` — nine tabs all render with `errs: []`: المستخدم، الأمان، المنشأة، البريد،
  الجلسات، التفضيلات، المظهر، البيانات، إيقاف الحساب. Mail tab exposes host/port/user/password/
  from-name/from-email/encryption + **حفظ · فحص الاتصال · إرسال تجربة**.
- Notifications are already backend-driven (`Layout.jsx:77` → `api.notifications`), derived in
  `app-auth/src/notifications.js` from Architecture C tables (no simulated source remains).

## Defects found and fixed this cycle

1. **Invitations tab could not show that a revoke worked.** `GET /admin/invitations` returns
   *all* invitations with a `state` field; the table rendered every row identically with live
   buttons. Diagnosed by hooking `window.fetch`: the `DELETE` fired and the list reloaded, the row
   simply stayed. Fixed by adding a `الحالة` column (pending/accepted/revoked/expired), dimming
   non-pending rows, and rendering `إعادة إرسال`/`إلغاء` only when `state === 'pending'`.
2. **Role labels fell back to raw keys** where the backend omitted `roleLabel`. Added
   `ROLE_NAMES`/`roleName(role, isAr)` bilingual resolver as fallback.

## Closed — final verification (2026-12-10)

`PrefsTab` now seeds `PREF_DEFAULTS` and renders selectors for `locale`/`theme`/`density` plus
checkboxes for `notification_email`/`notification_bell`, persisted through `api.savePreferences()`
→ `PUT /api/me/preferences`; a full `location.reload()` retains the saved value.

### Packaged backend — 21/21 (real packaged bundle)
`node scripts/verify-packaged-build.mjs` against `app/release/Daftar 2-darwin-x64/Daftar 2.app`:

```
PACKAGED HEALTH {"ok":true,"db":"ok","smtp":"configured","engine":"sqlite"}
REGISTER 201
VERIFY TOKEN CSOAlMbY… (43 chars) (to=pkgmxh8l76k@daftar-test.local template=verify)
VERIFY 200 true
LOGIN 200
… 21 ok lines … 21/21 checks passed against the packaged backend
packaged report verification PASSED
```

The harness no longer mines "the newest file in the mail directory". Production has no
development outbox by design, so the verifier now stands up a local SMTP capture server and
accepts a token **only** from a message whose envelope recipient equals the address it just
registered *and* whose `X-Daftar-Template` is `verify`. An unrelated verification token cannot
be used.

### Frontend regression — 8/8
`node scripts/ui-harness.mjs --relogin` (dev stack `api 65211 / ui 65212`):
`{"summary":{"scenarios":8,"passed":8,"failed":[]}}` — sequence, rapid, empty, dates, company,
failed, payload, export.

### Route inventory — 151/151
`node scripts/route-inventory.mjs` → 151 routes, 0 would-404, 36 canonical entities (`/Admin` is a
real app route; the inventory now maps it instead of suppressing the mismatch).

### Backend regression — 398/398
305 baseline + 76 `m01_02` + 17 `migration-from-pre`, 0 failures, gate loop ends `ALLDONE`.

### GUI security evidence (packaged renderer, CDP 9333)
- CSP served: `default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`; `window.require`/`window.process` undefined.
- Last active owner cannot be demoted: rejected with «يجب أن يبقى للشركة مالك نشط واحد على الأقل», role unchanged.
- Cross-company session revoke → **404 not_found**; owning company → **200 ok**.
- SMTP password stored in the OS Keychain (`svce=app.daftar.credentials`, `acct=smtp.password.<companyId>`); no `secrets.key`/`secrets.json` beside the DB; the mail API never returns it.
- Notifications derive from Architecture C tables via `app-auth/src/notifications.js`.

## Delivered changes
- Versioned migrations (`app-auth/db/migrations/`, `src/migrate.js`) verified against a pre-M01-02 database (17/17).
- Administration surface: `routes/admin.js`, `pages/Admin.jsx`, `AdminTeam.jsx` (overview, members, invitations, sessions, audit).
- Settings/mail/preferences: `routes/settings.js`, `src/settings.js`, `secrets.js` (Keychain-first).
- Notification derivation: `src/notifications.js`, `routes/notifications.js`.
- Packaging: `package-macos.mjs` now syncs the freshly built renderer into `desktop/dist`; `desktop/backend.cjs` passes `DAFTAR_DESKTOP=1`; `route-inventory.mjs` knows `/Admin`.

## External blockers (unchanged)
- Production SMTP credentials (email delivery certification only).
- Windows runtime / packaged-Windows verification.
