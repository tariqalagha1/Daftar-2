# DAFTAR2-AUTH-002 — Certification

Date: 2026-12-13
Scope: offline local registration, atomic company creation, immediate activation,
username-or-email sign-in, single-use offline recovery codes, packaged-build proof.
Constraint honoured throughout: no AI key, no SMTP server, no external database, no
new dependency (scrypt + node:crypto + node:sqlite/better-sqlite3 already present).

## 1. Migration (versioned, applied to the authoritative table)

`app-auth/db/migrations/0004_auth002_local_registration.sql` — migration level 4 in
`schema_meta.migration_level`.

* `app_user.username` + `username_normalized`, with a UNIQUE index on the normalised
  value (case/space folded), so duplicate usernames are impossible at the database level.
* `app_user.account_kind` (`email` | `local`); legacy rows keep `email`, so existing
  accounts are untouched and their email verification gate still applies.
* `app_user.email` made nullable — a local account needs no address.
* `auth_recovery_code(user_id, code_hash, used_at, created_at)` — 64-char scrypt
  digests only; no plaintext column exists.

Backup of the authoritative database taken before migration:
`app-auth/data/backups/authoritative-before-auth002-<ISO>.sqlite`.

### Migration test — 23 passed, 0 failed (`node test/migrate-auth002.mjs`)

Two independent copies of an existing Daftar database (A and B) plus one fresh
database (C):

```
PASS  A upgraded copy: upgraded to level 4
PASS  A upgraded copy: integrity_check ok, no orphans
PASS  A upgraded copy: pre-migration backup written
PASS  B upgraded copy: upgraded to level 4
PASS  A: every account and business row preserved (app_user=3 company=2 membership=3
         invitation=1 audit_log=1 auth_session=1 tenant_record=4)
PASS  A: account rows byte-identical (id, name, email, hash, status, created_at)
PASS  A: memberships unchanged (roles preserved)
PASS  A and B converge on identical user rows after independent upgrades
PASS  legacy accounts keep account_kind=email and no username
PASS  app_user.email is now nullable, local accounts need no address
PASS  normalized username is unique at the database level
PASS  row with no usable identity is rejected by CHECK
PASS  auth_recovery_code exists with hashed-only columns
PASS  recovery code stored as a 64-char hash, plaintext absent from the database file
PASS  C: a fresh database migrates to level 4
PASS  C: fresh and upgraded app_user are column-for-column identical
PASS  C: fresh and upgraded table sets match
PASS  C: both have the username + recovery indexes
```

## 2. Registration planner language

`?lang=` / body `lang` now drives the whole plan. Default is `ar` when unspecified.
Arabic: region SA, SAR, 15% VAT, Arabic activity/tax labels and notes. English:
region US, USD, VAT disabled, English labels. (An earlier defect returned Arabic labels
regardless of the requested language.)

## 3. Acceptance test — 29 passed, 0 failed (`node test/auth002.mjs`)

Registration (201, auto-login token, company, owner seat) · immediate activation ·
username login · duplicate username rejected · wrong password rejected ·
client-supplied role/company ignored · recovery code single-use · reset token sets a
new password, old password dead · recovery revokes live sessions · legacy email
registration still gated · tenant isolation both ways · audit records
`auth.local_register` and the recovery.

## 4. Packaged application — 56 passed, 0 failed

`node scripts/verify-packaged-auth002.mjs` boots the backend that ships inside
`Daftar 2.app` via `ELECTRON_RUN_AS_NODE` (same Electron binary, same bundled
better-sqlite3) against a throwaway data directory, with **empty SMTP settings**.

```
PACKAGED HEALTH {"ok":true,"service":"daftar-auth","db":"ok","smtp":"outbox",
                 "engine":"sqlite","users":0}
...
56 passed, 0 failed
```

Sections proven end-to-end in the packaged binary: planner language (11 checks),
username availability, offline registration (10), auto-login + owner seat + audit,
sign-in by username / by contact email / case-insensitive / wrong password,
recovery-code storage read straight from the sqlite file (hashes only, 64-hex,
account `status='active'` with no `email_verified_at`, scrypt password hash),
offline recovery (single use, remaining count, rotation with password), restart on the
same data directory (recovered password survives, pre-recovery sessions revoked), and
tenant isolation between two local accounts.

The verifier kills its packaged child on every exit path — `NO_LEAKED_PROC` after the
run.

## 5. Regression sweep

`npm run test:suites` in `app-auth`: e2e, functional inventory, fields-190, json-money,
concurrency, backup-restore, reports-reconcile — exit 0.

## 6. Artifacts rebuilt sequentially (macOS → Windows portable → Windows installer)

| Artifact | Size | SHA-256 |
|---|---|---|
| `app/release/Daftar2-1.0.0-macOS-x64.zip` | 112M | `cff82085fe602afdd746a247c65e06bbf07207492e246b498b425ef396c5569a` |
| `app/release/Daftar2-1.0.0-windows-x64.zip` | 118M | `3cbc836a3235494dbf9623e25d17df988c606bfd7aba6204f23b3a084af2465b` |
| `app/release/Daftar2-Setup-x64.exe` | 81M | `a8d301d3d8c8611f9c79c4f4f6d4d9ba5085452bdb356e46a6a1150c640c7212` |

Both unpacked trees carry `db/migrations/0004_auth002_local_registration.sql` and
`src/routes/local.js` mounted at `/api/local`. Previous artifacts are preserved in
`app/release/previous/` (plus `2026-12-10-prev`). Commit `295bc13` is untouched.

## 7. Residual risks

* Windows binaries are built and structurally verified, not executed on a Windows host.
  The identical backend tree is what the macOS packaged run exercises.
* Recovery codes shown once at registration; if the user discards them, only an
  administrator-side reset is possible (by design — no mail server).
