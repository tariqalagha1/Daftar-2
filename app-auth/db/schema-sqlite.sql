-- Daftar authentication + tenancy schema (SQLite 3.35+)
-- Port of db/schema.sql. Same table and column names, same constraints, so every
-- route in src/routes/*.js runs unchanged through src/db-sqlite.js.
--
-- Differences from the PostgreSQL schema, all deliberate:
--   * uuid          -> TEXT holding a uuid-shaped hex string
--   * timestamptz   -> TEXT, ISO-8601 UTC ("YYYY-MM-DDTHH:MM:SS.sssZ"), so plain
--                      string comparison is chronological
--   * jsonb         -> TEXT holding JSON, validated by json_valid() CHECKs
--   * bigserial     -> INTEGER PRIMARY KEY AUTOINCREMENT
--   * RLS           -> tenant guard triggers on tenant_record driven by the
--                      per-connection daftar_tenant() function (see db-sqlite.js)
-- Idempotent: safe to run on every boot.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS app_user (
  id                TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(6)))),
  full_name         TEXT        NOT NULL CHECK (length(trim(full_name)) BETWEEN 2 AND 120),
  email             TEXT        NOT NULL,
  email_normalized  TEXT        NOT NULL UNIQUE,
  email_verified_at TEXT,
  password_hash     TEXT        NOT NULL,
  mobile            TEXT,
  locale            TEXT        NOT NULL DEFAULT 'ar' CHECK (locale IN ('ar','en')),
  status            TEXT        NOT NULL DEFAULT 'pending'
                                CHECK (status IN ('pending','active','suspended')),
  last_login_at     TEXT,
  created_at        TEXT        NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at        TEXT        NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS app_user_email_lower_idx ON app_user (email_normalized);

CREATE TABLE IF NOT EXISTS company (
  id         TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(6)))),
  name       TEXT        NOT NULL CHECK (length(trim(name)) BETWEEN 2 AND 160),
  slug       TEXT        UNIQUE,
  locale     TEXT        NOT NULL DEFAULT 'ar' CHECK (locale IN ('ar','en')),
  currency   TEXT        NOT NULL DEFAULT 'SAR',
  created_by TEXT        REFERENCES app_user(id) ON DELETE SET NULL,
  created_at TEXT        NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS membership (
  id         TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(6)))),
  company_id TEXT NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  role       TEXT NOT NULL DEFAULT 'viewer'
             CHECK (role IN ('owner','admin','accountant','viewer')),
  status     TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','invited','disabled')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (company_id, user_id)
);
CREATE INDEX IF NOT EXISTS membership_user_idx ON membership (user_id);

CREATE TABLE IF NOT EXISTS invitation (
  id               TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(6)))),
  company_id       TEXT NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  email            TEXT NOT NULL,
  email_normalized TEXT NOT NULL,
  full_name        TEXT,
  role             TEXT NOT NULL DEFAULT 'viewer'
                   CHECK (role IN ('owner','admin','accountant','viewer')),
  invited_by       TEXT REFERENCES app_user(id) ON DELETE SET NULL,
  accepted_at      TEXT,
  revoked_at       TEXT,
  expires_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now','+14 days')),
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS invitation_pending_idx
  ON invitation (company_id, email_normalized)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS invitation_email_idx ON invitation (email_normalized);

CREATE TABLE IF NOT EXISTS auth_token (
  id         TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(6)))),
  user_id    TEXT NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('verify','reset')),
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at    TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS auth_token_user_kind_idx ON auth_token (user_id, kind);

CREATE TABLE IF NOT EXISTS auth_session (
  id              TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(6)))),
  user_id         TEXT NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  company_id      TEXT REFERENCES company(id) ON DELETE SET NULL,
  token_hash      TEXT NOT NULL UNIQUE,
  label           TEXT,
  ip              TEXT,
  remember        INTEGER NOT NULL DEFAULT 1 CHECK (remember IN (0,1)),
  revoked_at      TEXT,
  last_seen_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at      TEXT NOT NULL,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS auth_session_user_idx ON auth_session (user_id);

CREATE TABLE IF NOT EXISTS tenant_record (
  company_id TEXT NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  entity_key TEXT NOT NULL,
  record_id  TEXT NOT NULL,
  data       TEXT NOT NULL CHECK (json_valid(data)),
  legacy_id  TEXT,
  created_by TEXT REFERENCES app_user(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  deleted_at TEXT,
  PRIMARY KEY (company_id, entity_key, record_id)
);
CREATE INDEX IF NOT EXISTS tenant_record_entity_idx ON tenant_record (company_id, entity_key);

-- RLS equivalent. daftar_tenant() is registered by the driver on every pooled
-- connection and returns the company id set by withTransaction(), or NULL when
-- the connection is not tenant-scoped (schema bootstrap, backup, migration).
CREATE TRIGGER IF NOT EXISTS tenant_record_guard_ins
BEFORE INSERT ON tenant_record
WHEN daftar_tenant() IS NOT NULL AND NEW.company_id <> daftar_tenant()
BEGIN
  SELECT RAISE(ABORT, 'tenant_isolation: insert outside the active company');
END;

CREATE TRIGGER IF NOT EXISTS tenant_record_guard_upd
BEFORE UPDATE ON tenant_record
WHEN daftar_tenant() IS NOT NULL AND (NEW.company_id <> daftar_tenant() OR OLD.company_id <> daftar_tenant())
BEGIN
  SELECT RAISE(ABORT, 'tenant_isolation: update across companies');
END;

CREATE TABLE IF NOT EXISTS import_receipt (
  company_id      TEXT NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL,
  user_id         TEXT REFERENCES app_user(id) ON DELETE SET NULL,
  entity_counts   TEXT NOT NULL CHECK (json_valid(entity_counts)),
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (company_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS rate_limit (
  bucket       TEXT PRIMARY KEY,
  count        INTEGER NOT NULL DEFAULT 0,
  window_start TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS email_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    TEXT REFERENCES app_user(id) ON DELETE SET NULL,
  to_email   TEXT NOT NULL,
  template   TEXT NOT NULL,
  subject    TEXT,
  status     TEXT NOT NULL,
  provider   TEXT,
  message_id TEXT,
  error      TEXT,
  meta       TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(meta)),
  at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS email_log_at_idx ON email_log (at DESC);

CREATE TABLE IF NOT EXISTS audit_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    TEXT REFERENCES app_user(id) ON DELETE SET NULL,
  company_id TEXT REFERENCES company(id) ON DELETE SET NULL,
  action     TEXT NOT NULL,
  meta       TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(meta)),
  ip         TEXT,
  at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS audit_log_at_idx ON audit_log (at DESC);

-- Schema bookkeeping so migrations and the app can prove which version is live.
CREATE TABLE IF NOT EXISTS schema_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT INTO schema_meta (key, value) VALUES ('schema_version', '1')
  ON CONFLICT (key) DO NOTHING;
