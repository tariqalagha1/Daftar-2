-- DAFTAR2-AUTH-002 — smart local registration schema.
--
-- Two things, both versioned so they run exactly once per database:
--
--   1. app_user is rebuilt so `email` / `email_normalized` may be NULL. A local
--      account has no email at all (never a placeholder, never marked verified);
--      an email account keeps its address and behaviour unchanged. SQLite cannot
--      drop NOT NULL in place, so this is the documented 12-step rebuild: copy
--      into a new table, drop, rename. `migrate.js` runs migrations with
--      foreign_keys OFF and aborts the whole thing if `foreign_key_check` finds
--      an orphan, so no child row (membership, session, audit, tenant_record)
--      can be lost or orphaned by the swap.
--
--   2. auth_recovery_code holds the offline recovery codes. Only SHA-256 hashes
--      are stored; `used_at` makes them single-use. There is no plaintext copy.
--
-- The new columns (username, contact_email, account_kind, onboarding_plan) and
-- company.activity/region/time_zone/settings_source are added here rather than
-- by application code, so a fresh database and an upgraded 295bc13 database end
-- up with byte-identical schema.

CREATE TABLE app_user_auth002 (
  id                  TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(6)))),
  full_name           TEXT        NOT NULL CHECK (length(trim(full_name)) BETWEEN 2 AND 120),
  email               TEXT,
  email_normalized    TEXT,
  email_verified_at   TEXT,
  password_hash       TEXT        NOT NULL,
  mobile              TEXT,
  locale              TEXT        NOT NULL DEFAULT 'ar' CHECK (locale IN ('ar','en')),
  status              TEXT        NOT NULL DEFAULT 'pending'
                                  CHECK (status IN ('pending','active','suspended')),
  last_login_at       TEXT,
  created_at          TEXT        NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at          TEXT        NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  -- added by 0002/0003
  preferences         TEXT        NOT NULL DEFAULT '{}',
  deactivated_at      TEXT,
  deactivated_reason  TEXT,
  local_activated_at  TEXT,
  verified_via        TEXT,
  -- added by AUTH-002
  username            TEXT,
  username_normalized TEXT,
  contact_email       TEXT,
  account_kind        TEXT        NOT NULL DEFAULT 'email'
                                  CHECK (account_kind IN ('email','local')),
  onboarding_plan     TEXT,
  -- exactly one identity must be usable: an email account needs its address,
  -- a local account needs its username. Neither can be invented.
  CHECK (
    (account_kind = 'local' AND username_normalized IS NOT NULL)
    OR (account_kind = 'email' AND email_normalized IS NOT NULL)
  )
);

INSERT INTO app_user_auth002
  (id, full_name, email, email_normalized, email_verified_at, password_hash, mobile,
   locale, status, last_login_at, created_at, updated_at, preferences,
   deactivated_at, deactivated_reason, local_activated_at, verified_via)
SELECT
   id, full_name, email, email_normalized, email_verified_at, password_hash, mobile,
   locale, status, last_login_at, created_at, updated_at, preferences,
   deactivated_at, deactivated_reason, local_activated_at, verified_via
FROM app_user;

DROP TABLE app_user;
ALTER TABLE app_user_auth002 RENAME TO app_user;

CREATE UNIQUE INDEX IF NOT EXISTS app_user_email_lower_idx ON app_user (email_normalized);
CREATE UNIQUE INDEX IF NOT EXISTS app_user_username_norm_idx
  ON app_user (username_normalized)
  WHERE username_normalized IS NOT NULL;

CREATE TABLE IF NOT EXISTS auth_recovery_code (
  id         TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(6)))),
  user_id    TEXT NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  code_hash  TEXT NOT NULL UNIQUE,
  used_at    TEXT,
  used_ip    TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS auth_recovery_code_user_idx ON auth_recovery_code (user_id);

ALTER TABLE company ADD COLUMN activity TEXT;
ALTER TABLE company ADD COLUMN region TEXT;
ALTER TABLE company ADD COLUMN time_zone TEXT;
ALTER TABLE company ADD COLUMN settings_source TEXT;
