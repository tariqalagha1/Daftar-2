# DAFTAR2-M01-03 — Backup & Restore Administration — Checkpoint

Updated: 2026-12-10 — CLOSED (backend 66/66, packaged 21/21, frontend 8/8, GUI verified)
Baseline: DAFTAR2-FUNC-001 / M01-01 @ `f61bba2`, M01-02 @ `c4a83cc`

## What shipped

Snapshot engine = whole-file copy of the live SQLite database, so **one snapshot covers every
business on the installation**. The UI says so explicitly (`تعمل على مستوى التثبيت`) rather than
implying a per-company backup.

- `app-auth/src/routes/backup.js` — mounted under `/api` by `server.js`; endpoints:
  `GET/POST /companies/:cid/backups`, `POST .../backups/verify`, `GET .../backups/:name/download`,
  `DELETE .../backups/:name`, `POST .../backups/restore`, `GET .../backups/schedule/state`,
  `PUT .../backups/schedule`, `POST .../backups/schedule/run`.
- `app-auth/src/backupSchedule.js` — in-process scheduler, armed only when `ENGINE === 'sqlite'`
  and `DAFTAR_BACKUP_SCHEDULER !== '0'`, checking every 30 minutes (desktop app has no supervisor).
- `app-auth/src/db-sqlite.js` — new `pool.reset()` closes every pooled handle so post-restore
  requests open the *restored* inode instead of writing into the renamed pre-restore file.
- `app-auth/src/backup-sqlite.js` — `backupNow(reason, { keep })` so retention is per-call.
- `app-auth/src/permissions.js` — `backup.read/create/restore/delete`; owners get
  `backup.read` + `backup.create`, admins get all four. Restore/delete stay admin-only.
- `app/src/pages/BackupTab.jsx` — data-protection panel inside Settings → البيانات: snapshot table
  (name, date, size, intact/damaged badge + reason), verify / download / restore / delete per row,
  create-now, retention + interval controls, run-now.
- `app/src/api.js` — client methods for every endpoint above plus `deactivateAccount()`.

## Data-integrity decisions

1. **A restore must not erase its own audit trail.** The handler takes a `pre-restore` safety
   snapshot, writes `backup.restore.start`, captures the last 1000 `audit_log` rows, swaps the file,
   then replays every row with `id > restoredMax && id <= tailMax`, preserving ids and skipping
   duplicates. `audit_log` has no `created_at` column — the timestamp column is `at`.
2. **Restore is destructive and confirmation-gated**: password + literal `confirm: 'RESTORE'`,
   60 s client timeout.
3. **Name guard** `/^daftar-[A-Za-z0-9._-]+\.sqlite$/` plus a dirname check; the live database
   cannot be deleted through the snapshot API, and a `../` traversal returns 400 without leaking a
   `SQLite format 3` header.
4. Guard helpers are called as `throw bad(...)` — a bare call did not abort and fell through to a
   404 (`backup_not_found`) instead of the intended 400 (`invalid_name`).

## Verified this cycle (real tool output)

### M01-03 acceptance suite — 66/66
```
$ cd app-auth && node test/m01_03.mjs
...
PASS  backup actions reached the audit log

66 passed, 0 failed
```
Run after the `live: { path, bytes }` overview-contract change, so the report/live-size path is
covered by assertion rather than inspection. Audit assertion requires all seven actions:
`backup.create`, `backup.verify`, `backup.download`, `backup.restore.start`, `backup.restore.done`,
`backup.delete`, `backup.schedule`.

### Packaged backend — 21/21
```
$ node scripts/verify-packaged-build.mjs
REGISTER 201
VERIFY TOKEN 8hxRroJt… (43 chars) (to=pkgmxh9mrjq@daftar-test.local template=verify)
VERIFY 200 true
...
21/21 checks passed against the packaged backend
packaged report verification PASSED
```
The verification token is only accepted from a captured mail whose recipient matches **this**
registration and whose `X-Daftar-Template` header is `verify`; any other delivery is ignored rather
than mined for a token.

### Frontend regression — 8/8
`node scripts/ui-harness.mjs --relogin` → `{"summary":{"scenarios":8,"passed":8,"failed":[]}}`
(sequence, rapid, empty, dates, company, failed, payload, export — 8 × `"ok":true`).

### Live GUI — Settings → البيانات
Headless Chrome against the live dev stack (`/tmp/m01run/data-tab4.png`): three snapshot rows
(`auto`, `pre-restore`, `manual-fecbbe4d`) each with a green `سليمة` badge, real sizes (448.0 KB),
live DB size in the header (`live 460.0 KB`), and the schedule panel with `مفعّلة: لا`,
`كل (ساعة): 24`, `الاحتفاظ بعدد: 5`, `آخر تشغيل: لم يُشغَّل بعد`, `تشغيل الآن`, `حفظ الخطة`.
No stray error text, no `undefined`/`NaN`, no overflow.

## Defects found and fixed this cycle

1. `audit_log` replay used `created_at` → `SQLITE_ERROR: no such column` (500 on restore). Column is `at`.
2. `bad(...)` called without `throw` → live-database delete returned 404 instead of 400 `invalid_name`.
3. Restore wiped the audit rows written after the snapshot, including its own start entry → tail
   capture/replay added; capture moved *after* `backup.restore.start`.
4. `data.live` was the live DB *path*, so `fmtBytes(data.live.bytes)` rendered `undefined` → overview
   now returns `{ path, bytes }`, client null-checks `bytes`.
5. Arabic date cells scrambled under RTL bidi (`١١:١٤` reordered) → wrapped in `<bdi>`.
6. Arabic agreement: `يعمل على مستوى التثبيت` → `تعمل` (subject is النسخة).
7. `_ports.mjs` reported a port free while an IPv6-only listener held it → dual-stack probe;
   `waitForListen` now fails fast on `EADDRINUSE` instead of polling health blind.
8. Suite used `/api/records` → `/api/state/records`; guessed `BACKUP_DIR` → read from the API's
   `directory` field; schedule tests could prune the snapshot under test → moved after restore
   guards with `keep: 5`.

## Notes for the next phase

- `app-auth/backups/` is runtime output and is now git-ignored.
- M01-02's earlier `member can deactivate` failure was contention with a parallel M01-03 run, not a
  product defect: two serial reruns report 76/76 with `database is locked` count 0.
