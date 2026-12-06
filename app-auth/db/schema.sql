-- Daftar authentication + tenancy schema (PostgreSQL 14+)
-- Idempotent: safe to run on every boot.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---------------------------------------------------------------------------
-- Global identity. One row per human. Email is the unique login identity.
-- A user is NOT tied to a company; companies are joined through memberships.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS app_user (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  full_name         text        NOT NULL CHECK (length(btrim(full_name)) BETWEEN 2 AND 120),
  email             text        NOT NULL,
  email_normalized  text        NOT NULL UNIQUE,
  email_verified_at timestamptz,
  password_hash     text        NOT NULL,
  mobile            text,                       -- optional profile field, never an auth factor
  locale            text        NOT NULL DEFAULT 'ar' CHECK (locale IN ('ar','en')),
  status            text        NOT NULL DEFAULT 'pending'
                                CHECK (status IN ('pending','active','suspended')),
  last_login_at     timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS app_user_email_lower_idx ON app_user (email_normalized);

-- ---------------------------------------------------------------------------
-- Companies (tenants)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS company (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text        NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 160),
  slug       text        UNIQUE,
  locale     text        NOT NULL DEFAULT 'ar' CHECK (locale IN ('ar','en')),
  currency   text        NOT NULL DEFAULT 'SAR',
  created_by uuid        REFERENCES app_user(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS membership (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  role       text NOT NULL DEFAULT 'viewer'
             CHECK (role IN ('owner','admin','accountant','viewer')),
  status     text NOT NULL DEFAULT 'active' CHECK (status IN ('active','invited','disabled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, user_id)
);
CREATE INDEX IF NOT EXISTS membership_user_idx ON membership (user_id);

-- ---------------------------------------------------------------------------
-- Pending invitations. Someone can be invited before they have an account, so
-- this row lives outside membership (which requires a user_id) and is redeemed
-- the moment that email finishes verification.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS invitation (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  email            text NOT NULL,
  email_normalized text NOT NULL,
  full_name        text,
  role             text NOT NULL DEFAULT 'viewer'
                   CHECK (role IN ('owner','admin','accountant','viewer')),
  invited_by       uuid REFERENCES app_user(id) ON DELETE SET NULL,
  accepted_at      timestamptz,
  revoked_at       timestamptz,
  expires_at       timestamptz NOT NULL DEFAULT now() + interval '14 days',
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS invitation_pending_idx
  ON invitation (company_id, email_normalized)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS invitation_email_idx ON invitation (email_normalized);

-- ---------------------------------------------------------------------------
-- One-time email tokens (verification + password reset). Only the SHA-256 of
-- the token is stored, so a database leak cannot be replayed against accounts.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS auth_token (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  kind       text NOT NULL CHECK (kind IN ('verify','reset')),
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS auth_token_user_kind_idx ON auth_token (user_id, kind);

-- ---------------------------------------------------------------------------
-- Opaque bearer sessions. The client keeps the token; the server keeps its hash.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS auth_session (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  company_id      uuid REFERENCES company(id) ON DELETE SET NULL,
  token_hash      text NOT NULL UNIQUE,
  label           text,       -- e.g. "Electron · macOS"
  ip              text,
  remember        boolean NOT NULL DEFAULT true,
  revoked_at      timestamptz,
  last_seen_at    timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS auth_session_user_idx ON auth_session (user_id);

-- ---------------------------------------------------------------------------
-- Business records: the 26 existing entities, stored per tenant, scoped by RLS.
-- record_id keeps the original local id so a migration never renumbers a row.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tenant_record (
  company_id uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  entity_key text NOT NULL,
  record_id  text NOT NULL,
  data       jsonb NOT NULL,
  legacy_id  text,
  created_by uuid REFERENCES app_user(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (company_id, entity_key, record_id)
);
CREATE INDEX IF NOT EXISTS tenant_record_entity_idx ON tenant_record (company_id, entity_key);

ALTER TABLE tenant_record ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_record FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_record_isolation ON tenant_record;
CREATE POLICY tenant_record_isolation ON tenant_record
  USING (company_id = NULLIF(current_setting('daftar.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('daftar.company_id', true), '')::uuid);

-- ---------------------------------------------------------------------------
-- Idempotent local-data imports: one row per (company, key)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS import_receipt (
  company_id      uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  idempotency_key text NOT NULL,
  user_id         uuid REFERENCES app_user(id) ON DELETE SET NULL,
  entity_counts   jsonb NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, idempotency_key)
);

-- ---------------------------------------------------------------------------
-- Abuse protection (fixed-window counter, shared across processes)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS rate_limit (
  bucket       text PRIMARY KEY,
  count        int NOT NULL DEFAULT 0,
  window_start timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Outbound email log — proves real delivery status (sent / queued / failed)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS email_log (
  id         bigserial PRIMARY KEY,
  user_id    uuid REFERENCES app_user(id) ON DELETE SET NULL,
  to_email   text NOT NULL,
  template   text NOT NULL,
  subject    text,
  status     text NOT NULL,            -- sent | failed | queued_local
  provider   text,
  message_id text,
  error      text,
  meta       jsonb NOT NULL DEFAULT '{}'::jsonb,
  at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS email_log_at_idx ON email_log (at DESC);

-- ---------------------------------------------------------------------------
-- Audit trail for security-relevant events
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS audit_log (
  id         bigserial PRIMARY KEY,
  user_id    uuid REFERENCES app_user(id) ON DELETE SET NULL,
  company_id uuid REFERENCES company(id) ON DELETE SET NULL,
  action     text NOT NULL,
  meta       jsonb NOT NULL DEFAULT '{}'::jsonb,
  ip         text,
  at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_log_at_idx ON audit_log (at DESC);
