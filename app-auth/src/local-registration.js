// Deterministic smart-registration rules (DAFTAR2-AUTH-002).
//
// No AI service, no key, no network: the "assistant" is a fixed rule table.
// Given a company name, a business activity and a language, it returns the
// regional / financial defaults the user reviews before confirming. Every
// value below is data, not behaviour, so the same input always yields the
// same plan and the plan can be tested without a running server.

import { randomBytes } from 'node:crypto';

const ACTIVITIES = [
  {
    key: 'retail',
    en: 'Retail & trading',
    ar: 'تجارة التجزئة والبيع',
    words: ['retail', 'shop', 'store', 'trading', 'trade', 'market', 'بقالة', 'تجارة', 'متجر', 'محل', 'سوق', 'بيع'],
    chart: 'retail',
    terms: 15,
    invoicePrefix: 'INV',
  },
  {
    key: 'services',
    en: 'Consulting & professional services',
    ar: 'خدمات استشارية ومهنية',
    words: ['consult', 'service', 'agency', 'studio', 'design', 'it ', 'software', 'legal', 'account', 'استشار', 'خدمات', 'وكالة', 'تصميم', 'برمجة', 'تقنية', 'محاسب', 'قانون'],
    chart: 'services',
    terms: 30,
    invoicePrefix: 'SRV',
  },
  {
    key: 'food',
    en: 'Restaurants & food service',
    ar: 'مطاعم وأغذية',
    words: ['restaurant', 'cafe', 'coffee', 'food', 'catering', 'bakery', 'مطعم', 'كافيه', 'قهوة', 'مخبز', 'أغذية', 'طعام', 'حلويات'],
    chart: 'food',
    terms: 0,
    invoicePrefix: 'RCP',
  },
  {
    key: 'construction',
    en: 'Construction & contracting',
    ar: 'مقاولات وبناء',
    words: ['construction', 'contract', 'build', 'engineering', 'real estate', 'مقاول', 'بناء', 'إنشاء', 'هندسة', 'عقار'],
    chart: 'contracting',
    terms: 30,
    invoicePrefix: 'CNT',
  },
  {
    key: 'freelance',
    en: 'Freelance & solo practice',
    ar: 'عمل حر ومهن فردية',
    words: ['freelance', 'freelancer', 'solo', 'personal', 'فرد', 'حر', 'شخصي', 'مستقل'],
    chart: 'services',
    terms: 0,
    invoicePrefix: 'FR',
  },
  {
    key: 'manufacturing',
    en: 'Manufacturing & production',
    ar: 'تصنيع وإنتاج',
    words: ['factory', 'manufactur', 'production', 'workshop', 'مصنع', 'تصنيع', 'إنتاج', 'ورشة'],
    chart: 'inventory',
    terms: 30,
    invoicePrefix: 'MFG',
  },
  {
    key: 'clinic',
    en: 'Clinic & healthcare',
    ar: 'عيادة ورعاية صحية',
    words: ['clinic', 'medical', 'health', 'dental', 'pharmac', 'عيادة', 'طبي', 'صحي', 'أسنان', 'صيدلية'],
    chart: 'services',
    terms: 0,
    invoicePrefix: 'CLN',
  },
  {
    key: 'transport',
    en: 'Transport & logistics',
    ar: 'نقل وخدمات لوجستية',
    words: ['transport', 'logistic', 'shipping', 'delivery', 'fleet', 'نقل', 'لوجست', 'شحن', 'توصيل'],
    chart: 'services',
    terms: 15,
    invoicePrefix: 'TRN',
  },
];

// Country defaults. Keyed by the two-letter region used by the UI; `vat` is the
// standard rate in percent (0 = no VAT regime for that region).
const REGIONS = {
  SA: { currency: 'SAR', locale: 'ar-SA', timeZone: 'Asia/Riyadh', vat: 15, taxIdLabel: { en: 'VAT number', ar: 'الرقم الضريبي' }, currencyName: { en: 'Saudi riyal', ar: 'ريال سعودي' } },
  AE: { currency: 'AED', locale: 'ar-AE', timeZone: 'Asia/Dubai', vat: 5, taxIdLabel: { en: 'TRN', ar: 'الرقم الضريبي' }, currencyName: { en: 'UAE dirham', ar: 'درهم إماراتي' } },
  EG: { currency: 'EGP', locale: 'ar-EG', timeZone: 'Africa/Cairo', vat: 14, taxIdLabel: { en: 'Tax registration number', ar: 'رقم التسجيل الضريبي' }, currencyName: { en: 'Egyptian pound', ar: 'جنيه مصري' } },
  JO: { currency: 'JOD', locale: 'ar-JO', timeZone: 'Asia/Amman', vat: 16, taxIdLabel: { en: 'Tax number', ar: 'الرقم الضريبي' }, currencyName: { en: 'Jordanian dinar', ar: 'دينار أردني' } },
  KW: { currency: 'KWD', locale: 'ar-KW', timeZone: 'Asia/Kuwait', vat: 0, taxIdLabel: { en: 'Tax number', ar: 'الرقم الضريبي' }, currencyName: { en: 'Kuwaiti dinar', ar: 'دينار كويتي' } },
  QA: { currency: 'QAR', locale: 'ar-QA', timeZone: 'Asia/Qatar', vat: 0, taxIdLabel: { en: 'Tax number', ar: 'الرقم الضريبي' }, currencyName: { en: 'Qatari riyal', ar: 'ريال قطري' } },
  IQ: { currency: 'IQD', locale: 'ar-IQ', timeZone: 'Asia/Baghdad', vat: 0, taxIdLabel: { en: 'Tax number', ar: 'الرقم الضريبي' }, currencyName: { en: 'Iraqi dinar', ar: 'دينار عراقي' } },
  MA: { currency: 'MAD', locale: 'ar-MA', timeZone: 'Africa/Casablanca', vat: 20, taxIdLabel: { en: 'Tax identifier', ar: 'المعرف الضريبي' }, currencyName: { en: 'Moroccan dirham', ar: 'درهم مغربي' } },
  TR: { currency: 'TRY', locale: 'tr-TR', timeZone: 'Europe/Istanbul', vat: 20, taxIdLabel: { en: 'Tax number', ar: 'الرقم الضريبي' }, currencyName: { en: 'Turkish lira', ar: 'ليرة تركية' } },
  GB: { currency: 'GBP', locale: 'en-GB', timeZone: 'Europe/London', vat: 20, taxIdLabel: { en: 'VAT number', ar: 'الرقم الضريبي' }, currencyName: { en: 'Pound sterling', ar: 'جنيه إسترليني' } },
  EU: { currency: 'EUR', locale: 'en-IE', timeZone: 'Europe/Berlin', vat: 19, taxIdLabel: { en: 'VAT number', ar: 'الرقم الضريبي' }, currencyName: { en: 'Euro', ar: 'يورو' } },
  US: { currency: 'USD', locale: 'en-US', timeZone: 'America/New_York', vat: 0, taxIdLabel: { en: 'Tax ID', ar: 'الرقم الضريبي' }, currencyName: { en: 'US dollar', ar: 'دولار أمريكي' } },
  DEFAULT: { currency: 'USD', locale: 'en-US', timeZone: 'UTC', vat: 0, taxIdLabel: { en: 'Tax number', ar: 'الرقم الضريبي' }, currencyName: { en: 'US dollar', ar: 'دولار أمريكي' } },
};

const CURRENCIES = new Set(['SAR', 'AED', 'EGP', 'JOD', 'KWD', 'QAR', 'IQD', 'MAD', 'TRY', 'GBP', 'EUR', 'USD']);
const REGIONS_LIST = Object.keys(REGIONS).filter((k) => k !== 'DEFAULT');

export function isCurrency(code) {
  return CURRENCIES.has(String(code || '').toUpperCase());
}

export function regionForCode(code) {
  const key = String(code || '').toUpperCase();
  return REGIONS[key] ? key : 'DEFAULT';
}

function detectActivity(activityText, companyName) {
  const hay = `${activityText || ''} ${companyName || ''}`.toLowerCase();
  let best = null;
  let bestScore = 0;
  for (const a of ACTIVITIES) {
    let score = 0;
    for (const w of a.words) {
      if (hay.includes(w)) score += w.length > 3 ? 2 : 1;
    }
    if (score > bestScore) { best = a; bestScore = score; }
  }
  return best || ACTIVITIES[1];
}

/**
 * Build the reviewable plan for a new local company.
 *
 * @param {object} input { companyName, activity, lang, region, currency, vatRate }
 * @returns {object} deterministic plan (same input -> same output)
 */
export function registrationPlan(input = {}) {
  const lang = input.lang === 'en' ? 'en' : 'ar';
  const activity = detectActivity(input.activity, input.companyName);

  const requestedRegion = String(input.region || '').toUpperCase();
  let regionKey = REGIONS[requestedRegion] ? requestedRegion : null;
  if (!regionKey && isCurrency(input.currency)) {
    regionKey = Object.keys(REGIONS).find((k) => k !== 'DEFAULT' && REGIONS[k].currency === String(input.currency).toUpperCase()) || null;
  }
  if (!regionKey) regionKey = lang === 'ar' ? 'SA' : 'US';
  const region = REGIONS[regionKey] || REGIONS.DEFAULT;

  const currency = isCurrency(input.currency) ? String(input.currency).toUpperCase() : region.currency;
  const vatRate = Number.isFinite(Number(input.vatRate)) && Number(input.vatRate) >= 0 && Number(input.vatRate) <= 100
    ? Number(input.vatRate)
    : region.vat;

  const locale = lang === 'en'
    ? (region.locale.startsWith('ar-') ? `en-${region.locale.slice(3)}` : region.locale)
    : region.locale;

  return {
    version: 'rules.v1',
    lang,
    // Explicit alias so a client never has to guess which field is the language.
    language: lang,
    region: regionKey,
    currency,
    currencyName: region.currencyName[lang],
    locale,
    timeZone: region.timeZone,
    calendar: 'gregorian',
    fiscalYearStart: '01-01',
    activity: { key: activity.key, label: activity[lang] },
    tax: {
      vatEnabled: vatRate > 0,
      vatRate,
      taxIdLabel: region.taxIdLabel[lang],
      taxIdRequired: false,
      pricesIncludeVat: false,
    },
    invoice: {
      prefix: activity.invoicePrefix,
      defaultDueDays: activity.terms,
      terms: activity.terms,
      decimals: 2,
      numbering: 'prefix-year-sequence',
    },
    accounting: {
      chartTemplate: activity.chart,
      fiscalYearStart: '01-01',
      baseCurrency: currency,
    },
    notes: lang === 'ar'
      ? [
          'الإعدادات مقترحة من نشاط الشركة والمنطقة، ويمكن تعديلها لاحقاً من الإعدادات.',
          vatRate > 0 ? `ضريبة القيمة المضافة المقترحة ${vatRate}%` : 'لا توجد ضريبة قيمة مضافة افتراضية في هذه المنطقة.',
        ]
      : [
          'These settings come from the business activity and region; you can change them later in Settings.',
          vatRate > 0 ? `Suggested VAT rate: ${vatRate}%` : 'No default VAT rate for this region.',
        ],
  };
}

export function activityOptions(lang) {
  const l = lang === 'en' ? 'en' : 'ar';
  return ACTIVITIES.map((a) => ({ key: a.key, label: a[l] }));
}

export function regionOptions() {
  return REGIONS_LIST.map((k) => ({
    code: k,
    currency: REGIONS[k].currency,
    vat: REGIONS[k].vat,
    label: { en: REGIONS[k].currencyName.en, ar: REGIONS[k].currencyName.ar },
  }));
}

// ---------------------------------------------------------------------------
// Offline recovery codes
// ---------------------------------------------------------------------------

// Crockford-style alphabet: no 0/O/1/I/L/U, so a code survives being read off
// paper or dictated over the phone.
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

export function generateRecoveryCodes(count = 10) {
  const codes = [];
  const used = new Set();
  while (codes.length < count) {
    let raw = '';
    for (let i = 0; i < 10; i += 1) raw += ALPHABET[cryptoRandomInt(ALPHABET.length)];
    if (used.has(raw)) continue;
    used.add(raw);
    codes.push(`${raw.slice(0, 5)}-${raw.slice(5)}`.toUpperCase());
  }
  return codes;
}

function cryptoRandomInt(max) {
  // Rejection sampling keeps the distribution flat; node's randomInt does the
  // same thing internally, this avoids another import in a pure module.
  const limit = 256 - (256 % max);
  for (;;) {
    const b = randomBytes(1)[0];
    if (b < limit) return b % max;
  }
}

/** Canonical form used both when hashing at issue time and when checking. */
export function normalizeRecoveryCode(input) {
  return String(input || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

export function formatRecoveryCode(raw) {
  const clean = normalizeRecoveryCode(raw);
  return clean.length === 10 ? `${clean.slice(0, 5)}-${clean.slice(5)}` : clean;
}

// ---------------------------------------------------------------------------
// Local usernames
// ---------------------------------------------------------------------------

// Lowercase, 3-32 chars, starts with a letter, then letters/digits/._-
// Deliberately no '@' so a username can never be mistaken for an email address
// by the shared login handler.
export const USERNAME_RE = /^[a-z][a-z0-9._-]{2,31}$/;

const RESERVED = new Set([
  'admin', 'administrator', 'root', 'system', 'support', 'help', 'owner',
  'daftar', 'daftar2', 'api', 'app', 'security', 'billing', 'account',
  'accounts', 'null', 'undefined', 'test', 'demo',
]);

/** Canonical username used as the unique key (index on username_normalized). */
export function normalizeUsername(input) {
  return String(input || '').trim().toLowerCase();
}

export function validateUsername(input) {
  const raw = String(input || '').trim();
  const username = normalizeUsername(raw);
  if (!raw) {
    return { ok: false, code: 'username_required', en: 'Choose a username.', ar: 'اختر اسم مستخدم.' };
  }
  if (raw.includes('@')) {
    return { ok: false, code: 'username_email', en: 'A username cannot contain “@”.', ar: 'لا يمكن أن يحتوي اسم المستخدم على «@».' };
  }
  if (!USERNAME_RE.test(username)) {
    return {
      ok: false, code: 'username_invalid',
      en: 'Use 3–32 characters: start with a letter, then letters, numbers, dot, dash or underscore.',
      ar: 'استخدم من 3 إلى 32 حرفاً: ابدأ بحرف، ثم حروف أو أرقام أو نقطة أو شرطة أو شرطة سفلية.',
    };
  }
  if (RESERVED.has(username)) {
    return { ok: false, code: 'username_reserved', en: 'That username is reserved. Choose another.', ar: 'اسم المستخدم محجوز. اختر اسماً آخر.' };
  }
  return { ok: true, username, normalized: username, code: null };
}
