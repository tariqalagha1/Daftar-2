/**
 * Record validation for the JSON storage path.
 *
 * The relational engine (database-lab) stores money in integer minor units and
 * quantities in integer thousandths. The desktop app, however, sends whole
 * records to POST /api/state/records and they land in the `tenant_record.data`
 * JSON column. Without a check the JSON path would happily accept 19.999,
 * "1,234.5" or NaN and quietly lose cents — a second, weaker money pipeline.
 *
 * This module makes the JSON path obey the same rules as the typed path:
 *   - money fields are exact decimals, at most 2 fractional digits, never
 *     rounded silently (more than 2 digits is a 422, not a truncation),
 *   - quantities may be fractional but at most 3 digits, which is the
 *     thousandths resolution the relational engine uses,
 *   - any key that looks like minor units (`*_cents`, at any depth) must be an
 *     integer, so a caller cannot smuggle float cents through a nested object,
 *   - values that are not finite or are outside the supported range are
 *     rejected rather than coerced.
 *
 * Accepted inputs: number, or a plain numeric string ("1234.5", "-0.25").
 * Rejected: thousands separators, currency symbols, exponent notation, NaN,
 * Infinity, empty strings, arrays, objects.
 */
import { entities } from '../../app/src/schema.js';
import { ApiError } from './util.js';

const MAX_MAJOR = 1_000_000_000_000; // 1e12 major units
const MAX_MINOR = MAX_MAJOR * 100;

const DECIMAL = /^-?(?:0|[1-9]\d*)(?:\.(\d+))?$/;

const FIELDS = new Map(entities.map((e) => [e.key, new Map(e.fields.map((f) => [f.k, f]))]));

function fail(entity, key, code, en, ar) {
  // ApiError keeps the HTTP status, stable code and bilingual text aligned with
  // the rest of the API, and still lets callers branch on `status === 422`.
  const err = new ApiError(422, code, `${entity}.${key} ${en}`, `${entity}.${key} ${ar}`, { field: key, entity });
  err.field = key;
  err.entity = entity;
  return err;
}

/** Parse a decimal string/number into scaled integer units without float math. */
function toUnits(value, scale) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    // Re-render the number as a decimal string, then parse that string, so the
    // check never depends on binary representation (0.1 + 0.2 style drift).
    let s = String(value);
    if (s.includes('e') || s.includes('E')) s = value.toFixed(20).replace(/0+$/, '').replace(/\.$/, '');
    value = s;
  }
  if (typeof value !== 'string') return null;
  const s = value.trim();
  const m = DECIMAL.exec(s);
  if (!m) return null;
  // Trailing zeros carry no information ("1.500" is still cents-precise).
  const frac = (m[1] || '').replace(/0+$/, '');
  if (frac.length > scale) return { tooPrecise: m[1].length };
  const negative = s.startsWith('-');
  const [intPart, fracPart = ''] = s.replace('-', '').split('.');
  const padded = (fracPart + '0'.repeat(scale)).slice(0, scale);
  const units = BigInt(intPart) * BigInt(10) ** BigInt(scale) + BigInt(padded || '0');
  return { units: negative ? -units : units };
}

function canonical(units, scale) {
  const negative = units < 0n;
  const abs = negative ? -units : units;
  const div = BigInt(10) ** BigInt(scale);
  const whole = abs / div;
  const frac = (abs % div).toString().padStart(scale, '0');
  return `${negative ? '-' : ''}${whole}.${frac}`;
}

function checkMoney(entity, key, value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = toUnits(value, 2);
  if (!parsed) throw fail(entity, key, 'money_not_numeric', 'must be a decimal amount with at most 2 decimal places.', 'يجب أن يكون مبلغاً عشرياً بحد أقصى منزلتين.');
  if (parsed.tooPrecise) throw fail(entity, key, 'money_precision', `has ${parsed.tooPrecise} decimal places; money is limited to 2 and is never rounded silently.`, 'يحتوي على أكثر من منزلتين عشريتين؛ لا يتم التقريب تلقائياً.');
  if (parsed.units > BigInt(MAX_MINOR) || parsed.units < -BigInt(MAX_MINOR)) throw fail(entity, key, 'money_range', 'is outside the supported amount range.', 'خارج نطاق المبالغ المدعومة.');
  const text = canonical(parsed.units, 2);
  // Store the exact value as a number; assert the round trip so a value that
  // cannot be represented is rejected instead of stored approximately.
  const num = Number(text);
  if (num.toFixed(2) !== text) throw fail(entity, key, 'money_unrepresentable', 'cannot be stored exactly at cent precision.', 'لا يمكن تخزينه بدقة القرش.');
  return num;
}

function checkNumber(entity, key, value, max = 3) {
  if (value === null || value === '') return null;
  const parsed = toUnits(value, max);
  if (!parsed) throw fail(entity, key, 'number_not_numeric', 'must be a finite number.', 'يجب أن يكون رقماً صالحاً.');
  if (parsed.tooPrecise) throw fail(entity, key, 'number_precision', `has more than ${max} decimal places.`, `يحتوي على أكثر من ${max} منازل عشرية.`);
  if (parsed.units > BigInt(1e15) || parsed.units < -BigInt(1e15)) throw fail(entity, key, 'number_range', 'is outside the supported range.', 'خارج النطاق المدعوم.');
  const text = canonical(parsed.units, max);
  const num = Number(text);
  if (Math.abs(num) > 0 && numbersDiffer(num, text, max)) throw fail(entity, key, 'number_unrepresentable', 'cannot be stored exactly.', 'لا يمكن تخزينه بدقة.');
  return num;
}

function numbersDiffer(num, text, scale) {
  return num.toFixed(scale) !== text;
}

function checkPercent(entity, key, value) {
  const num = checkNumber(entity, key, value, 3);
  if (num !== null && (num < 0 || num > 100)) throw fail(entity, key, 'percent_range', 'must be between 0 and 100.', 'يجب أن يكون بين 0 و 100.');
  return num;
}

function checkText(entity, key, value, max = 500) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && Number.isFinite(value)) value = String(value);
  if (typeof value !== 'string') throw fail(entity, key, 'text_type', 'must be text.', 'يجب أن يكون نصاً.');
  if (value.length > max) throw fail(entity, key, 'text_length', `is longer than ${max} characters.`, `أطول من ${max} حرفاً.`);
  return value;
}

function checkDate(entity, key, value) {
  const s = checkText(entity, key, value, 32);
  if (!s) return s;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw fail(entity, key, 'date_format', 'must be YYYY-MM-DD.', 'يجب أن يكون بصيغة YYYY-MM-DD.');
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) throw fail(entity, key, 'date_invalid', 'is not a real calendar date.', 'ليس تاريخاً صحيحاً.');
  return s;
}

/** Every `*_cents` value, anywhere in the payload, must already be an integer. */
function checkMinorUnits(entity, value, trail = '') {
  if (value === null || value === undefined) return;
  if (Array.isArray(value)) { value.forEach((v, i) => checkMinorUnits(entity, v, `${trail}[${i}]`)); return; }
  if (typeof value !== 'object') return;
  for (const [k, v] of Object.entries(value)) {
    const where = trail ? `${trail}.${k}` : k;
    if (/_cents$/i.test(k) && v !== null && v !== undefined) {
      if (!Number.isSafeInteger(v)) throw fail(entity, where, 'minor_units', 'must be an integer number of minor units.', 'يجب أن يكون عدداً صحيحاً من الوحدات الصغرى.');
    }
    checkMinorUnits(entity, v, where);
  }
}

/**
 * Validate and canonicalise one record for `entity`.
 * Returns a new object; the input is never mutated. Throws an Error carrying
 * `status: 422`, `code`, `field` and a bilingual `expose` payload.
 */
export function cleanRecord(entity, data) {
  const known = FIELDS.get(entity);
  if (!known) throw fail(entity, '*', 'unknown_entity', 'is not a known entity.', 'كيان غير معروف.');
  checkMinorUnits(entity, data);
  const out = {};
  for (const [k, v] of Object.entries(data)) {
    const field = known.get(k);
    if (!field) { out[k] = v; continue; } // legacy/extra columns pass through unchanged
    switch (field.type) {
      case 'money': out[k] = checkMoney(entity, k, v); break;
      case 'number': out[k] = checkNumber(entity, k, v); break;
      case 'percent': out[k] = checkPercent(entity, k, v); break;
      case 'date': out[k] = checkDate(entity, k, v); break;
      case 'text':
      case 'select':
      case 'status': out[k] = checkText(entity, k, v); break;
      case 'email': out[k] = checkEmail(entity, k, v); break;
      case 'phone': out[k] = checkPhone(entity, k, v); break;
      default: out[k] = v;
    }
  }
  return out;
}

function checkEmail(entity, key, value) {
  const s = checkText(entity, key, value, 254);
  if (!s) return s;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) throw fail(entity, key, 'email_invalid', 'is not a valid email address.', 'بريد إلكتروني غير صالح.');
  return s;
}

function checkPhone(entity, key, value) {
  const s = checkText(entity, key, value, 32);
  if (!s) return s;
  if (!/^\+?[\d\s()-]{6,24}$/.test(s)) throw fail(entity, key, 'phone_invalid', 'is not a valid phone number.', 'رقم هاتف غير صالح.');
  return s;
}

export function cleanRecords(entity, records) {
  return records.map((r) => cleanRecord(entity, r));
}
