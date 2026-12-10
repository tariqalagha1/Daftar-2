-- ---------------------------------------------------------------------------
-- M01-02 level 2 — settings, notifications, secure mail, deactivation.
--
-- Applied exactly once, transactionally, by src/migrate.js. Every statement is
-- additive: no column is dropped, no existing row is rewritten, and no
-- financial table (c_invoice, c_invoice_line, c_payment, c_journal_*) is
-- touched. Company settings therefore cannot change historical documents.
-- ---------------------------------------------------------------------------

-- Company profile, tax and formatting preferences. All values apply to
-- documents created *after* the change; posted invoices keep their own
-- vat_rate_ppm/total_cents columns and are never recomputed from here.
ALTER TABLE company ADD COLUMN legal_name TEXT;
ALTER TABLE company ADD COLUMN tax_number TEXT;
ALTER TABLE company ADD COLUMN cr_number TEXT;
ALTER TABLE company ADD COLUMN phone TEXT;
ALTER TABLE company ADD COLUMN email TEXT;
ALTER TABLE company ADD COLUMN website TEXT;
ALTER TABLE company ADD COLUMN address TEXT;
ALTER TABLE company ADD COLUMN logo_mime TEXT;
ALTER TABLE company ADD COLUMN logo_data TEXT;
ALTER TABLE company ADD COLUMN vat_rate_ppm INTEGER NOT NULL DEFAULT 150000;
ALTER TABLE company ADD COLUMN tax_inclusive INTEGER NOT NULL DEFAULT 0;
ALTER TABLE company ADD COLUMN fiscal_year_start TEXT NOT NULL DEFAULT '01-01';
ALTER TABLE company ADD COLUMN date_format TEXT NOT NULL DEFAULT 'dd/MM/yyyy';
ALTER TABLE company ADD COLUMN number_format TEXT NOT NULL DEFAULT '1,234.56';
ALTER TABLE company ADD COLUMN low_stock_threshold_milli INTEGER NOT NULL DEFAULT 5000;
ALTER TABLE company ADD COLUMN invoice_due_days INTEGER NOT NULL DEFAULT 30;
ALTER TABLE company ADD COLUMN email_notifications INTEGER NOT NULL DEFAULT 1;
ALTER TABLE company ADD COLUMN updated_at TEXT;
ALTER TABLE company ADD COLUMN updated_by TEXT;

-- Per-user state: preferences JSON, deactivation (which suspends access but
-- never deletes the row, so audit_log/created_by references survive) and the
-- local-device activation stamp used to tell offline access apart from online
-- email verification.
ALTER TABLE app_user ADD COLUMN preferences TEXT NOT NULL DEFAULT '{}';
ALTER TABLE app_user ADD COLUMN deactivated_at TEXT;
ALTER TABLE app_user ADD COLUMN deactivated_reason TEXT;
ALTER TABLE app_user ADD COLUMN local_activated_at TEXT;
ALTER TABLE app_user ADD COLUMN verified_via TEXT;

-- Non-secret settings kept as JSON text: scope 'system' (company_id '') or
-- scope 'mail' (company_id '' for the installation-wide provider).
CREATE TABLE IF NOT EXISTS app_setting (
  scope      TEXT NOT NULL,
  company_id TEXT NOT NULL DEFAULT '',
  key        TEXT NOT NULL,
  value      TEXT,
  is_secret  INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_by TEXT,
  PRIMARY KEY (scope, company_id, key)
);

-- Persisted notification events. Business alerts (overdue invoice, due soon,
-- low stock) are derived from Architecture C tables and materialised here so
-- they can be read/dismissed; the derived rows carry a dedupe_key so repeated
-- scans never duplicate an unread alert.
CREATE TABLE IF NOT EXISTS notification (
  id         TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(6)))),
  company_id TEXT,
  user_id    TEXT NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,
  severity   TEXT NOT NULL DEFAULT 'info',
  title_en   TEXT NOT NULL,
  title_ar   TEXT NOT NULL,
  body_en    TEXT,
  body_ar    TEXT,
  link       TEXT,
  dedupe_key TEXT,
  read_at    TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS notification_user_idx ON notification (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS notification_company_idx ON notification (company_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS notification_unread_dedupe_idx
  ON notification (user_id, dedupe_key) WHERE dedupe_key IS NOT NULL AND read_at IS NULL;

-- Durable outbound mail queue with exponential backoff. Rows are only created
-- for messages that must survive a failed SMTP attempt; a successful send is
-- still recorded in email_log.
CREATE TABLE IF NOT EXISTS email_queue (
  id              TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(6)))),
  company_id      TEXT,
  user_id         TEXT,
  to_email        TEXT NOT NULL,
  template        TEXT NOT NULL,
  locale          TEXT NOT NULL DEFAULT 'ar',
  payload         TEXT NOT NULL DEFAULT '{}',
  attempts        INTEGER NOT NULL DEFAULT 0,
  max_attempts    INTEGER NOT NULL DEFAULT 5,
  status          TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sending','sent','failed','cancelled')),
  next_attempt_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_error      TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  sent_at         TEXT
);
CREATE INDEX IF NOT EXISTS email_queue_due_idx ON email_queue (status, next_attempt_at);
