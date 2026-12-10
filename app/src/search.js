// Global search.
//
// The app keeps a full local mirror of the tenant's records, so a search across
// everything is a pure read: no round-trip, and it keeps working offline. The
// matching folds Arabic orthography (hamza forms, taa marbuta, diacritics,
// Arabic-Indic digits, tatweel) so "احمد" finds "أحمد" and "١٢٣" finds "123",
// and it folds the English word for a stored Arabic pick-list value, so the same
// record is reachable from either interface language.
import { entities } from './schema.js';
import { rows } from './store.js';

const MARKS = /[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED]/g;

export function normalize(value) {
  return String(value ?? '')
    .replace(MARKS, '')
    .replace(/\u0640/g, '') // tatweel
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/ة/g, 'ه')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

// The field that best names a record, in the order a person would expect.
const LABEL_KEYS = [
  'name', 'fullName', 'title', 'number', 'invoiceNumber', 'code',
  'product', 'customer', 'supplier', 'account', 'employee', 'email', 'phone',
];

function pickLabel(entity, row, tr) {
  for (const k of LABEL_KEYS) {
    const field = entity.fields.find((f) => f.k === k);
    if (field && row[k] !== undefined && row[k] !== null && String(row[k]).trim() !== '') {
      return String(tr(row[k]));
    }
  }
  const first = entity.fields.find(
    (f) => f.type !== 'date' && f.k !== 'id' && row[f.k] !== undefined && String(row[f.k]).trim() !== '',
  );
  return first ? String(tr(row[first.k])) : `#${row.id}`;
}

function secondary(entity, row, tr, label) {
  const parts = [];
  for (const k of ['number', 'phone', 'email', 'date', 'total']) {
    const field = entity.fields.find((f) => f.k === k);
    if (!field) continue;
    const shown = String(tr(row[k] ?? ''));
    if (!shown || shown === label) continue;
    parts.push(k === 'total' ? shown : shown);
    if (parts.length === 2) break;
  }
  return parts.join(' · ');
}

function score(haystack, label, needle) {
  if (!needle) return 0;
  const name = normalize(label);
  if (name === needle) return 120;
  if (name.startsWith(needle)) return 100;
  if (new RegExp(`(^| )${needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(name)) return 80;
  if (name.includes(needle)) return 60;
  const at = haystack.indexOf(needle);
  if (at >= 0) return 40;
  return 0;
}

export function pagesFor(isAr) {
  const list = entities.map((e) => ({
    kind: 'page',
    key: `entity:${e.key}`,
    label: isAr ? e.ar : e.en,
    sub: isAr ? e.desc : e.descEn,
    href: e.path,
    terms: [e.ar, e.en, e.key, e.desc, e.descEn].join(' '),
  }));
  const fixed = isAr
    ? [
        ['لوحة التحكم', 'الملخص والموجز', '/Dashboard', 'لوحة تحكم dashboard الرئيسية'],
        ['التقارير', 'ميزان المراجعة، قائمة الدخل، ضريبة القيمة المضافة', '/reports', 'تقارير reports'],
        ['الإعدادات', 'الشركة، المستخدمون، البيانات، النسخ الاحتياطي', '/settings', 'اعدادات settings'],
        ['الإدارة', 'المستخدمون والأدوار والجلسات', '/Admin', 'ادارة admin users'],
      ]
    : [
        ['Dashboard', 'Business summary', '/Dashboard', 'dashboard home لوحة'],
        ['Reports', 'Trial balance, income statement, VAT', '/reports', 'reports تقارير'],
        ['Settings', 'Company, users, data, backups', '/settings', 'settings اعدادات'],
        ['Administration', 'Users, roles and sessions', '/Admin', 'admin users ادارة'],
      ];
  for (const [label, sub, href, terms] of fixed) {
    list.push({ kind: 'page', key: `page:${href}`, label, sub, href, terms });
  }
  return list;
}

// One search. `tr` translates a stored word into the interface language (passed
// in so this module stays free of React context).
export function searchAll(rawQuery, { tr, isAr, limit = 6 } = {}) {
  const needle = normalize(rawQuery);
  if (needle.length < 1) return { query: rawQuery, pages: [], records: [], total: 0 };

  const pages = [];
  for (const page of pagesFor(isAr)) {
    const s = score(normalize(page.terms), page.label, needle);
    if (s) pages.push({ ...page, score: s });
  }
  pages.sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));

  const records = [];
  for (const entity of entities) {
    for (const row of rows(entity.key)) {
      const label = pickLabel(entity, row, tr);
      const values = [];
      for (const f of entity.fields) {
        const v = row[f.k];
        if (v === undefined || v === null || v === '') continue;
        values.push(String(v), String(tr(v)));
      }
      const s = score(normalize(values.join(' ')), label, needle);
      if (!s) continue;
      records.push({
        kind: 'record',
        key: `${entity.key}:${row.id}`,
        label,
        sub: `${isAr ? entity.ar : entity.en}${secondary(entity, row, tr, label) ? ` · ${secondary(entity, row, tr, label)}` : ''}`,
        href: `${entity.path}/view?id=${encodeURIComponent(row.id)}`,
        hrefList: `${entity.path}?q=${encodeURIComponent(label)}`,
        entityKey: entity.key,
        id: row.id,
        score: s,
      });
    }
  }
  records.sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));

  return {
    query: rawQuery,
    pages: pages.slice(0, 3),
    records: records.slice(0, limit),
    total: pages.length + records.length,
    recordTotal: records.length,
  };
}
