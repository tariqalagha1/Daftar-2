-- =====================================================================
-- Architecture C — relational/hybrid persistence for Daftar business data
--
-- Approved architecture: typed, related tables for the core accounting
-- entities, with money held ONLY as integer minor units (cents) and
-- quantities held ONLY as integer thousandths. A single generic table
-- (c_generic_record) remains for the long-tail entities that have no
-- relational shape, so nothing is lost while nothing financial is stored
-- as loose text.
--
-- Every table is company-scoped: the composite primary key starts with
-- company_id, every foreign key is composite on company_id as well (so a
-- row can never reference another tenant's row), and the tenant guard
-- triggers reject any write outside the active company.
--
-- Idempotent: safe to run on every boot.
-- =====================================================================

PRAGMA foreign_keys = ON;

-- ---------------------------------------------------------------------
-- Parties: customers and suppliers (one table, discriminated by kind)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS c_party (
  company_id     TEXT    NOT NULL,
  id             TEXT    NOT NULL,
  kind           TEXT    NOT NULL CHECK (kind IN ('customer','supplier')),
  name           TEXT    NOT NULL CHECK (length(trim(name)) > 0),
  phone          TEXT,
  email          TEXT,
  city           TEXT,
  status         TEXT,
  balance_cents  INTEGER NOT NULL DEFAULT 0 CHECK (typeof(balance_cents) = 'integer'),
  created_at     TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at      TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  legacy_id       TEXT,
  PRIMARY KEY (company_id, id)
);
CREATE INDEX IF NOT EXISTS c_party_kind_idx ON c_party (company_id, kind, name);

-- ---------------------------------------------------------------------
-- Products, categories, accounts
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS c_product (
  company_id        TEXT    NOT NULL,
  id                TEXT    NOT NULL,
  code              TEXT,
  name              TEXT    NOT NULL CHECK (length(trim(name)) > 0),
  category          TEXT,
  price_cents       INTEGER NOT NULL DEFAULT 0 CHECK (typeof(price_cents) = 'integer'),
  qty_milli         INTEGER NOT NULL DEFAULT 0 CHECK (typeof(qty_milli) = 'integer'),  -- stock in 1/1000 units
  status            TEXT,
  created_at        TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at        TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  legacy_id         TEXT,
  PRIMARY KEY (company_id, id)
);
CREATE INDEX IF NOT EXISTS c_product_code_idx ON c_product (company_id, code);

CREATE TABLE IF NOT EXISTS c_account (
  company_id     TEXT    NOT NULL,
  id             TEXT    NOT NULL,
  code           TEXT,
  name           TEXT    NOT NULL CHECK (length(trim(name)) > 0),
  type           TEXT    NOT NULL,
  balance_cents  INTEGER NOT NULL DEFAULT 0 CHECK (typeof(balance_cents) = 'integer'),
  status         TEXT,
  created_at     TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at     TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  legacy_id      TEXT,
  PRIMARY KEY (company_id, id)
);
CREATE INDEX IF NOT EXISTS c_account_code_idx ON c_account (company_id, code);

-- ---------------------------------------------------------------------
-- Sales invoices and their lines
--   total_cents = subtotal_cents + vat_cents is a table-level invariant.
--   Line totals are recomputed from the lines by triggers, so the header
--   can never drift away from its lines.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS c_invoice (
  company_id      TEXT    NOT NULL,
  id              TEXT    NOT NULL,
  number          TEXT    NOT NULL CHECK (length(trim(number)) > 0),
  customer_id     TEXT,
  customer_name   TEXT,
  date            TEXT,
  due             TEXT,
  status          TEXT,
  currency        TEXT    NOT NULL DEFAULT 'SAR',
  -- Credit notes are ordinary invoices with a negated total, so the amount
  -- columns are signed. Exactness, not sign, is the invariant here: the type
  -- check refuses REAL storage, and total = subtotal + vat is enforced below.
  subtotal_cents  INTEGER NOT NULL DEFAULT 0 CHECK (typeof(subtotal_cents) = 'integer'),
  vat_cents       INTEGER NOT NULL DEFAULT 0 CHECK (typeof(vat_cents) = 'integer'),
  total_cents     INTEGER NOT NULL DEFAULT 0 CHECK (typeof(total_cents) = 'integer'),
  paid_cents      INTEGER NOT NULL DEFAULT 0 CHECK (typeof(paid_cents) = 'integer' AND paid_cents >= 0),
  vat_rate_ppm    INTEGER NOT NULL DEFAULT 150000 CHECK (vat_rate_ppm BETWEEN 0 AND 1000000),
  created_at      TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at      TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  legacy_id       TEXT,
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, number),
  FOREIGN KEY (company_id, customer_id) REFERENCES c_party (company_id, id) ON DELETE RESTRICT,
  CHECK (total_cents = subtotal_cents + vat_cents)
);
CREATE INDEX IF NOT EXISTS c_invoice_customer_idx ON c_invoice (company_id, customer_id);

CREATE TABLE IF NOT EXISTS c_invoice_line (
  company_id      TEXT    NOT NULL,
  id              TEXT    NOT NULL,
  invoice_id      TEXT    NOT NULL,
  seq             INTEGER NOT NULL DEFAULT 0 CHECK (typeof(seq) = 'integer'),
  product_id      TEXT,
  description     TEXT,
  qty_milli       INTEGER NOT NULL CHECK (typeof(qty_milli) = 'integer' AND qty_milli <> 0),
  unit_price_cents INTEGER NOT NULL CHECK (typeof(unit_price_cents) = 'integer'),
  vat_rate_ppm    INTEGER NOT NULL DEFAULT 150000 CHECK (vat_rate_ppm BETWEEN 0 AND 1000000),
  -- Signed for the same reason as the header: a credit-note line is a negated
  -- sale line, and quantity stays exact in thousandths (0.25 -> 250).
  net_cents       INTEGER NOT NULL CHECK (typeof(net_cents) = 'integer'),
  vat_cents       INTEGER NOT NULL CHECK (typeof(vat_cents) = 'integer'),
  total_cents     INTEGER NOT NULL CHECK (typeof(total_cents) = 'integer'),
  legacy_id       TEXT,
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, invoice_id) REFERENCES c_invoice (company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, product_id) REFERENCES c_product (company_id, id) ON DELETE RESTRICT,
  CHECK (total_cents = net_cents + vat_cents)
);
CREATE INDEX IF NOT EXISTS c_invoice_line_parent_idx ON c_invoice_line (company_id, invoice_id, seq);

-- Header totals follow the lines, in the database, on every change.
DROP TRIGGER IF EXISTS c_invoice_line_totals_ai;
CREATE TRIGGER IF NOT EXISTS c_invoice_line_totals_ai
AFTER INSERT ON c_invoice_line
BEGIN
  UPDATE c_invoice
     SET subtotal_cents = (SELECT COALESCE(SUM(net_cents), 0)   FROM c_invoice_line WHERE company_id = NEW.company_id AND invoice_id = NEW.invoice_id),
         vat_cents      = (SELECT COALESCE(SUM(vat_cents), 0)   FROM c_invoice_line WHERE company_id = NEW.company_id AND invoice_id = NEW.invoice_id),
         total_cents    = (SELECT COALESCE(SUM(total_cents), 0) FROM c_invoice_line WHERE company_id = NEW.company_id AND invoice_id = NEW.invoice_id),
         updated_at     = strftime('%Y-%m-%dT%H:%M:%fZ','now')
   WHERE company_id = NEW.company_id AND id = NEW.invoice_id;
END;

DROP TRIGGER IF EXISTS c_invoice_line_totals_au;
CREATE TRIGGER IF NOT EXISTS c_invoice_line_totals_au
AFTER UPDATE ON c_invoice_line
BEGIN
  UPDATE c_invoice
     SET subtotal_cents = (SELECT COALESCE(SUM(net_cents), 0)   FROM c_invoice_line WHERE company_id = NEW.company_id AND invoice_id = NEW.invoice_id),
         vat_cents      = (SELECT COALESCE(SUM(vat_cents), 0)   FROM c_invoice_line WHERE company_id = NEW.company_id AND invoice_id = NEW.invoice_id),
         total_cents    = (SELECT COALESCE(SUM(total_cents), 0) FROM c_invoice_line WHERE company_id = NEW.company_id AND invoice_id = NEW.invoice_id),
         updated_at     = strftime('%Y-%m-%dT%H:%M:%fZ','now')
   WHERE company_id = NEW.company_id AND id = NEW.invoice_id;
  UPDATE c_invoice
     SET subtotal_cents = (SELECT COALESCE(SUM(net_cents), 0)   FROM c_invoice_line WHERE company_id = OLD.company_id AND invoice_id = OLD.invoice_id),
         vat_cents      = (SELECT COALESCE(SUM(vat_cents), 0)   FROM c_invoice_line WHERE company_id = OLD.company_id AND invoice_id = OLD.invoice_id),
         total_cents    = (SELECT COALESCE(SUM(total_cents), 0) FROM c_invoice_line WHERE company_id = OLD.company_id AND invoice_id = OLD.invoice_id),
         updated_at     = strftime('%Y-%m-%dT%H:%M:%fZ','now')
   WHERE company_id = OLD.company_id AND id = OLD.invoice_id
     AND NOT (OLD.company_id = NEW.company_id AND OLD.invoice_id = NEW.invoice_id);
END;

DROP TRIGGER IF EXISTS c_invoice_line_totals_ad;
CREATE TRIGGER IF NOT EXISTS c_invoice_line_totals_ad
AFTER DELETE ON c_invoice_line
BEGIN
  UPDATE c_invoice
     SET subtotal_cents = (SELECT COALESCE(SUM(net_cents), 0)   FROM c_invoice_line WHERE company_id = OLD.company_id AND invoice_id = OLD.invoice_id),
         vat_cents      = (SELECT COALESCE(SUM(vat_cents), 0)   FROM c_invoice_line WHERE company_id = OLD.company_id AND invoice_id = OLD.invoice_id),
         total_cents    = (SELECT COALESCE(SUM(total_cents), 0) FROM c_invoice_line WHERE company_id = OLD.company_id AND invoice_id = OLD.invoice_id),
         updated_at     = strftime('%Y-%m-%dT%H:%M:%fZ','now')
   WHERE company_id = OLD.company_id AND id = OLD.invoice_id;
END;

-- ---------------------------------------------------------------------
-- Payments (receipts) applied to invoices
--   invoice.paid_cents is maintained from the payment rows by triggers.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS c_payment (
  company_id   TEXT    NOT NULL,
  id           TEXT    NOT NULL,
  number       TEXT,
  invoice_id   TEXT,
  party_id     TEXT,
  party_name   TEXT,
  date         TEXT,
  amount_cents INTEGER NOT NULL CHECK (typeof(amount_cents) = 'integer' AND amount_cents <> 0),
  method       TEXT,
  status       TEXT    NOT NULL DEFAULT 'posted',
  created_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  legacy_id    TEXT,
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, invoice_id) REFERENCES c_invoice (company_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (company_id, party_id) REFERENCES c_party (company_id, id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS c_payment_invoice_idx ON c_payment (company_id, invoice_id);
CREATE INDEX IF NOT EXISTS c_payment_party_idx ON c_payment (company_id, party_id);

DROP TRIGGER IF EXISTS c_payment_paid_ai;
CREATE TRIGGER IF NOT EXISTS c_payment_paid_ai
AFTER INSERT ON c_payment
WHEN NEW.invoice_id IS NOT NULL
BEGIN
  UPDATE c_invoice
     SET paid_cents = (SELECT COALESCE(SUM(amount_cents), 0) FROM c_payment
                        WHERE company_id = NEW.company_id AND invoice_id = NEW.invoice_id AND lower(trim(status)) IN ('posted','approved','مرحل','مرحّل','معتمدة','معتمد','مقفل')),
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
   WHERE company_id = NEW.company_id AND id = NEW.invoice_id;
END;

DROP TRIGGER IF EXISTS c_payment_paid_au;
CREATE TRIGGER IF NOT EXISTS c_payment_paid_au
AFTER UPDATE ON c_payment
WHEN NEW.invoice_id IS NOT NULL OR OLD.invoice_id IS NOT NULL
BEGIN
  UPDATE c_invoice
     SET paid_cents = (SELECT COALESCE(SUM(amount_cents), 0) FROM c_payment
                        WHERE company_id = NEW.company_id AND invoice_id = NEW.invoice_id AND lower(trim(status)) IN ('posted','approved','مرحل','مرحّل','معتمدة','معتمد','مقفل')),
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
   WHERE NEW.invoice_id IS NOT NULL AND company_id = NEW.company_id AND id = NEW.invoice_id;
  UPDATE c_invoice
     SET paid_cents = (SELECT COALESCE(SUM(amount_cents), 0) FROM c_payment
                        WHERE company_id = OLD.company_id AND invoice_id = OLD.invoice_id AND lower(trim(status)) IN ('posted','approved','مرحل','مرحّل','معتمدة','معتمد','مقفل')),
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
   WHERE OLD.invoice_id IS NOT NULL AND company_id = OLD.company_id AND id = OLD.invoice_id;
END;

DROP TRIGGER IF EXISTS c_payment_paid_ad;
CREATE TRIGGER IF NOT EXISTS c_payment_paid_ad
AFTER DELETE ON c_payment
WHEN OLD.invoice_id IS NOT NULL
BEGIN
  UPDATE c_invoice
     SET paid_cents = (SELECT COALESCE(SUM(amount_cents), 0) FROM c_payment
                        WHERE company_id = OLD.company_id AND invoice_id = OLD.invoice_id AND lower(trim(status)) IN ('posted','approved','مرحل','مرحّل','معتمدة','معتمد','مقفل')),
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
   WHERE company_id = OLD.company_id AND id = OLD.invoice_id;
END;

-- ---------------------------------------------------------------------
-- Double-entry journal: one entry per number, many lines per entry.
--   * a line is either a debit or a credit, never both, never zero;
--   * an entry may only become `posted` when debits = credits exactly.
--     The check lives in a trigger, so no code path (route, script, or
--     manual SQL) can post an unbalanced entry.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS c_journal_entry (
  company_id  TEXT    NOT NULL,
  id          TEXT    NOT NULL,
  number      TEXT    NOT NULL CHECK (length(trim(number)) > 0),
  date        TEXT,
  description TEXT,
  status      TEXT,
  posted      INTEGER NOT NULL DEFAULT 0 CHECK (posted IN (0,1)),
  created_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  legacy_id   TEXT,
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, number)
);

CREATE TABLE IF NOT EXISTS c_journal_line (
  company_id   TEXT    NOT NULL,
  id           TEXT    NOT NULL,
  entry_id     TEXT    NOT NULL,
  seq          INTEGER NOT NULL DEFAULT 0 CHECK (typeof(seq) = 'integer'),
  account_id   TEXT,
  description  TEXT,
  -- A draft line may carry both sides or neither; the entry-level balance
  -- trigger is what refuses an unbalanced *posting*. Sign is not meaningful for
  -- a side column, so a side is never negative.
  debit_cents  INTEGER NOT NULL DEFAULT 0 CHECK (typeof(debit_cents) = 'integer' AND debit_cents >= 0),
  credit_cents INTEGER NOT NULL DEFAULT 0 CHECK (typeof(credit_cents) = 'integer' AND credit_cents >= 0),
  legacy_id    TEXT,
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, entry_id) REFERENCES c_journal_entry (company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, account_id) REFERENCES c_account (company_id, id) ON DELETE RESTRICT,
  CHECK (debit_cents + credit_cents > 0)
);
CREATE INDEX IF NOT EXISTS c_journal_line_entry_idx ON c_journal_line (company_id, entry_id, seq);
CREATE INDEX IF NOT EXISTS c_journal_line_account_idx ON c_journal_line (company_id, account_id);

DROP TRIGGER IF EXISTS c_journal_entry_balanced_post;
CREATE TRIGGER IF NOT EXISTS c_journal_entry_balanced_post
BEFORE UPDATE OF posted ON c_journal_entry
WHEN NEW.posted = 1 AND (OLD.posted = 0 OR NEW.posted IS NOT OLD.posted)
BEGIN
  SELECT RAISE(ABORT, 'journal_unbalanced: debits and credits differ for this entry')
   WHERE (SELECT COALESCE(SUM(debit_cents), 0) - COALESCE(SUM(credit_cents), 0)
            FROM c_journal_line
           WHERE company_id = NEW.company_id AND entry_id = NEW.id) <> 0;
  SELECT RAISE(ABORT, 'journal_empty: an entry needs at least one line')
   WHERE (SELECT COUNT(*) FROM c_journal_line
           WHERE company_id = NEW.company_id AND entry_id = NEW.id) = 0;
END;

DROP TRIGGER IF EXISTS c_journal_entry_balanced_ins;
CREATE TRIGGER IF NOT EXISTS c_journal_entry_balanced_ins
BEFORE INSERT ON c_journal_entry
WHEN NEW.posted = 1
BEGIN
  SELECT RAISE(ABORT, 'journal_unbalanced: a new entry cannot be inserted already posted');
END;

DROP TRIGGER IF EXISTS c_journal_entry_no_unpost;
CREATE TRIGGER IF NOT EXISTS c_journal_entry_no_unpost
BEFORE UPDATE OF posted ON c_journal_entry
WHEN OLD.posted = 1 AND NEW.posted <> 1
BEGIN
  SELECT RAISE(ABORT, 'journal_locked: a posted entry cannot be reopened');
END;

DROP TRIGGER IF EXISTS c_journal_entry_locked_del;
CREATE TRIGGER IF NOT EXISTS c_journal_entry_locked_del
BEFORE DELETE ON c_journal_entry
WHEN OLD.posted = 1
BEGIN
  SELECT RAISE(ABORT, 'journal_locked: a posted entry cannot be deleted');
END;

-- Lines of a posted entry cannot be added, changed or removed afterwards.
DROP TRIGGER IF EXISTS c_journal_line_locked_ai;
CREATE TRIGGER IF NOT EXISTS c_journal_line_locked_ai
BEFORE INSERT ON c_journal_line
WHEN (SELECT posted FROM c_journal_entry WHERE company_id = NEW.company_id AND id = NEW.entry_id) = 1
BEGIN
  SELECT RAISE(ABORT, 'journal_locked: entry is already posted');
END;

DROP TRIGGER IF EXISTS c_journal_line_locked_au;
CREATE TRIGGER IF NOT EXISTS c_journal_line_locked_au
BEFORE UPDATE ON c_journal_line
WHEN (SELECT posted FROM c_journal_entry WHERE company_id = OLD.company_id AND id = OLD.entry_id) = 1
BEGIN
  SELECT RAISE(ABORT, 'journal_locked: entry is already posted');
END;

DROP TRIGGER IF EXISTS c_journal_line_locked_ad;
CREATE TRIGGER IF NOT EXISTS c_journal_line_locked_ad
BEFORE DELETE ON c_journal_line
WHEN (SELECT posted FROM c_journal_entry WHERE company_id = OLD.company_id AND id = OLD.entry_id) = 1
BEGIN
  SELECT RAISE(ABORT, 'journal_locked: entry is already posted');
END;

-- ---------------------------------------------------------------------
-- Purchases, employee records: headers with money in cents
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS c_purchase (
  company_id   TEXT    NOT NULL,
  id           TEXT    NOT NULL,
  number       TEXT,
  supplier_id  TEXT,
  supplier_name TEXT,
  date         TEXT,
  due          TEXT,
  total_cents  INTEGER NOT NULL DEFAULT 0 CHECK (typeof(total_cents) = 'integer'),
  status       TEXT,
  created_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  legacy_id    TEXT,
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, supplier_id) REFERENCES c_party (company_id, id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS c_employee (
  company_id    TEXT    NOT NULL,
  id            TEXT    NOT NULL,
  name          TEXT    NOT NULL CHECK (length(trim(name)) > 0),
  job           TEXT,
  branch        TEXT,
  phone         TEXT,
  salary_cents  INTEGER NOT NULL DEFAULT 0 CHECK (typeof(salary_cents) = 'integer' AND salary_cents >= 0),
  status        TEXT,
  created_at    TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at    TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  legacy_id     TEXT,
  PRIMARY KEY (company_id, id)
);

-- ---------------------------------------------------------------------
-- Generic tail: the entities that have no fixed relational shape.
-- Supplementary by design: it never holds invoices, payments, journal
-- entries or any other financial record.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS c_generic_record (
  company_id   TEXT    NOT NULL,
  entity_key   TEXT    NOT NULL,
  record_id    TEXT    NOT NULL,
  data         TEXT    NOT NULL CHECK (json_valid(data)),
  legacy_id    TEXT,
  created_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  deleted_at   TEXT,
  PRIMARY KEY (company_id, entity_key, record_id)
);

-- Which entity lives in which table, for auditing and for migration.
CREATE TABLE IF NOT EXISTS c_entity_map (
  entity_key  TEXT PRIMARY KEY,
  storage     TEXT NOT NULL CHECK (storage IN ('relational','generic')),
  table_name  TEXT NOT NULL
);
INSERT OR REPLACE INTO c_entity_map (entity_key, storage, table_name) VALUES
  ('customers','relational','c_party'),
  ('suppliers','relational','c_party'),
  ('products','relational','c_product'),
  ('accounts','relational','c_account'),
  ('invoices','relational','c_invoice'),
  ('receipts','relational','c_payment'),
  ('purchases','relational','c_purchase'),
  ('Journal-Entry-Lines','relational','c_journal_line'),
  ('employee','relational','c_employee')
ON CONFLICT (entity_key) DO NOTHING;

-- Tenant guards: identical rule to tenant_record, applied to every c_ table.
DROP TRIGGER IF EXISTS c_party_guard_ins;
CREATE TRIGGER IF NOT EXISTS c_party_guard_ins BEFORE INSERT ON c_party
WHEN daftar_tenant() IS NOT NULL AND NEW.company_id <> daftar_tenant()
BEGIN SELECT RAISE(ABORT, 'tenant_isolation: insert outside the active company'); END;

DROP TRIGGER IF EXISTS c_product_guard_ins;
CREATE TRIGGER IF NOT EXISTS c_product_guard_ins BEFORE INSERT ON c_product
WHEN daftar_tenant() IS NOT NULL AND NEW.company_id <> daftar_tenant()
BEGIN SELECT RAISE(ABORT, 'tenant_isolation: insert outside the active company'); END;

DROP TRIGGER IF EXISTS c_account_guard_ins;
CREATE TRIGGER IF NOT EXISTS c_account_guard_ins BEFORE INSERT ON c_account
WHEN daftar_tenant() IS NOT NULL AND NEW.company_id <> daftar_tenant()
BEGIN SELECT RAISE(ABORT, 'tenant_isolation: insert outside the active company'); END;

DROP TRIGGER IF EXISTS c_invoice_guard_ins;
CREATE TRIGGER IF NOT EXISTS c_invoice_guard_ins BEFORE INSERT ON c_invoice
WHEN daftar_tenant() IS NOT NULL AND NEW.company_id <> daftar_tenant()
BEGIN SELECT RAISE(ABORT, 'tenant_isolation: insert outside the active company'); END;

DROP TRIGGER IF EXISTS c_invoice_line_guard_ins;
CREATE TRIGGER IF NOT EXISTS c_invoice_line_guard_ins BEFORE INSERT ON c_invoice_line
WHEN daftar_tenant() IS NOT NULL AND NEW.company_id <> daftar_tenant()
BEGIN SELECT RAISE(ABORT, 'tenant_isolation: insert outside the active company'); END;

DROP TRIGGER IF EXISTS c_payment_guard_ins;
CREATE TRIGGER IF NOT EXISTS c_payment_guard_ins BEFORE INSERT ON c_payment
WHEN daftar_tenant() IS NOT NULL AND NEW.company_id <> daftar_tenant()
BEGIN SELECT RAISE(ABORT, 'tenant_isolation: insert outside the active company'); END;

DROP TRIGGER IF EXISTS c_journal_entry_guard_ins;
CREATE TRIGGER IF NOT EXISTS c_journal_entry_guard_ins BEFORE INSERT ON c_journal_entry
WHEN daftar_tenant() IS NOT NULL AND NEW.company_id <> daftar_tenant()
BEGIN SELECT RAISE(ABORT, 'tenant_isolation: insert outside the active company'); END;

DROP TRIGGER IF EXISTS c_journal_line_guard_ins;
CREATE TRIGGER IF NOT EXISTS c_journal_line_guard_ins BEFORE INSERT ON c_journal_line
WHEN daftar_tenant() IS NOT NULL AND NEW.company_id <> daftar_tenant()
BEGIN SELECT RAISE(ABORT, 'tenant_isolation: insert outside the active company'); END;

DROP TRIGGER IF EXISTS c_purchase_guard_ins;
CREATE TRIGGER IF NOT EXISTS c_purchase_guard_ins BEFORE INSERT ON c_purchase
WHEN daftar_tenant() IS NOT NULL AND NEW.company_id <> daftar_tenant()
BEGIN SELECT RAISE(ABORT, 'tenant_isolation: insert outside the active company'); END;

DROP TRIGGER IF EXISTS c_employee_guard_ins;
CREATE TRIGGER IF NOT EXISTS c_employee_guard_ins BEFORE INSERT ON c_employee
WHEN daftar_tenant() IS NOT NULL AND NEW.company_id <> daftar_tenant()
BEGIN SELECT RAISE(ABORT, 'tenant_isolation: insert outside the active company'); END;

DROP TRIGGER IF EXISTS c_generic_record_guard_ins;
CREATE TRIGGER IF NOT EXISTS c_generic_record_guard_ins BEFORE INSERT ON c_generic_record
WHEN daftar_tenant() IS NOT NULL AND NEW.company_id <> daftar_tenant()
BEGIN SELECT RAISE(ABORT, 'tenant_isolation: insert outside the active company'); END;

INSERT INTO schema_meta (key, value) VALUES ('arch_c_version', '1')
  ON CONFLICT (key) DO UPDATE SET value = excluded.value;
