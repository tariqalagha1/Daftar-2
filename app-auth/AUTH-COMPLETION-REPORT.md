# Daftar email-first authentication — completion report

Generated 2026-12-06. Evidence in this report comes from the actual commands listed at the bottom, not from design intent.

## 1. What runs today

| Piece | State | Evidence |
| --- | --- | --- |
| PostgreSQL 16 cluster | running on `127.0.0.1:5432`, DB `daftar` | `psql -c "\dt"`, `select 1` from health check |
| Auth API (Express) | `node src/server.js` on `127.0.0.1:8787` | `GET /api/health` → `{ok:true, db:"ok"}` |
| Schema | migrations applied, including `app_user`, `company`, `membership`, `invitation`, `tenant_record`, `auth_session`, `auth_token`, `email_log`, `rate_limit` | `\d invitation`, `\dt` |
| End-to-end suite | **49 passed, 0 failed** (`npm test`) | `scratch/e2e5.log` |
| Desktop shell | `npm run build` exit 0; `desktop/main.cjs` + `preload.cjs` syntax-checked; API base injected via `--daftar-api=` | `scratch/vite-build.log` |
| Backup of legacy app data | 42 files / 2.8 MB, sha256 manifests match, restore verified | `~/Daftar-Backups/pre-auth-20261206-124018*` |

## 2. Authentication flows covered by passing tests

Registration with name + email + password (no mobile, no SMS), branded verification email, activation only after confirmation, login blocked while unverified with a resend that never invalidates the previous link, persistent sessions, server-side logout, forgot/reset with single-use tokens, reset revoking all sessions, duplicate email rejected case-insensitively, weak-password rejection, optional mobile in the profile that is never an auth factor, per-account and per-IP rate limiting on register/login/verify/resend/forgot/reset, and English/Arabic branded mail selected per user locale.

Login on a used or forged verification token can never mint a session — both cases are asserted.

## 3. Multi-company and tenant isolation

Global identities with multiple memberships, company switch re-scoping the session, cross-tenant reads and cross-tenant ID collisions both proven blocked, every business entity exposed through the state router (36 entities, matching the desktop `schema.js`), RBAC owner/admin/accountant/viewer, and invitations to an address that has no account yet — stored in `invitation` and redeemed automatically at verification, with the invited person listed as `invited` in the member list until then.

## 4. What still needs the owner

1. **Real email delivery.** SMTP is blank, so every message is rendered to `app-auth/data/outbox` and logged in `email_log` as `queued_local`. For live mail: create a Brevo account (free tier is enough to start), verify the sender domain, then put `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` into `app-auth/.env`. No code change needed.
2. **Sending domain DNS.** SPF/DKIM records for the domain in `SUPPORT_EMAIL` — without them, verification mail lands in spam.
3. **Hosting.** The API currently listens on loopback only. Going live needs a host with HTTPS and `APP_URL`/`API_URL` pointed at it; `CORS_ORIGINS` is still `*` for local development and must be narrowed to the real origins before exposure.
4. **Signing.** macOS distribution still needs an Apple Developer certificate for the packaged DMG.

## 5. Known limitations, stated plainly

- 36 business entities exist in the current desktop schema, not 26; all 36 are wired through the auth-scoped state API.
- Row-level security is enabled on `tenant_record` (the business data). `company`, `membership` and `invitation` are scoped by `company_id` in every query rather than by RLS policy.
- Invitation acceptance happens at email verification. Someone who was already verified when invited is picked up on their next successful login.
- The bundled Postgres runs with `-A trust` on loopback for local development; a real deployment must use the least-privilege `APP_DATABASE_URL` role that `scripts/migrate.mjs` appends to `.env`.
- The desktop app expects the API at `http://127.0.0.1:8787` unless `DAFTAR_API_URL` is set; a packaged build pointed at a remote API must set that env var.

## 6. How each claim was checked

```
cd app-auth && npm test            # 49 passed, 0 failed
curl -s localhost:8787/api/health  # {"ok":true,"db":"ok",...}
node --check src/routes/*.js test/e2e.mjs
psql -d daftar -c "\d invitation"
cd ../app && npm run build         # exit 0
```
