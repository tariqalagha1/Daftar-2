/**
 * Seed Daftar 2 with clearly-labelled SYNTHETIC data.
 *
 * Everything this script creates is fake: the owner is synthetic.owner@daftar2.test
 * and every company/record name starts with "SYNTHETIC". It talks to the Daftar 2
 * API only (http://127.0.0.1:8788 by default), so it can never reach the original
 * Daftar database, and it never touches the migration/production roles.
 *
 * Usage:  node scripts/seed-synthetic.mjs [--reset]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const API = process.env.DAFTAR2_API_URL || 'http://127.0.0.1:8788';
const OUTBOX = path.resolve(HERE, '../app-auth/data/outbox');
const OWNER = { fullName: 'SYNTHETIC Owner', email: 'synthetic.owner@daftar2.test', password: 'Synthetic2Pass', mobile: '+966500000000', locale: 'en' };
const COMPANY = { name: 'SYNTHETIC Trading Co', currency: 'SAR', locale: 'en' };

// The API authenticates with bearer tokens, not cookies.
let bearer = '';

async function call(method, url, body) {
  const res = await fetch(API + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (json?.token) bearer = json.token;
  return { status: res.status, json };
}

function latestToken(email) {
  const files = fs.readdirSync(OUTBOX).filter((f) => f.endsWith('.json'))
    .map((f) => ({ f, m: JSON.parse(fs.readFileSync(path.join(OUTBOX, f), 'utf8')) }))
    .filter(({ m }) => String(m.to || '').toLowerCase().includes(email.toLowerCase()))
    .sort((a, b) => a.f.localeCompare(b.f));
  const mail = files.at(-1);
  if (!mail) throw new Error(`no mail for ${email}`);
  // The outbox records the rendered template variables, so the link may live
  // in vars.url rather than in a text body — scan the whole record.
  const text = JSON.stringify(mail.m);
  const m = text.match(/[?&]token=([A-Za-z0-9_\-]+)/);
  if (!m) throw new Error('no token in the latest mail');
  return decodeURIComponent(m[1]);
}

const ACCOUNTS = [
  { id: 'SYN-1000', data: { code: '1000', name: 'SYNTHETIC Cash', type: 'asset', balance: 0 } },
  { id: 'SYN-1100', data: { code: '1100', name: 'SYNTHETIC Bank', type: 'asset', balance: 0 } },
  { id: 'SYN-4000', data: { code: '4000', name: 'SYNTHETIC Sales', type: 'revenue', balance: 0 } },
];
const CUSTOMERS = [
  { id: 'SYN-C1', data: { name: 'SYNTHETIC Customer One', phone: '+966500000001', email: 'c1@example.test' } },
  { id: 'SYN-C2', data: { name: 'SYNTHETIC Customer Two', phone: '+966500000002', email: 'c2@example.test' } },
];
const PRODUCTS = [
  { id: 'SYN-P1', data: { name: 'SYNTHETIC Widget', sku: 'SYN-P1', price: 100, tax: 15 } },
  { id: 'SYN-P2', data: { name: 'SYNTHETIC Service', sku: 'SYN-P2', price: 250, tax: 15 } },
];
const INVOICES = [
  { id: 'SYN-I1', data: { number: 'SYN-0001', customer: 'SYN-C1', total: 115, status: 'draft', date: '2026-12-01' } },
  { id: 'SYN-I2', data: { number: 'SYN-0002', customer: 'SYN-C2', total: 287.5, status: 'draft', date: '2026-12-02' } },
];
const JOURNAL = [
  { id: 'SYN-J1', data: { entry: 'SYN-0001', account: 'SYN-1000', debit: 115, credit: 0 } },
  { id: 'SYN-J2', data: { entry: 'SYN-0001', account: 'SYN-4000', debit: 0, credit: 115 } },
];

async function main() {
  const health = await call('GET', '/api/health');
  if (health.status !== 200) throw new Error(`API not healthy: ${health.status}`);
  console.log(`API ${API} healthy, ${health.json.users} user(s) present`);

  let reg = await call('POST', '/api/auth/register', OWNER);
  console.log('register:', reg.status, JSON.stringify(reg.json));
  if (reg.status === 409) {
    // Already seeded: log in and reuse the existing synthetic company.
    const login = await call('POST', '/api/auth/login', { email: OWNER.email, password: OWNER.password });
    if (login.status !== 200) throw new Error(`login failed: ${login.status} ${JSON.stringify(login.json)}`);
    console.log('existing synthetic owner, logged in');
  } else {
    const token = latestToken(OWNER.email);
    const verify = await call('POST', '/api/auth/verify', { token });
    console.log('verify:', verify.status, JSON.stringify(verify.json).slice(0, 160));
    const login = await call('POST', '/api/auth/login', { email: OWNER.email, password: OWNER.password });
    if (login.status !== 200) throw new Error(`login failed: ${login.status} ${JSON.stringify(login.json)}`);
    console.log('login: 200');
  }

  const me = await call('GET', '/api/auth/me');
  let companyId = me.json?.user?.companyId || me.json?.companyId || null;
  const list = await call('GET', '/api/companies');
  const existing = (list.json?.companies || []).find((c) => c.name === COMPANY.name);
  if (companyId) {
    console.log('active company already set:', companyId);
  } else if (existing) {
    companyId = existing.id;
  } else {
    const created = await call('POST', '/api/companies', COMPANY);
    if (created.status !== 201) throw new Error(`company create failed: ${created.status} ${JSON.stringify(created.json)}`);
    companyId = created.json.company.id;
    console.log('company created:', companyId);
  }

  if (!(me.json?.user?.companyId || me.json?.companyId)) {
    const sw = await call('POST', '/api/auth/switch-company', { companyId });
    console.log('switch-company:', sw.status);
  }

  const batches = [
    ['accounts', ACCOUNTS],
    ['customers', CUSTOMERS],
    ['products', PRODUCTS],
    ['invoices', INVOICES],
    ['Journal-Entry-Lines', JOURNAL],
  ];
  for (const [entity, records] of batches) {
    const r = await call('POST', '/api/state/records', { entity, records });
    console.log(`records ${entity}:`, r.status, JSON.stringify(r.json));
  }

  const state = await call('GET', '/api/state');
  if (state.status !== 200) throw new Error(`state failed: ${state.status}`);
  const counts = Object.fromEntries(Object.entries(state.json.counts).filter(([, v]) => v > 0));
  console.log('STATE_COUNTS', JSON.stringify(counts));
  console.log('COMPANY_ID', companyId);
  console.log('TOTAL_RECORDS', Object.values(state.json.counts).reduce((a, b) => a + b, 0));
}

main().catch((err) => { console.error('SEED_FAILED', err.message); process.exit(1); });
