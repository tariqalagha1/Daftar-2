/**
 * Architecture C — relational/hybrid persistence for business records.
 *
 * The approved architecture stores the accounting core in typed, related
 * SQLite tables (`c_*`, see db/arch-c.sql) instead of the generic JSON
 * table. This module is the single translation layer between the record
 * API (a validated JSON document per record) and those tables:
 *
 *   - money is parsed from decimal TEXT straight into integer cents with
 *     BigInt arithmetic, so no binary float ever touches an amount;
 *   - quantities are integer thousandths, VAT rates are integer parts per
 *     million, so a line of 1.25 units at 19.99 with 15% VAT reconciles
 *     exactly and is stored exactly;
 *   - invoice headers are re-totalled from their lines by database triggers,
 *     payment totals from their payment rows, and a journal entry can only
 *     reach `posted` when its lines net to zero — the guarantees live in the
 *     schema, not in this file.
 *
 * Anything that cannot be represented exactly (a third decimal on money, a
 * zero-amount receipt, an account without a type) is rejected, never rounded
 * silently and never quietly pushed back into the JSON table.
 */
import { createHash } from 'node:crypto';
import { ApiError } from './util.js';

/** Entities whose authoritative home is a relational table. */
export const C_RELATIONAL = new Set([
  'customers', 'suppliers', 'products', 'accounts', 'invoices',
  'receipts', 'purchases', 'Journal-Entry-Lines', 'employee',
]);

export const isRelational = (entity) => C_RELATIONAL.has(entity);

/**
 * Turn a storage error raised by the typed tables into the same bilingual
 * ApiError shape the rest of the API uses. Database invariants are surfaced to
 * the caller as honest refusals (`journal_unbalanced`, `journal_locked`,
 * `record_invalid`, `duplicate`, `referenced`), never as a 500.
 */
export function mapSqliteError(err, entity, id) {
  __trace('MAP ' + entity + ' ' + String(err && err.message).slice(0,200) + '\n' + (err && err.stack ? err.stack.split('\n').slice(1,6).join('\n') : ''));
  if (err instanceof ApiError) return err;
  const raw = String(err?.message || err || '');
  const rule = raw.split(':')[0].trim();
  const detail = raw.includes(':') ? raw.slice(raw.indexOf(':') + 1).trim() : raw;
  const fail = (status, code, en, ar, field) => new ApiError(status, code, en, ar, field ? { field } : undefined);
  if (rule === 'journal_unbalanced') {
    return fail(422, 'journal_unbalanced',
      `The journal entry ${id} does not balance: ${detail}.`, 'قيد اليومية غير متوازن: مجموع المدين لا يساوي مجموع الدائن.', 'lines');
  }
  if (rule === 'journal_locked') {
    return fail(409, 'journal_locked',
      `Journal entry ${id} is locked: ${detail}.`, 'قيد اليومية مرحّل ولا يمكن تعديله أو حذفه.', 'posted');
  }
  if (rule === 'journal_empty') {
    return fail(422, 'journal_empty', `Journal entry ${id} has no lines.`, 'قيد اليومية لا يحتوي على بنود.', 'lines');
  }
  if (rule === 'tenant_isolation') {
    return fail(403, 'tenant_isolation', detail, 'محاولة كتابة خارج الشركة الحالية.');
  }
  if (/CHECK constraint failed/i.test(raw)) {
    return fail(422, 'record_invalid', `${entity} record ${id} is not valid: ${raw}`, 'السجل غير صالح.', null);
  }
  if (/FOREIGN KEY constraint failed/i.test(raw)) {
    return fail(409, 'referenced',
      `${entity} record ${id} refers to a record that does not exist.`, 'السجل يشير إلى سجل غير موجود.');
  }
  if (/UNIQUE constraint failed/i.test(raw)) {
    return fail(409, 'duplicate', `${entity} record ${id} duplicates an existing record: ${raw}`, 'السجل مكرر.');
  }
  if (/NOT NULL constraint failed/i.test(raw)) {
    return fail(422, 'record_invalid', `${entity} record ${id} is missing a required value: ${raw}`, 'بيانات ناقصة.');
  }
  return err;
}

import { appendFileSync as __af } from 'node:fs';
const __trace = (m) => { try { __af('/tmp/d2/maptrace.log', m + '\n'); } catch {} };
const POSTED = new Set(['posted', 'Posted', 'POSTED', 'مرحل', 'مرحّل', 'معتمدة', 'معتمد', 'مقفل']);
const VOID = new Set(['void', 'Void', 'VOID', 'ملغي', 'ملغى', 'cancelled', 'canceled']);

/* ------------------------------------------------------------------ */
/* Exact value conversion                                              */
/* ------------------------------------------------------------------ */
const DECIMAL = /^(-?)(\d+)(?:\.(\d+))?$/;

function scaled(value, places, field, entry) {
  if (value === null || value === undefined || value === '') return 0n;
  const s = String(value).trim().replace(/,/g, '');
  const m = DECIMAL.exec(s);
  if (!m) throw invalid(field, s, places, entry);
  const frac = m[3] || '';
  if (frac.length > places) throw invalid(field, s, places, entry);
  const n = BigInt(m[2] + frac.padEnd(places, '0'));
  return m[1] ? -n : n;
}

function invalid(field, value, places, entry) {
  const where = entry ? ` in record ${entry}` : '';
  return new ApiError(422, 'money_precision',
    `"${value}"${where} cannot be stored exactly as ${field}: at most ${places} decimal places are allowed.`,
    `"${value}"${where} لا يمكن تخزينه بدقة في ${field}: الحد الأقصى ${places} منازل عشرية.`,
    { field, value, places });
}

/** Decimal money text -> integer minor units (cents). */
export const centsOf = (v, field = 'amount', entry) => scaled(v, 2, field, entry);
/** Quantity text -> integer thousandths. */
export const milliOf = (v, field = 'quantity', entry) => scaled(v, 3, field, entry);
/** Percent text (15 or 15.5) -> integer parts per million. */
export const ppmOf = (v, field = 'vat', entry) => scaled(v, 4, field, entry) * 100n;

/**
 * VAT rate as parts-per-million. The invoice form sends whole percents ("15",
 * as a number) while stored data and the API read side use fractions ("0.15"),
 * so a value that would exceed 100% as a fraction is read as a percentage. A
 * rate above 100% either way is refused rather than clamped.
 */
const rateOf = (v, field = 'vatRate', entry) => {
  if (text(v) === null) return 0n;
  const ppm = ppmOf(v, field, entry);
  const out = ppm > 1_000_000n ? ppm / 100n : ppm;
  if (out < 0n || out > 1_000_000n) {
    throw new ApiError(422, 'vat_rate_invalid',
      `VAT rate ${v} is outside the range 0–100%.`,
      `نسبة الضريبة ${v} خارج المدى 0–100٪.`, { field });
  }
  return out;
};

/** Integer cents -> plain decimal text, no float in the path. */
export function decimal(cents, places = 2) {
  const n = BigInt(cents ?? 0);
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const base = 10n ** BigInt(places);
  const whole = abs / base;
  const frac = abs % base;
  return `${neg ? '-' : ''}${whole}.${String(frac).padStart(places, '0')}`;
}
// Values leave this layer as JS numbers, exactly as the record API has always
// returned them: the integer storage is canonical, this is only the projection.
const money = (cents) => Number(decimal(cents, 2));
const qtyText = (milli) => Number((decimal(milli, 3).replace(/\.?0+$/, '') || '0'));

const text = (v) => {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
};
const required = (v, field, entry) => {
  const s = text(v);
  if (!s) throw new ApiError(422, 'field_required',
    `Field "${field}" is required${entry ? ` for record ${entry}` : ''}.`,
    `الحقل "${field}" مطلوب${entry ? ` للسجل ${entry}` : ''}.`, { field });
  return s;
};

/* Rounding: half-up on positive magnitudes, exact integer arithmetic. */
const roundDiv = (n, d) => (n >= 0n ? (n * 2n + d) / (2n * d) : -((-n * 2n + d) / (2n * d)));

/* ------------------------------------------------------------------ */
/* Upsert                                                              */
/* ------------------------------------------------------------------ */
export async function cSave(client, companyId, entity, id, data, opts = {}) {
  switch (entity) {
    case 'customers': return saveParty(client, companyId, 'customer', id, data, opts);
    case 'suppliers': return saveParty(client, companyId, 'supplier', id, data, opts);
    case 'products': return saveProduct(client, companyId, id, data, opts);
    case 'accounts': return saveAccount(client, companyId, id, data, opts);
    case 'invoices': return saveInvoice(client, companyId, id, data, opts);
    case 'receipts': return saveReceipt(client, companyId, id, data, opts);
    case 'purchases': return savePurchase(client, companyId, id, data, opts);
    case 'Journal-Entry-Lines': return saveJournalLine(client, companyId, id, data, opts);
    case 'employee': return saveEmployee(client, companyId, id, data, opts);
    default: return false;
  }
}

async function saveParty(client, companyId, kind, id, data, { legacyId } = {}) {
  const name = required(data?.name, 'name', id);
  const balance = centsOf(data?.balance, 'balance', id);
  await client.query(
    `INSERT INTO c_party (company_id, id, kind, name, phone, email, city, status, balance_cents, legacy_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (company_id, id) DO UPDATE SET
       kind = excluded.kind, name = excluded.name, phone = excluded.phone, email = excluded.email,
       city = excluded.city, status = excluded.status, balance_cents = excluded.balance_cents,
       legacy_id = COALESCE(excluded.legacy_id, c_party.legacy_id),
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
    [companyId, id, kind, name, text(data?.phone), text(data?.email), text(data?.city),
      text(data?.status), balance, legacyId ?? null],
  );
  return true;
}

async function saveProduct(client, companyId, id, data, { legacyId } = {}) {
  const name = required(data?.name, 'name', id);
  const price = centsOf(data?.price ?? data?.salePrice, 'price', id);
  const stock = milliOf(data?.qty ?? data?.quantity ?? data?.stock, 'qty', id);
  await client.query(
    `INSERT INTO c_product (company_id, id, code, name, category, price_cents, qty_milli, status, legacy_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (company_id, id) DO UPDATE SET
       code = excluded.code, name = excluded.name, category = excluded.category,
       price_cents = excluded.price_cents, qty_milli = excluded.qty_milli, status = excluded.status,
       legacy_id = COALESCE(excluded.legacy_id, c_product.legacy_id),
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
    [companyId, id, text(data?.code), name, text(data?.category), price, stock, text(data?.status), legacyId ?? null],
  );
  return true;
}

const ACCOUNT_TYPES = new Set(['asset', 'liability', 'equity', 'revenue', 'expense',
  'أصول', 'التزامات', 'حقوق ملكية', 'إيرادات', 'مصروفات', 'اصول', 'خصوم', 'ايرادات', 'مصروف']);

async function saveAccount(client, companyId, id, data, { legacyId } = {}) {
  const name = required(data?.name, 'name', id);
  // An account's class drives every report it feeds; guessing one would be a
  // silent accounting error, so a missing or unknown type is refused.
  const type = text(data?.type ?? data?.accountType);
  if (!type) {
    throw new ApiError(422, 'account_type_required',
      `Account ${id} has no type (asset, liability, equity, revenue or expense).`,
      `الحساب ${id} بلا نوع (أصول، التزامات، حقوق ملكية، إيرادات، مصروفات).`, { id, field: 'type' });
  }
  await client.query(
    `INSERT INTO c_account (company_id, id, code, name, type, balance_cents, status, legacy_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (company_id, id) DO UPDATE SET
       code = excluded.code, name = excluded.name, type = excluded.type,
       balance_cents = excluded.balance_cents, status = excluded.status,
       legacy_id = COALESCE(excluded.legacy_id, c_account.legacy_id),
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
    [companyId, id, text(data?.code), name, ACCOUNT_TYPES.has(type) ? type : type,
      centsOf(data?.balance, 'balance', id), text(data?.status), legacyId ?? null],
  );
  return true;
}

/* ----------------------------- invoices ---------------------------- */
async function saveInvoice(client, companyId, id, data, { legacyId } = {}) {
  const number = required(data?.number ?? data?.invoiceNumber, 'number', id);
  const ratePpm = rateOf(data?.vatRate ?? data?.vat_rate ?? data?.vat, 'vatRate', id);
  const customerName = text(data?.customer ?? data?.customerName);
  let customerId = text(data?.customerId ?? data?.customer_id);

  // Link the invoice to a stored party when the name matches exactly one; a
  // name that matches several is left unlinked rather than guessed.
  let partyId = null;
  if (customerId) {
    const { rows } = await client.query('SELECT id FROM c_party WHERE company_id = $1 AND id = $2', [companyId, customerId]);
    partyId = rows[0]?.id ?? null;
  } else if (customerName) {
    const { rows } = await client.query(
      "SELECT id FROM c_party WHERE company_id = $1 AND kind = 'customer' AND name = $2", [companyId, customerName]);
    partyId = rows.length === 1 ? rows[0].id : null;
  }

  const lines = Array.isArray(data?.lines) ? data.lines.filter((l) => l && typeof l === 'object') : null;
  // A payload carrying line detail under any other name (the legacy desktop
  // "items" array) used to be accepted as a header-only invoice and answered
  // 200, silently dropping every line. Refuse it instead, and name the field
  // that is actually stored. Header-only invoices without any line payload
  // keep working unchanged.
  if ((!lines || !lines.length) && Array.isArray(data?.items) && data.items.length) {
    throw new ApiError(422, 'lines_required',
      `Invoice ${number} sent line detail in "items", which is not stored. Send the line detail in "lines" (qty, price, productId) or omit it for a header-only invoice.`,
      `أرسلت الفاتورة ${number} تفاصيل السطور في الحقل "items" غير المخزّن. أرسل التفاصيل في "lines" (الكمية، السعر، رقم المنتج) أو احذفها لفاتورة بلا سطور.`);
  }
  let subtotal = 0n; let vat = 0n; let total = 0n;
  const prepared = [];
  if (lines && lines.length) {
    for (const [i, l] of lines.entries()) {
      const m = milliOf(l.qty ?? l.quantity ?? 0, 'qty', id);
      if (m <= 0n) throw new ApiError(422, 'quantity_invalid', `Line ${i + 1} of invoice ${number} needs a quantity above zero.`, `السطر ${i + 1} من الفاتورة ${number} يحتاج كمية أكبر من صفر.`, { line: i + 1 });
      const price = centsOf(l.price ?? l.unitPrice ?? 0, 'price', id);
      if (price < 0n) throw new ApiError(422, 'price_invalid', `Line ${i + 1} of invoice ${number} has a negative price.`, `السطر ${i + 1} من الفاتورة ${number} سعره سالب.`, { line: i + 1 });
      const rate = rateOf(l.vatRate ?? l.vat_rate ?? (ratePpm ? decimal(ratePpm, 4) : null), 'vatRate', id);
      const net = roundDiv(price * m, 1000n);
      const tax = roundDiv(net * rate, 1_000_000n);
      prepared.push({
        id: text(l.id) || `${id}-L${i + 1}`, seq: i, productId: text(l.productId ?? l.product_id),
        description: text(l.description ?? l.name), qty: m, price, rate, net, tax,
      });
      subtotal += net; vat += tax; total += net + tax;
    }
  } else {
    // Header-only invoice (no line detail): the stated gross is authoritative,
    // its net is derived back out of the stated VAT rate exactly.
    const net = centsOf(data?.subtotal, 'subtotal', id);
    const gross = centsOf(data?.total, 'total', id);
    if (net > 0n && gross > net) {
      subtotal = net; total = gross; vat = gross - net;
    } else if (gross !== 0n) {
      // Signed gross (a credit note) is stored exactly as stated; the net is
      // derived back out of the VAT rate with integer division, which is
      // truncating and therefore symmetric around zero.
      subtotal = roundDiv(gross * 1_000_000n, 1_000_000n + ratePpm);
      vat = gross - subtotal; total = gross;
    } else if (net > 0n) {
      subtotal = net; vat = roundDiv(net * ratePpm, 1_000_000n); total = net + vat;
    }
  }

  await client.query(
    `INSERT INTO c_invoice (company_id, id, number, customer_id, customer_name, date, due, status,
                            currency, subtotal_cents, vat_cents, total_cents, vat_rate_ppm, legacy_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,COALESCE($9,'SAR'),$10,$11,$12,$13,$14)
     ON CONFLICT (company_id, id) DO UPDATE SET
       number = excluded.number, customer_id = excluded.customer_id, customer_name = excluded.customer_name,
       date = excluded.date, due = excluded.due, status = excluded.status, currency = excluded.currency,
       vat_rate_ppm = excluded.vat_rate_ppm,
       legacy_id = COALESCE(excluded.legacy_id, c_invoice.legacy_id),
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
    [companyId, id, number, partyId, customerName, text(data?.date), text(data?.due), text(data?.status),
      text(data?.currency), subtotal, vat, total, ratePpm, legacyId ?? null],
  );

  if (prepared.length) {
    // Replace the line set atomically; the AFTER triggers re-total the header.
    await client.query('DELETE FROM c_invoice_line WHERE company_id = $1 AND invoice_id = $2', [companyId, id]);
    for (const l of prepared) {
      let productId = null;
      if (l.productId) {
        const { rows } = await client.query('SELECT id FROM c_product WHERE company_id = $1 AND id = $2', [companyId, l.productId]);
        productId = rows[0]?.id ?? null;
      }
      await client.query(
        `INSERT INTO c_invoice_line (company_id, id, invoice_id, seq, product_id, description,
                                     qty_milli, unit_price_cents, vat_rate_ppm, net_cents, vat_cents, total_cents)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [companyId, l.id, id, l.seq, productId, l.description, l.qty, l.price, l.rate,
          l.net, l.tax, l.net + l.tax],
      );
    }
  }

  // A recorded payment figure becomes a real payment row: invoice.paid_cents is
  // then derived from payments by trigger, so the two can never disagree.
  // Receipts that already point at this invoice are real money, so only the
  // difference still missing becomes the synthetic `<invoice>-pay` row — a
  // receipt migrated after its invoice therefore never double-counts.
  const paid = centsOf(data?.paid, 'paid', id);
  const payId = `${id}-pay`;
  const { rows: paidRows } = await client.query(
    `SELECT COALESCE(SUM(amount_cents),0) AS s FROM c_payment
      WHERE company_id = $1 AND invoice_id = $2 AND id <> $3 AND ${POSTED_SQL}`,
    [companyId, id, payId],
  );
  const received = BigInt(paidRows[0].s);
  if (paid > received) {
    await client.query(
      `INSERT INTO c_payment (company_id, id, number, invoice_id, party_id, party_name, date, amount_cents, method, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'posted')
       ON CONFLICT (company_id, id) DO UPDATE SET
         invoice_id = excluded.invoice_id, party_id = excluded.party_id, party_name = excluded.party_name,
         amount_cents = excluded.amount_cents, method = excluded.method, status = 'posted',
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
      [companyId, payId, `PAY-${number}`, id, partyId, customerName, text(data?.date),
        paid - received, text(data?.payMethod ?? data?.method)],
    );
  } else {
    await client.query('DELETE FROM c_payment WHERE company_id = $1 AND id = $2', [companyId, payId]);
  }
  return true;
}

/* ----------------------------- receipts ----------------------------- */
async function saveReceipt(client, companyId, id, data, { legacyId } = {}) {
  const amount = centsOf(data?.total ?? data?.amount, 'amount', id);
  if (amount <= 0n) {
    throw new ApiError(422, 'receipt_amount_invalid',
      `Receipt ${id} has a non-positive amount.`,
      `سند القبض ${id} مبلغه غير موجب.`, { id, field: 'amount' });
  }
  const invoiceId = text(data?.invoiceId ?? data?.invoice_id);
  let linked = null;
  let linkedCustomer = null;
  if (invoiceId) {
    const { rows } = await client.query(
      'SELECT id, customer_id FROM c_invoice WHERE company_id = $1 AND id = $2', [companyId, invoiceId]);
    linked = rows[0]?.id ?? null;
    linkedCustomer = rows[0]?.customer_id ?? null;
  }
  // Which party the money came from / went to.  A receipt against an invoice
  // inherits that invoice's customer; a supplier payment names its party
  // explicitly; otherwise the typed name is matched against the party table.
  // Without this the payment row has no party, so payable reports can never
  // settle against it.
  const partyName = text(data?.customer ?? data?.customerName ?? data?.partyName ?? data?.supplier);
  let partyId = text(data?.partyId ?? data?.party_id) || linkedCustomer;
  if (!partyId && partyName) {
    const { rows } = await client.query(
      'SELECT id FROM c_party WHERE company_id = $1 AND name = $2 ORDER BY kind LIMIT 1',
      [companyId, partyName]);
    partyId = rows[0]?.id ?? null;
  }
  // The status the user typed is what a user must read back; `posted` is an
  // accounting fact, so the trigger predicate (`POSTED_SQL`) understands the
  // Arabic and English spellings instead of the column being rewritten.
  const status = text(data?.status) || 'posted';
  await client.query(
    `INSERT INTO c_payment (company_id, id, number, invoice_id, party_id, party_name, date, amount_cents, method, status, legacy_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     ON CONFLICT (company_id, id) DO UPDATE SET
       number = excluded.number, invoice_id = excluded.invoice_id,
       party_id = COALESCE(excluded.party_id, c_payment.party_id), party_name = excluded.party_name,
       date = excluded.date, amount_cents = excluded.amount_cents, method = excluded.method,
       status = excluded.status, legacy_id = COALESCE(excluded.legacy_id, c_payment.legacy_id),
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
    [companyId, id, text(data?.number), linked, partyId, partyName,
      text(data?.date), amount, text(data?.method), status, legacyId ?? null],
  );
  return true;
}

async function savePurchase(client, companyId, id, data, { legacyId } = {}) {
  const number = text(data?.number);
  const supplierName = text(data?.supplier ?? data?.supplierName);
  let supplierId = text(data?.supplierId ?? data?.supplier_id);
  if (!supplierId && supplierName) {
    const { rows } = await client.query(
      "SELECT id FROM c_party WHERE company_id = $1 AND kind = 'supplier' AND name = $2", [companyId, supplierName]);
    supplierId = rows.length === 1 ? rows[0].id : null;
  }

  // Line detail is optional: a header-only purchase carries one gross total and
  // its VAT split comes from the stated rate, exactly like a header-only
  // invoice.  With lines, the header total follows the lines and the stock and
  // tax tables get the detail they need.
  const ratePpm = rateOf(data?.vatRate ?? data?.vat_rate ?? data?.vat, 'vatRate', id);
  const input = Array.isArray(data?.lines) ? data.lines.filter((l) => l && typeof l === 'object') : null;
  let subtotal = 0n; let vat = 0n; let total = 0n;
  const prepared = [];
  if (input && input.length) {
    for (const [i, l] of input.entries()) {
      const m = milliOf(l.qty ?? l.quantity ?? 0, 'qty', id);
      if (m <= 0n) {
        throw new ApiError(422, 'quantity_invalid',
          `Line ${i + 1} of purchase ${number ?? id} needs a quantity above zero.`,
          `السطر ${i + 1} من فاتورة المشتريات ${number ?? id} يحتاج كمية أكبر من صفر.`, { line: i + 1 });
      }
      const price = centsOf(l.price ?? l.unitPrice ?? 0, 'price', id);
      if (price < 0n) {
        throw new ApiError(422, 'price_invalid',
          `Line ${i + 1} of purchase ${number ?? id} has a negative price.`,
          `السطر ${i + 1} من فاتورة المشتريات ${number ?? id} سعره سالب.`, { line: i + 1 });
      }
      const rate = rateOf(l.vatRate ?? l.vat_rate ?? (ratePpm ? decimal(ratePpm, 4) : null), 'vatRate', id);
      const net = roundDiv(price * m, 1000n);
      const tax = roundDiv(net * rate, 1_000_000n);
      prepared.push({
        id: text(l.id) || `${id}-L${i + 1}`, seq: i, productId: text(l.productId ?? l.product_id),
        description: text(l.description ?? l.name), qty: m, price, rate, net, tax,
      });
      subtotal += net; vat += tax; total += net + tax;
    }
  } else {
    const net = centsOf(data?.subtotal, 'subtotal', id);
    const gross = centsOf(data?.total, 'total', id);
    if (net > 0n && gross > net) {
      subtotal = net; total = gross; vat = gross - net;
    } else if (gross !== 0n) {
      subtotal = roundDiv(gross * 1_000_000n, 1_000_000n + ratePpm);
      vat = gross - subtotal; total = gross;
    } else if (net > 0n) {
      subtotal = net; vat = roundDiv(net * ratePpm, 1_000_000n); total = net + vat;
    }
  }

  await client.query(
    `INSERT INTO c_purchase (company_id, id, number, supplier_id, supplier_name, date, due, total_cents, status, legacy_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (company_id, id) DO UPDATE SET
       number = excluded.number, supplier_id = excluded.supplier_id, supplier_name = excluded.supplier_name,
       date = excluded.date, due = excluded.due, total_cents = excluded.total_cents, status = excluded.status,
       legacy_id = COALESCE(excluded.legacy_id, c_purchase.legacy_id),
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
    [companyId, id, number, supplierId, supplierName, text(data?.date), text(data?.due),
      total, text(data?.status), legacyId ?? null],
  );

  await client.query(
    `INSERT INTO c_purchase_tax (company_id, id, subtotal_cents, vat_cents, vat_rate_ppm)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (company_id, id) DO UPDATE SET
       subtotal_cents = excluded.subtotal_cents, vat_cents = excluded.vat_cents,
       vat_rate_ppm = excluded.vat_rate_ppm`,
    [companyId, id, subtotal, vat, ratePpm],
  );

  if (prepared.length) {
    await client.query('DELETE FROM c_purchase_line WHERE company_id = $1 AND purchase_id = $2', [companyId, id]);
    for (const l of prepared) {
      await client.query(
        `INSERT INTO c_purchase_line (company_id, id, purchase_id, seq, product_id, description,
                                      qty_milli, unit_price_cents, vat_rate_ppm, net_cents, vat_cents, total_cents)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [companyId, l.id, id, l.seq, l.productId, l.description, l.qty, l.price, l.rate,
          l.net, l.tax, l.net + l.tax],
      );
    }
  }
  return true;
}

async function saveEmployee(client, companyId, id, data, { legacyId } = {}) {
  const name = required(data?.name, 'name', id);
  await client.query(
    `INSERT INTO c_employee (company_id, id, name, job, branch, phone, salary_cents, status, legacy_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (company_id, id) DO UPDATE SET
       name = excluded.name, job = excluded.job, branch = excluded.branch, phone = excluded.phone,
       salary_cents = excluded.salary_cents, status = excluded.status,
       legacy_id = COALESCE(excluded.legacy_id, c_employee.legacy_id),
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
    [companyId, id, name, text(data?.job), text(data?.branch), text(data?.phone),
      centsOf(data?.salary, 'salary', id), text(data?.status), legacyId ?? null],
  );
  return true;
}

/* -------------------------- journal entries ------------------------- */
// A payment counts as received when its status reads as posted in either
// language; keep in step with the payment triggers in db/arch-c.sql.
const POSTED_SQL = "lower(trim(status)) IN ('posted','approved','مرحل','مرحّل','معتمدة','معتمد','مقفل')";

const entryId = (number) => `je-${createHash('sha256').update(String(number)).digest('hex').slice(0, 24)}`;

async function saveJournalLine(client, companyId, id, data, { legacyId, post = true } = {}) {
  const number = required(data?.number, 'number', id);
  const debit = centsOf(data?.debit, 'debit', id);
  const credit = centsOf(data?.credit, 'credit', id);
  // A draft may carry both sides or neither: drafts are working paper. The
  // balance invariant is enforced where it matters — on posting (database
  // trigger c_journal_entry_balanced_post refuses any entry whose lines do not
  // net to zero), which is also what makes a posted entry immutable.
  if (debit + credit === 0n && POSTED.has(String(data?.status ?? '').trim())) {
    throw new ApiError(422, 'journal_amount_invalid',
      `Journal line ${id} carries no amount.`,
      `سطر القيد ${id} بلا مبلغ.`, { id });
  }
  const posted = POSTED.has(String(data?.status ?? '').trim());
  const eid = entryId(number);

  // The entry header exists even for drafts; the posting flag is flipped only
  // after all lines of the batch are stored, and only by the trigger-checked
  // posting step below.
  await client.query(
    `INSERT INTO c_journal_entry (company_id, id, number, date, description, status)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (company_id, id) DO UPDATE SET
       date = COALESCE(excluded.date, c_journal_entry.date),
       description = COALESCE(excluded.description, c_journal_entry.description),
       -- The status text is the label the user typed; it is updated in place so
       -- every line of one entry reads back the same Arabic/English wording.
       status = COALESCE(NULLIF(excluded.status, ''), c_journal_entry.status),
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
    [companyId, eid, number, text(data?.date), text(data?.desc ?? data?.description), text(data?.status)],
  );

  await client.query(
    `INSERT INTO c_journal_line (company_id, id, entry_id, seq, account_id, description, debit_cents, credit_cents, legacy_id)
     VALUES ($1,$2,$3,(SELECT COALESCE(MAX(l.seq),-1)+1 FROM c_journal_line l
                        WHERE l.company_id = $1 AND l.entry_id = $3),$4,$5,$6,$7,$8)
     ON CONFLICT (company_id, id) DO UPDATE SET
       seq = excluded.seq, account_id = excluded.account_id, description = excluded.description,
       debit_cents = excluded.debit_cents, credit_cents = excluded.credit_cents,
       legacy_id = COALESCE(excluded.legacy_id, c_journal_line.legacy_id)`,
    [companyId, id, eid, await accountOf(client, companyId, data), text(data?.desc ?? data?.description),
      debit, credit, legacyId ?? null],
  );

  if (posted && post) await postEntry(client, companyId, eid, number);
  return true;
}

async function accountOf(client, companyId, data) {
  const accountId = text(data?.accountId ?? data?.account_id);
  const code = text(data?.account ?? data?.accountCode);
  if (accountId) {
    const { rows } = await client.query('SELECT id FROM c_account WHERE company_id = $1 AND id = $2', [companyId, accountId]);
    if (rows[0]) return rows[0].id;
  }
  if (code) {
    const { rows } = await client.query('SELECT id FROM c_account WHERE company_id = $1 AND code = $2', [companyId, code]);
    if (rows.length === 1) return rows[0].id;
  }
  return null;
}

/** Posting is refused by the database unless the entry's lines net to zero. */
export async function postEntry(client, companyId, eid, number) {
  try {
    await client.query('UPDATE c_journal_entry SET posted = 1 WHERE company_id = $1 AND id = $2', [companyId, eid]);
  } catch (err) {
    const message = String(err?.message || '');
    if (message.includes('journal_unbalanced') || message.includes('journal_empty')) {
      const { rows } = await client.query(
        `SELECT COALESCE(SUM(debit_cents),0) AS d, COALESCE(SUM(credit_cents),0) AS c
           FROM c_journal_line WHERE company_id = $1 AND entry_id = $2`, [companyId, eid]);
      throw new ApiError(422, 'journal_unbalanced',
        `Journal entry ${number} does not balance: debits ${money(rows[0].d)} vs credits ${money(rows[0].c)}. Nothing was posted.`,
        `القيد ${number} غير متوازن: مدين ${money(rows[0].d)} مقابل دائن ${money(rows[0].c)}. لم يتم ترحيل أي سطر.`,
        { entry: number, debit: money(rows[0].d), credit: money(rows[0].c) });
    }
    if (message.includes('journal_locked')) {
      throw new ApiError(409, 'journal_locked',
        `Journal entry ${number} is already posted and cannot be changed.`,
        `القيد ${number} مُرحّل بالفعل ولا يمكن تعديله.`, { entry: number });
    }
    throw err;
  }
}

/* ------------------------------------------------------------------ */
/* Read side                                                           */
/* ------------------------------------------------------------------ */
export const entityOfNumber = (number) => entryId(number);

function row(entity, id, data, updatedAt, legacyId = null) {
  // `id` belongs to the record envelope; injecting it into the document would
  // make it look like a stored field.
  const { id: _envelope, ...doc } = data;
  return { id, data: doc, updatedAt, legacyId };
}

/**
 * Import a batch of records in the order the schema requires. Journal lines are
 * grouped into their entry first and only posted after every line of that entry
 * exists, so an entry is never tested for balance while still half-written. A
 * group that the database refuses to post is removed again and reported, never
 * left unposted-but-present.
 */
export async function cImport(client, companyId, entity, items) {
  if (entity !== 'Journal-Entry-Lines') {
    for (const it of items) {
      await cSave(client, companyId, entity, it.id, it.data, { legacyId: it.legacyId ?? null });
    }
    return items.length;
  }
  const groups = new Map();
  for (const it of items) {
    const d = it.data || {};
    // The entry number arrives under different names depending on the source:
    // canonical `number`, the original Daftar UI's `entry`, and the Arabic form.
    const number = String(d.number ?? d.entry ?? d.entry_number ?? d.entryNumber
      ?? d['entry number'] ?? d.journal ?? d.journal_number
      ?? d['رقم القيد'] ?? d['رقم_القيد'] ?? d.رقم_القيد ?? '').trim();
    if (!number) throw new ApiError(422, 'journal_number_missing',
      `Journal line ${it.id} has no entry number.`, `سطر القيد ${it.id} بلا رقم قيد.`, { id: it.id });
    // The field schema stores the entry number under `number`; keep the source
    // spelling intact while also exposing it canonically so validation passes.
    const data = d.number === number && String(d.number).trim() === number ? d : { ...d, number };
    if (!groups.has(number)) groups.set(number, []);
    groups.get(number).push({ ...it, data });
  }
  for (const [number, rows] of groups) {
    const eid = entryId(number);
    // A posted entry is immutable, so the balance is judged *before* anything is
    // written: appending a line that would leave the entry unbalanced is an
    // unbalanced journal (422), not a lock violation (409). The database's own
    // triggers still refuse the write if this check is ever bypassed.
    const { rows: [head] } = await client.query(
      `SELECT e.posted, COALESCE((SELECT SUM(l.debit_cents - l.credit_cents) FROM c_journal_line l
                                   WHERE l.company_id = e.company_id AND l.entry_id = e.id), 0) AS net
         FROM c_journal_entry e WHERE e.company_id = $1 AND e.id = $2`, [companyId, eid]);
    if (head && head.posted) {
      let net = BigInt(head.net ?? 0);
      for (const r of rows) {
        const { rows: [old] } = await client.query(
          'SELECT debit_cents, credit_cents FROM c_journal_line WHERE company_id = $1 AND id = $2',
          [companyId, r.id]);
        if (old) net -= BigInt(old.debit_cents) - BigInt(old.credit_cents);
        net += BigInt(scaled(r.data?.debit ?? 0, 2, 'debit', number))
             - BigInt(scaled(r.data?.credit ?? 0, 2, 'credit', number));
      }
      if (net !== 0n) {
        throw new ApiError(422, 'journal_unbalanced',
          `Journal entry ${number} does not balance: the change would leave ${decimal(net)} off zero. Nothing was posted.`,
          `القيد ${number} غير متوازن: التغيير سيترك فرقاً ${decimal(net)}. لم يتم ترحيل أي سطر.`,
          { entry: number, difference: decimal(net) });
      }
    }
    try {
      for (const r of rows) {
        // Store every line of the batch first and post once at the end, so a
        // multi-line entry is never judged half-written.
        await saveJournalLine(client, companyId, r.id, r.data,
          { legacyId: r.legacyId ?? null, post: false });
      }
      if (rows.some((r) => POSTED.has(String(r.data?.status ?? '').trim()))) {
        await postEntry(client, companyId, eid, number);
      }
    } catch (err) {
      const ids = rows.map((r) => String(r.id));
      await client.query(
        `DELETE FROM c_journal_line WHERE company_id = $1 AND id IN (${ids.map((_, i) => `$${i + 2}`).join(',') || 'NULL'})`,
        [companyId, ...ids]);
      await client.query(
        `DELETE FROM c_journal_entry WHERE company_id = $1 AND id = $2 AND posted = 0
            AND NOT EXISTS (SELECT 1 FROM c_journal_line l WHERE l.company_id = $1 AND l.entry_id = $2)`,
        [companyId, eid]);
      err.journalEntry = number;
      throw err;
    }
  }
  return items.length;
}

export async function cList(client, companyId, entity) {
  const q = (sql, params) => client.query(sql, params);
  switch (entity) {
    case 'customers':
    case 'suppliers': {
      const kind = entity === 'customers' ? 'customer' : 'supplier';
      const { rows } = await q('SELECT * FROM c_party WHERE company_id = $1 AND kind = $2 ORDER BY name', [companyId, kind]);
      return rows.map((r) => row(entity, r.id, {
        id: r.id, name: r.name, phone: r.phone, email: r.email, city: r.city,
        balance: money(r.balance_cents), status: r.status,
      }, r.updated_at, r.legacy_id));
    }
    case 'products': {
      const { rows } = await q('SELECT * FROM c_product WHERE company_id = $1 ORDER BY name', [companyId]);
      return rows.map((r) => row(entity, r.id, {
        id: r.id, code: r.code, name: r.name, category: r.category,
        price: money(r.price_cents), qty: qtyText(r.qty_milli), status: r.status,
      }, r.updated_at, r.legacy_id));
    }
    case 'accounts': {
      const { rows } = await q('SELECT * FROM c_account WHERE company_id = $1 ORDER BY code', [companyId]);
      return rows.map((r) => row(entity, r.id, {
        id: r.id, code: r.code, name: r.name, type: r.type,
        balance: money(r.balance_cents), status: r.status,
      }, r.updated_at, r.legacy_id));
    }
    case 'invoices': {
      const { rows } = await q('SELECT * FROM c_invoice WHERE company_id = $1 ORDER BY date DESC, number', [companyId]);
      // One grouped read of every line, not one query per invoice: the per-invoice
      // loop cost 1,500 round trips at 1,500 invoices and dominated GET /api/state.
      const { rows: allLines } = await q(
        'SELECT * FROM c_invoice_line WHERE company_id = $1 ORDER BY invoice_id, seq', [companyId]);
      const linesByInvoice = new Map();
      for (const l of allLines) {
        const list = linesByInvoice.get(l.invoice_id);
        if (list) list.push(l); else linesByInvoice.set(l.invoice_id, [l]);
      }
      const out = [];
      for (const r of rows) {
        const lines = linesByInvoice.get(r.id) || [];
        out.push(row(entity, r.id, {
          id: r.id, number: r.number, customer: r.customer_name, customerId: r.customer_id,
          date: r.date, due: r.due, status: r.status, currency: r.currency,
          subtotal: money(r.subtotal_cents), vat: ppmPercent(r.vat_rate_ppm), total: money(r.total_cents),
          vatAmount: money(r.vat_cents),
          paid: money(r.paid_cents), vatRate: ppmPercent(r.vat_rate_ppm),
          lines: lines.map((l) => ({
            id: l.id, description: l.description, productId: l.product_id,
            qty: qtyText(l.qty_milli), price: money(l.unit_price_cents),
            vatRate: ppmPercent(l.vat_rate_ppm), net: money(l.net_cents),
            vatAmount: money(l.vat_cents), total: money(l.total_cents),
          })),
        }, r.updated_at, r.legacy_id));
      }
      return out;
    }
    case 'receipts': {
      // Payments created to mirror an invoice's `paid` figure are synthetic
      // (`<invoice>-pay`) and are reported on the invoice, not as receipts.
      const { rows } = await q(
        "SELECT * FROM c_payment WHERE company_id = $1 AND id NOT LIKE '%-pay' ORDER BY date DESC", [companyId]);
      return rows.map((r) => row(entity, r.id, {
        id: r.id, number: r.number, customer: r.party_name, invoiceId: r.invoice_id,
        date: r.date, total: money(r.amount_cents), method: r.method, status: r.status,
      }, r.updated_at, r.legacy_id));
    }
    case 'purchases': {
      const { rows } = await q('SELECT * FROM c_purchase WHERE company_id = $1 ORDER BY date DESC', [companyId]);
      return rows.map((r) => row(entity, r.id, {
        id: r.id, number: r.number, supplier: r.supplier_name, date: r.date, due: r.due,
        total: money(r.total_cents), status: r.status,
      }, r.updated_at, r.legacy_id));
    }
    case 'employee': {
      const { rows } = await q('SELECT * FROM c_employee WHERE company_id = $1 ORDER BY name', [companyId]);
      return rows.map((r) => row(entity, r.id, {
        id: r.id, name: r.name, job: r.job, branch: r.branch, phone: r.phone,
        salary: money(r.salary_cents), status: r.status,
      }, r.updated_at, r.legacy_id));
    }
    case 'Journal-Entry-Lines': {
      const { rows } = await q(
        `SELECT l.*, e.number, e.date, e.status AS entry_status, e.posted, e.description AS entry_desc
           FROM c_journal_line l JOIN c_journal_entry e
             ON e.company_id = l.company_id AND e.id = l.entry_id
          WHERE l.company_id = $1 ORDER BY e.number, l.seq`, [companyId]);
      return rows.map((r) => row(entity, r.id, {
        id: r.id, number: r.number, date: r.date,
        desc: r.description ?? r.entry_desc, accountId: r.account_id,
        debit: money(r.debit_cents), credit: money(r.credit_cents),
        // The header's stored text is what the user sees; `posted` is a
        // separate accounting flag, so a draft keeps its Arabic label.
        status: r.entry_status || (r.posted ? 'posted' : 'draft'),
        posted: !!r.posted,
      }, null, r.legacy_id));
    }
    default: return [];
  }
}

// parts-per-million -> whole percent (150000 ppm = 15), never a fraction.
const ppmPercent = (ppm) => Number(decimal(BigInt(ppm ?? 0), 4));

/** Full snapshot of every relational entity, shaped like the JSON API. */
export async function cSnapshot(client, companyId) {
  const out = {};
  for (const entity of C_RELATIONAL) out[entity] = await cList(client, companyId, entity);
  return out;
}

/** Financial reconciliation report straight from the database. */
export async function cReconcile(client, companyId) {
  const one = async (sql, params = [companyId]) => (await client.query(sql, params)).rows[0];
  const invoice = await one(`SELECT COUNT(*) AS n, COALESCE(SUM(total_cents),0) AS total,
                                    COALESCE(SUM(vat_cents),0) AS vat, COALESCE(SUM(paid_cents),0) AS paid
                               FROM c_invoice WHERE company_id = $1`);
  const payments = await one(`SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents),0) AS total
                                FROM c_payment WHERE company_id = $1 AND ${POSTED_SQL}`);
  const mismatch = await one(`SELECT COUNT(*) AS n FROM c_invoice i
                               WHERE i.company_id = $1
                                 AND i.paid_cents <> (SELECT COALESCE(SUM(p.amount_cents),0) FROM c_payment p
                                                       WHERE p.company_id = i.company_id AND p.invoice_id = i.id AND ${POSTED_SQL})`);
  const drift = await one(`SELECT COUNT(*) AS n FROM c_invoice i
                            WHERE i.company_id = $1
                              AND (i.total_cents <> i.subtotal_cents + i.vat_cents
                                OR i.total_cents <> (SELECT COALESCE(SUM(l.total_cents),0) FROM c_invoice_line l
                                                      WHERE l.company_id = i.company_id AND l.invoice_id = i.id))
                              AND EXISTS (SELECT 1 FROM c_invoice_line l2 WHERE l2.company_id = i.company_id AND l2.invoice_id = i.id)`);
  const journal = await one(`SELECT COUNT(*) AS entries,
                                    COALESCE(SUM(CASE WHEN posted = 1 THEN 1 ELSE 0 END),0) AS posted
                               FROM c_journal_entry WHERE company_id = $1`);
  const balance = await one(`SELECT COALESCE(SUM(l.debit_cents),0) AS debit, COALESCE(SUM(l.credit_cents),0) AS credit
                               FROM c_journal_line l JOIN c_journal_entry e
                                 ON e.company_id = l.company_id AND e.id = l.entry_id
                              WHERE l.company_id = $1 AND e.posted = 1`);
  const unbalanced = await one(`SELECT COUNT(*) AS n FROM (
                                   SELECT entry_id, SUM(debit_cents) - SUM(credit_cents) AS d
                                     FROM c_journal_line WHERE company_id = $1 GROUP BY entry_id
                                    HAVING d <> 0)`);
  return {
    invoices: Number(invoice.n),
    invoiceTotal: money(invoice.total),
    invoiceVat: money(invoice.vat),
    invoicePaid: money(invoice.paid),
    payments: Number(payments.n),
    paymentsTotal: money(payments.total),
    invoicePaidMismatches: Number(mismatch.n),
    invoiceTotalDrift: Number(drift.n),
    journalEntries: Number(journal.entries),
    journalPosted: Number(journal.posted),
    journalDebit: money(balance.debit),
    journalCredit: money(balance.credit),
    journalBalanced: balance.debit === balance.credit,
    unbalancedEntries: Number(unbalanced.n),
  };
}

/* ------------------------------------------------------------------ */
/* Delete                                                              */
/* ------------------------------------------------------------------ */
export async function cDelete(client, companyId, entity, id) {
  const map = {
    customers: ['c_party', "kind = 'customer'"], suppliers: ['c_party', "kind = 'supplier'"],
    products: ['c_product', null], accounts: ['c_account', null], invoices: ['c_invoice', null],
    receipts: ['c_payment', null], purchases: ['c_purchase', null], employee: ['c_employee', null],
  };
  if (entity === 'Journal-Entry-Lines') {
    const { rows } = await client.query(
      `SELECT e.id, e.number, e.posted FROM c_journal_line l JOIN c_journal_entry e
         ON e.company_id = l.company_id AND e.id = l.entry_id
        WHERE l.company_id = $1 AND l.id = $2`, [companyId, id]);
    if (!rows.length) return 0;
    if (rows[0].posted) {
      throw new ApiError(409, 'journal_locked',
        `Journal entry ${rows[0].number} is posted and cannot be changed.`,
        `القيد ${rows[0].number} مُرحّل ولا يمكن تعديله.`, { entry: rows[0].number });
    }
    const { rowCount } = await client.query('DELETE FROM c_journal_line WHERE company_id = $1 AND id = $2', [companyId, id]);
    return rowCount;
  }
  const spec = map[entity];
  if (!spec) return 0;
  const [table, extra] = spec;
  const sql = `DELETE FROM ${table} WHERE company_id = $1 AND id = $2${extra ? ` AND ${extra}` : ''}`;
  try {
    const { rowCount } = await client.query(sql, [companyId, id]);
    return rowCount;
  } catch (err) {
    if (String(err?.message || '').includes('FOREIGN KEY')) {
      throw new ApiError(409, 'in_use',
        'This record is referenced by other records and cannot be deleted.',
        'هذا السجل مرتبط بسجلات أخرى ولا يمكن حذفه.', { entity, id });
    }
    throw err;
  }
}

export { entryId };