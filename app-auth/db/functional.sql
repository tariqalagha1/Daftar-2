-- ---------------------------------------------------------------------------
-- DAFTAR2-FUNC-001 — additive functional schema (no certified table is altered)
--
-- Everything here is new: the Architecture C tables in db/arch-c.sql keep their
-- exact shape, constraints and triggers.  This file is executed by migrate()
-- after arch-c.sql, and every statement is idempotent so a restart is a no-op.
-- ---------------------------------------------------------------------------

-- Where a business document (invoice / credit note / receipt / purchase) was
-- posted to the general ledger.  Keeping the link in its own table means a
-- document can be posted exactly once, a second post is recognised instead of
-- duplicated, and the ledger keeps a traceable source for every entry.
CREATE TABLE IF NOT EXISTS c_doc_post (
  company_id   TEXT NOT NULL,
  kind         TEXT NOT NULL,              -- invoice | credit_note | receipt | purchase
  doc_id       TEXT NOT NULL,              -- id in the source table
  doc_number   TEXT,
  entry_number TEXT NOT NULL,              -- c_journal_entry.number
  total_cents  INTEGER NOT NULL CHECK (typeof(total_cents) = 'integer'),
  vat_cents    INTEGER NOT NULL DEFAULT 0 CHECK (typeof(vat_cents) = 'integer'),
  posted_on    TEXT,
  posted_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (company_id, kind, doc_id)
);
CREATE INDEX IF NOT EXISTS c_doc_post_entry_idx ON c_doc_post (company_id, entry_number);

-- Purchase invoices carry a gross total in the certified table.  The tax split
-- a VAT return needs lives here so the certified c_purchase row is untouched.
CREATE TABLE IF NOT EXISTS c_purchase_tax (
  company_id     TEXT NOT NULL,
  id             TEXT NOT NULL,
  subtotal_cents INTEGER NOT NULL DEFAULT 0 CHECK (typeof(subtotal_cents) = 'integer'),
  vat_cents      INTEGER NOT NULL DEFAULT 0 CHECK (typeof(vat_cents) = 'integer'),
  vat_rate_ppm   INTEGER NOT NULL DEFAULT 0 CHECK (typeof(vat_rate_ppm) = 'integer'),
  PRIMARY KEY (company_id, id)
);

-- Tenant guards for the new tables, same shape as the certified ones.
CREATE TRIGGER IF NOT EXISTS c_doc_post_guard_ins BEFORE INSERT ON c_doc_post
WHEN daftar_tenant() IS NOT NULL AND NEW.company_id <> daftar_tenant()
BEGIN SELECT RAISE(ABORT, 'tenant_isolation: insert outside the active company'); END;

CREATE TRIGGER IF NOT EXISTS c_doc_post_guard_upd BEFORE UPDATE ON c_doc_post
WHEN daftar_tenant() IS NOT NULL AND NEW.company_id <> daftar_tenant()
BEGIN SELECT RAISE(ABORT, 'tenant_isolation: write outside the active company'); END;

CREATE TRIGGER IF NOT EXISTS c_purchase_tax_guard_ins BEFORE INSERT ON c_purchase_tax
WHEN daftar_tenant() IS NOT NULL AND NEW.company_id <> daftar_tenant()
BEGIN SELECT RAISE(ABORT, 'tenant_isolation: insert outside the active company'); END;

CREATE TRIGGER IF NOT EXISTS c_purchase_tax_guard_upd BEFORE UPDATE ON c_purchase_tax
WHEN daftar_tenant() IS NOT NULL AND NEW.company_id <> daftar_tenant()
BEGIN SELECT RAISE(ABORT, 'tenant_isolation: write outside the active company'); END;

-- ---------------------------------------------------------------------------
-- Inventory: stock movements and moving-average cost (FUNC-001, additive)
--
-- A posted sale takes quantity out of stock, a posted purchase puts it back,
-- and a void puts it back to where it was.  The movement ledger is the audit
-- trail; c_product.qty_milli is the running on-hand figure every screen reads,
-- and both change inside the same transaction as the document.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS c_stock_move (
  company_id      TEXT    NOT NULL,
  id              TEXT    NOT NULL,
  product_id      TEXT    NOT NULL,
  kind            TEXT    NOT NULL,             -- sale | sale_void | purchase
  doc_id          TEXT    NOT NULL,
  qty_milli       INTEGER NOT NULL CHECK (typeof(qty_milli) = 'integer' AND qty_milli <> 0),
  unit_cost_cents INTEGER NOT NULL DEFAULT 0 CHECK (typeof(unit_cost_cents) = 'integer'),
  at              TEXT,
  created_at      TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, product_id) REFERENCES c_product (company_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX IF NOT EXISTS c_stock_move_doc_idx ON c_stock_move (company_id, kind, doc_id, product_id);
CREATE INDEX IF NOT EXISTS c_stock_move_product_idx ON c_stock_move (company_id, product_id, at);

-- Moving-average cost per product: value_cents / qty_milli is the unit cost the
-- next sale relieves.  Kept in its own table because the certified c_product
-- table has no cost column and its shape may not change.
CREATE TABLE IF NOT EXISTS c_stock_cost (
  company_id  TEXT    NOT NULL,
  product_id  TEXT    NOT NULL,
  qty_milli   INTEGER NOT NULL DEFAULT 0 CHECK (typeof(qty_milli) = 'integer'),
  value_cents INTEGER NOT NULL DEFAULT 0 CHECK (typeof(value_cents) = 'integer'),
  updated_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (company_id, product_id)
);

-- Purchase invoices carry a single gross total in the certified table, so their
-- line detail (product, quantity, unit price) lives here.
CREATE TABLE IF NOT EXISTS c_purchase_line (
  company_id       TEXT    NOT NULL,
  id               TEXT    NOT NULL,
  purchase_id      TEXT    NOT NULL,
  seq              INTEGER NOT NULL DEFAULT 0 CHECK (typeof(seq) = 'integer'),
  product_id       TEXT,
  description      TEXT,
  qty_milli        INTEGER NOT NULL CHECK (typeof(qty_milli) = 'integer' AND qty_milli > 0),
  unit_price_cents INTEGER NOT NULL CHECK (typeof(unit_price_cents) = 'integer' AND unit_price_cents >= 0),
  vat_rate_ppm     INTEGER NOT NULL DEFAULT 0 CHECK (vat_rate_ppm BETWEEN 0 AND 1000000),
  net_cents        INTEGER NOT NULL CHECK (typeof(net_cents) = 'integer'),
  vat_cents        INTEGER NOT NULL CHECK (typeof(vat_cents) = 'integer'),
  total_cents      INTEGER NOT NULL CHECK (typeof(total_cents) = 'integer'),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, purchase_id) REFERENCES c_purchase (company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, product_id) REFERENCES c_product (company_id, id) ON DELETE RESTRICT,
  CHECK (total_cents = net_cents + vat_cents)
);
CREATE INDEX IF NOT EXISTS c_purchase_line_parent_idx ON c_purchase_line (company_id, purchase_id, seq);

CREATE TRIGGER IF NOT EXISTS c_stock_move_guard_ins BEFORE INSERT ON c_stock_move
WHEN daftar_tenant() IS NOT NULL AND NEW.company_id <> daftar_tenant()
BEGIN SELECT RAISE(ABORT, 'tenant_isolation: insert outside the active company'); END;

CREATE TRIGGER IF NOT EXISTS c_stock_move_guard_upd BEFORE UPDATE ON c_stock_move
WHEN daftar_tenant() IS NOT NULL AND NEW.company_id <> daftar_tenant()
BEGIN SELECT RAISE(ABORT, 'tenant_isolation: write outside the active company'); END;

CREATE TRIGGER IF NOT EXISTS c_stock_cost_guard_ins BEFORE INSERT ON c_stock_cost
WHEN daftar_tenant() IS NOT NULL AND NEW.company_id <> daftar_tenant()
BEGIN SELECT RAISE(ABORT, 'tenant_isolation: insert outside the active company'); END;

CREATE TRIGGER IF NOT EXISTS c_purchase_line_guard_ins BEFORE INSERT ON c_purchase_line
WHEN daftar_tenant() IS NOT NULL AND NEW.company_id <> daftar_tenant()
BEGIN SELECT RAISE(ABORT, 'tenant_isolation: insert outside the active company'); END;

CREATE TRIGGER IF NOT EXISTS c_purchase_line_guard_upd BEFORE UPDATE ON c_purchase_line
WHEN daftar_tenant() IS NOT NULL AND NEW.company_id <> daftar_tenant()
BEGIN SELECT RAISE(ABORT, 'tenant_isolation: write outside the active company'); END;
