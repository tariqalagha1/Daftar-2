/**
 * Synthetic fixture builder for DAFTAR2-PRESSURE-TEST-001 — two-phase under
 * single-writer database ownership.
 *
 * The app enforces one owner process per SQLite file (src/db-sqlite.js
 * acquireOwnership): a second process opening the file would let SQLite delete
 * the live server's WAL on close, so the app refuses it with DB_OWNERSHIP.
 * The fixture therefore runs in two separate OS processes around server boot:
 *
 *   FIXTURE_PHASE=seed  — BEFORE the server starts. Opens the database through
 *                         the app's own data layer (allowed: nobody owns it
 *                         yet), inserts the load-test accounts and their
 *                         sessions, writes FIXTURE_SEED, closes cleanly.
 *   FIXTURE_PHASE=api   — AFTER the server is up. Never touches the database:
 *                         creates companies, memberships, master data and the
 *                         first documents through the REAL HTTP API.
 *
 * Accounts/sessions are provisioned directly (not via /api/auth/register)
 * because the public registration endpoint is deliberately capped at 10
 * registrations/hour/IP and login at 30/15min/IP (that cap is itself measured
 * in the auth scenario, TEST-005) and because the pressure login uses
 * fixture-issued session tokens.
 *
 * Env in: FIXTURE_PHASE (seed|api), FIXTURE_DB, FIXTURE_DATA, FIXTURE_OUTBOX,
 *         FIXTURE_BASE, FIXTURE_TENANTS, FIXTURE_OUT, FIXTURE_SEED
 */
import fs from 'node:fs';
import { api } from './lib.mjs';

const PHASE = process.env.FIXTURE_PHASE;
const N = Number(process.env.FIXTURE_TENANTS || 4);
const PASSWORD = 'LoadTest#2026';
const now = () => new Date().toISOString();
const tomorrow = () => new Date(Date.now() + 2 * 86400000).toISOString();

async function seedPhase() {
  process.env.DAFTAR_DB = 'sqlite';
  process.env.DAFTAR_SQLITE_PATH = process.env.FIXTURE_DB;
  process.env.DAFTAR_DATA_DIR = process.env.FIXTURE_DATA;
  process.env.OUTBOX_DIR = process.env.FIXTURE_OUTBOX;

  const { query, pool } = await import('../app-auth/src/db.js');
  const { hashPassword, sha256, randomToken } = await import('../app-auth/src/util.js');

  const q = async (text, params) => (await query(text, params)).rows;
  const tenants = [];
  for (let i = 0; i < N; i += 1) {
    const cid = `t${String(i).padStart(3, '0')}`;
    const pwHash = hashPassword(PASSWORD);
    const users = {};
    for (const role of ['owner', 'accountant', 'viewer']) {
      const id = `lt-${cid}-${role}`;
      const email = `${cid}-${role}@loadtest.local`;
      await q(
        `INSERT INTO app_user (id, full_name, email, email_normalized, email_verified_at, password_hash, locale, status)
         VALUES ($1,$2,$3,$4,$5,$6,'ar','active')`,
        [id, `LoadTest ${cid} ${role}`, email, email, now(), pwHash],
      );
      const token = `lttok-${cid}-${role}-${randomToken(18)}`;
      await q(
        `INSERT INTO auth_session (id, user_id, company_id, token_hash, label, remember, expires_at)
         VALUES ($1,$2,NULL,$3,'pressure-test',1,$4)`,
        [`ls-${cid}-${role}`, id, sha256(token), tomorrow()],
      );
      users[role] = { id, email, token };
    }
    tenants.push({ idx: i, cid, users });
  }
  fs.writeFileSync(process.env.FIXTURE_SEED, JSON.stringify({ tenants, password: PASSWORD }, null, 2));
  await pool.end();
  console.log(JSON.stringify({ ok: true, phase: 'seed', tenants: tenants.length }));
  process.exit(0);
}

async function apiPhase() {
  const BASE = process.env.FIXTURE_BASE;
  const OUT = process.env.FIXTURE_OUT;
  const seed = JSON.parse(fs.readFileSync(process.env.FIXTURE_SEED, 'utf8'));

  async function seedTenant(t) {
    const { idx: i, cid, users } = t;

    // Company is created through the public API (owner flow).
    const co = await api(BASE, 'POST', '/api/companies', { token: users.owner.token, body: { name: `شركة اختبار ${cid}`, locale: 'ar', currency: 'SAR' } });
    if (co.status !== 201) throw new Error(`company create failed ${co.status} ${co.text.slice(0, 200)}`);
    const companyId = co.json.company.id;

    // Additional members through the membership API (users already exist).
    for (const role of ['accountant', 'viewer']) {
      const add = await api(BASE, 'POST', `/api/companies/${companyId}/members`, {
        token: users.owner.token, body: { email: users[role].email, role },
      });
      if (add.status !== 201) throw new Error(`member ${role} failed ${add.status} ${add.text.slice(0, 200)}`);
    }
    for (const role of ['owner', 'accountant', 'viewer']) {
      const sw = await api(BASE, 'POST', '/api/auth/switch-company', { token: users[role].token, body: { companyId } });
      if (sw.status !== 200) throw new Error(`switch failed ${sw.status} ${sw.text.slice(0, 160)}`);
    }

    const acc = users.accountant.token;
    const save = (entity, records) => api(BASE, 'POST', '/api/state/records', { token: acc, body: { entity, records } });

    const customers = Array.from({ length: 20 }, (_, k) => ({
      id: `cust-${k + 1}`,
      data: { name: `عميل ${cid} ${k + 1}`, phone: `0100000${String(k).padStart(4, '0')}`, email: `cust${k + 1}@loadtest.local`, city: 'الرياض', balance: 0 },
    }));
    const suppliers = Array.from({ length: 10 }, (_, k) => ({
      id: `sup-${k + 1}`,
      data: { name: `مورد ${cid} ${k + 1}`, code: `S-${k + 1}`, phone: `0110000${String(k).padStart(4, '0')}`, email: `sup${k + 1}@loadtest.local`, city: 'جدة', type: 'شركة', balance: 0 },
    }));
    const products = Array.from({ length: 10 }, (_, k) => ({
      id: `prd-${k + 1}`,
      data: { code: `P-${k + 1}`, name: `منتج ${cid} ${k + 1}`, category: 'أثاث', price: 100 + k * 50, qty: 50 },
    }));
    for (const [entity, records] of [['customers', customers], ['suppliers', suppliers], ['products', products]]) {
      const r = await save(entity, records);
      if (r.status !== 200) throw new Error(`seed ${entity} failed ${r.status} ${r.text.slice(0, 200)}`);
    }

    // First accounting documents — automatic recognition must fire from the first one.
    const firstInvoice = await save('invoices', [{
      id: 'seed-inv-1',
      data: { number: `SINV-${cid}-1`, date: '2026-12-01', due: '2026-12-31', customer: `عميل ${cid} 1`, customerId: 'cust-1', vat: 15, total: 1150,
        lines: [{ productId: 'prd-1', description: `منتج ${cid} 1`, qty: 2, price: 500, vatRate: 15 }] },
    }]);
    if (firstInvoice.status !== 200) throw new Error(`seed invoice failed ${firstInvoice.status} ${firstInvoice.text.slice(0, 240)}`);
    const postedFirst = firstInvoice.json?.posting?.posted ?? 0;

    const rcp = await save('receipts', [{ id: 'seed-rcp-1', data: { number: `SRCP-${cid}-1`, date: '2026-12-05', customer: `عميل ${cid} 1`, customerId: 'cust-1', method: 'بنك', account: '1010', total: 400 } }]);
    const pur = await save('purchases', [{ id: 'seed-pur-1', data: { number: `SPUR-${cid}-1`, date: '2026-12-03', due: '2027-01-03', supplier: `مورد ${cid} 1`, supplierId: 'sup-1', total: 2300, status: 'غير مدفوعة' } }]);

    const tb = await api(BASE, 'GET', '/api/reports/trial-balance?from=2026-01-01&to=2026-12-31', { token: acc });
    const debit = tb.json?.totals?.debit ?? tb.json?.totalDebit;
    const credit = tb.json?.totals?.credit ?? tb.json?.totalCredit;
    const ls = await api(BASE, 'GET', '/api/reports/ledger/status', { token: acc });

    return {
      idx: i, cid, companyId, users, password: PASSWORD,
      seed: {
        firstInvoicePosted: postedFirst,
        receiptPosted: rcp.json?.posting?.posted ?? 0,
        purchasePosted: pur.json?.posting?.posted ?? 0,
        trialBalance: { debit: String(debit ?? ''), credit: String(credit ?? ''), rows: tb.json?.rows?.length ?? 0, balanced: debit === credit },
        ledgerStatus: ls.json,
      },
    };
  }

  const tenants = [];
  for (const t of seed.tenants) tenants.push(await seedTenant(t));

  const result = { createdAt: new Date().toISOString(), tenants, password: PASSWORD };
  fs.writeFileSync(OUT, JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ ok: true, phase: 'api', tenants: tenants.length, out: OUT, sample: { firstInvoicePosted: tenants[0]?.seed?.firstInvoicePosted, tb: tenants[0]?.seed?.trialBalance } }));
}

if (PHASE === 'seed') await seedPhase();
else if (PHASE === 'api') await apiPhase();
else { console.error('FIXTURE_PHASE must be seed or api'); process.exit(2); }
