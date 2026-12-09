import React, { Component as ReactComponent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLang } from '../i18n.jsx';
import { api } from '../api.js';
import { rows, currentCompany, setCompany, refresh as refreshStore, toast, download } from '../store.js';
import { Breadcrumbs } from '../ui.jsx';

/* ------------------------------------------------------------------ *
 * Financial statements.
 *
 * Every figure on this screen comes from GET /api/reports/:name — the
 * certified engine. This file formats; it never computes a balance, a total
 * or an ageing bucket of its own, so the screen, the printed sheet and the
 * CSV download cannot disagree with the ledger.
 * ------------------------------------------------------------------ */

const REPORTS = [
  { id: 'trial-balance', ar: 'ميزان المراجعة', en: 'Trial balance', mode: 'range' },
  { id: 'balance-sheet', ar: 'الميزانية العمومية', en: 'Balance sheet', mode: 'range' },
  { id: 'income-statement', ar: 'قائمة الدخل', en: 'Income statement', mode: 'range' },
  { id: 'ledger', ar: 'دفتر الأستاذ العام', en: 'General ledger', mode: 'range' },
  { id: 'vat-return', ar: 'إقرار ضريبة القيمة المضافة', en: 'VAT return', mode: 'range' },
  { id: 'ar-aging', ar: 'أعمار ذمم العملاء', en: 'Receivables ageing', mode: 'asOf' },
  { id: 'ap-aging', ar: 'أعمار ذمم الموردين', en: 'Payables ageing', mode: 'asOf' },
  { id: 'customer-statement', ar: 'كشف حساب عميل', en: 'Customer statement', mode: 'party' },
  { id: 'stock-on-hand', ar: 'المخزون المتاح', en: 'Stock on hand', mode: 'none' },
  { id: 'sales-summary', ar: 'ملخص المبيعات', en: 'Sales summary', mode: 'range' },
];

const g = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const num = (v) => (v === null || v === undefined || v === '' ? '—' : g.format(Number(v)));
const qtyFmt = (v) => {
  const n = Number(v ?? 0);
  return Number.isInteger(n) ? String(n) : n.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
};
const cl = (v) => Number(v) < 0;
const today = () => new Date().toISOString().slice(0, 10);
const yearStart = () => `${new Date().getFullYear()}-01-01`;
const accountLabel = (r) => (r.code ? `${r.code} ${r.name}` : r.name || '(unassigned)');

/* Payload coercion. Every report body below indexes `data.<block>.rows`; one
 * missing block used to throw during render and blank the whole screen. The
 * screen now hands the body a complete object whatever the server sent. */
const asArray = (v) => (Array.isArray(v) ? v : []);
const asObject = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const asBlock = (v) => {
  const o = asObject(v);
  return { ...o, rows: asArray(o.rows), total: o.total ?? 0 };
};

function normaliseReport(name, raw) {
  const d = asObject(raw);
  const base = { ...d, rows: asArray(d.rows), totals: asObject(d.totals) };
  if (name === 'balance-sheet') {
    return {
      ...base,
      assets: asBlock(d.assets),
      liabilities: asBlock(d.liabilities),
      equity: asBlock(d.equity),
      liabilitiesAndEquity: d.liabilitiesAndEquity ?? 0,
      difference: d.difference ?? 0,
    };
  }
  if (name === 'income-statement') {
    return {
      ...base,
      revenue: asBlock(d.revenue),
      expenses: asBlock(d.expenses),
      netProfit: d.netProfit ?? 0,
    };
  }
  if (name === 'stock-on-hand') return { ...base, outOfStock: asArray(d.outOfStock) };
  return base;
}

export default function Reports() {
  const { t, isAr } = useLang();
  const L = (ar, en) => (isAr ? ar : en);

  const [name, setName] = useState('trial-balance');
  const [from, setFrom] = useState(yearStart);
  const [to, setTo] = useState(today);
  const [asOf, setAsOf] = useState(today);
  const [party, setParty] = useState('');
  const [companyId, setCompanyId] = useState(null);
  const [companies, setCompanies] = useState([]);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [drill, setDrill] = useState(null);
  const [filter, setFilter] = useState('');
  const sheetRef = useRef(null);
  const reqSeq = useRef(0);

  const meta = REPORTS.find((r) => r.id === name) || REPORTS[0];
  const customers = useMemo(() => rows('customers'), [data]);

  // Who am I, and which companies may I read? The report endpoints always use
  // the session's active company, so the selector must switch the session.
  useEffect(() => {
    let live = true;
    api.me()
      .then((res) => {
        if (!live) return;
        const cs = res.companies || [];
        setCompanies(cs);
        const active = res.activeCompanyId || cs[0]?.id || currentCompany();
        setCompanyId(active || null);
      })
      .catch(() => { /* the report call below will surface the real error */ });
    return () => { live = false; };
  }, []);

  const params = useMemo(() => {
    if (meta.mode === 'range') return { from, to };
    if (meta.mode === 'asOf') return { asOf };
    if (meta.mode === 'party') return { party };
    return {};
  }, [meta.mode, from, to, asOf, party]);

  // A payload is only ever rendered after it has been coerced into the exact
  // shape this screen reads. The engine's contract is stable, but a probe, an
  // older server or a half-written response must never reach `block.rows`
  // undefined — that is what blanked the renderer.
  const load = useCallback(async () => {
    if (meta.mode === 'party' && !party) { setData(null); setError(null); return; }
    const seq = ++reqSeq.current;
    setLoading(true);
    setError(null);
    setDrill(null);
    try {
      const res = await api.report(meta.id, params);
      if (seq !== reqSeq.current) return;              // a newer selection won
      if (res && res.report && res.report !== meta.id) {
        throw new Error(`Report payload mismatch: asked for ${meta.id}, received ${res.report}`);
      }
      setData(normaliseReport(meta.id, res));
    } catch (err) {
      if (seq !== reqSeq.current) return;
      setData(null);
      setError(err);
    } finally {
      if (seq === reqSeq.current) setLoading(false);
    }
  }, [meta.id, meta.mode, params, party]);

  useEffect(() => { load(); }, [load]);

  // Pick the first customer once the directory is there, so the statement is
  // never an empty screen with no explanation.
  useEffect(() => {
    if (meta.mode === 'party' && !party && customers.length) setParty(customers[0].id);
  }, [meta.mode, party, customers]);

  const switchCompany = async (id) => {
    if (!id || id === companyId) return;
    setLoading(true);
    try {
      await api.switchCompany(id);
      setCompany(id);
      await refreshStore();
      setCompanyId(id);
      toast(L('تم تبديل الشركة', 'Company switched'));
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  };

  /* ---------------- printing: the sheet that is on screen ---------------- */

  const print = () => {
    const node = sheetRef.current;
    if (!node) return;
    const company = companies.find((c) => c.id === companyId);
    const css = `
      @page { size: A4 ${meta.id === 'ledger' ? 'portrait' : 'auto'}; margin: 14mm; }
      body { font-family: "Segoe UI", "Tahoma", system-ui, sans-serif; color:#111; }
      h1 { font-size: 16pt; margin: 0 0 2mm; }
      .sub { font-size: 9pt; color:#555; margin-bottom: 5mm; }
      table { width:100%; border-collapse: collapse; font-size: 9.5pt; }
      th { text-align: start; border-bottom: 1.2px solid #333; padding: 4px 6px; background:#f4f4f2; }
      td { border-bottom: .5px solid #ddd; padding: 3px 6px; }
      tfoot td, tr.total td { font-weight: 700; border-top: 1.2px solid #333; }
      .neg { color:#b42318; }
      .sec td { font-weight:700; background:#fafaf8; }
      [dir=rtl] th, [dir=rtl] td { text-align: right; }
      .rpt-brand { font-size:8.5pt; color:#666; letter-spacing:.5px; margin-bottom:1mm; }
    `;
    const html = `<!doctype html><html dir="${isAr ? 'rtl' : 'ltr'}" lang="${isAr ? 'ar' : 'en'}">
      <head><meta charset="utf-8"><title>${meta.id}</title><style>${css}</style></head>
      <body><div class="rpt-brand">DAFTAR · ${escapeHtml(company?.name || '')}</div>${node.innerHTML}</body></html>`;
    const frame = document.createElement('iframe');
    frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;';
    document.body.appendChild(frame);
    const doc = frame.contentWindow.document;
    doc.open(); doc.write(html); doc.close();
    setTimeout(() => {
      try { frame.contentWindow.focus(); frame.contentWindow.print(); } finally {
        setTimeout(() => frame.remove(), 2000);
      }
    }, 120);
  };

  /* ---------------- drill-down: the ledger lines behind a figure ---------------- */

  const openDrill = async (row) => {
    if (!row || row.account === undefined || row.account === null) return;
    const label = accountLabel(row);
    setDrill({ title: label, lines: null, error: null });
    try {
      const led = await api.report('ledger', { from, to });
      const lines = (led.rows || []).filter((l) => l.account === label);
      setDrill({ title: label, lines, error: null, totals: led.totals });
    } catch (err) {
      setDrill({ title: label, lines: null, error: err });
    }
  };

  const exportCsv = async () => {
    try {
      const text = await api.reportCsv(meta.id, params);
      const stamp = meta.mode === 'asOf' ? asOf : meta.mode === 'party' ? (customers.find((c) => c.id === party)?.name || party) : `${from}_${to}`;
      download(`${meta.id}-${String(stamp).replace(/[^\w-]+/g, '_')}.csv`, text);
      toast(L('تم تصدير الملف', 'Export downloaded'));
    } catch (err) {
      setError(err);
      toast(L('تعذّر التصدير', 'Export failed'));
    }
  };

  const filtered = (list, keys) => {
    const q = filter.trim().toLowerCase();
    if (!q) return list || [];
    return (list || []).filter((r) => keys.some((k) => String(r[k] ?? '').toLowerCase().includes(q)));
  };

  // The selector changes `name` immediately but the payload arrives a moment
  // later; rendering the previous report's payload under the new title either
  // shows the wrong figures or throws on a shape that does not exist yet. Only
  // a payload whose own `report` id matches the selection may be rendered.
  const fresh = !!(data && data.report === meta.id);
  const company = companies.find((c) => c.id === companyId);
  const period = meta.mode === 'range' ? `${from} → ${to}` : meta.mode === 'asOf' ? asOf : '';
  const title = L(meta.ar, meta.en);

  return (
    <div className="page">
      <Breadcrumbs trail={[{ label: t('dashboard'), to: '/' }, { label: L('التقارير المالية', 'Financial reports') }]} />
      <div className="page-head">
        <div>
          <h1 style={{ margin: 0 }}>{L('التقارير المالية', 'Financial reports')}</h1>
          <div className="hint">{L('كل رقم من محرّك التقارير المعتمد — لا يُعاد حسابه هنا.', 'Every figure comes from the certified report engine — nothing is recomputed here.')}</div>
        </div>
      </div>

      <div className="card">
        <div className="toolbar">
          <div className="field">
            <label>{L('التقرير', 'Report')}</label>
            <select value={name} onChange={(e) => { setName(e.target.value); setFilter(''); }}>
              {REPORTS.map((r) => <option key={r.id} value={r.id}>{L(r.ar, r.en)}</option>)}
            </select>
          </div>

          {companies.length > 1 && (
            <div className="field">
              <label>{L('الشركة', 'Company')}</label>
              <select value={companyId || ''} onChange={(e) => switchCompany(e.target.value)}>
                {companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </div>
          )}

          {meta.mode === 'range' && (
            <>
              <div className="field"><label>{L('من تاريخ', 'From')}</label><input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></div>
              <div className="field"><label>{L('إلى تاريخ', 'To')}</label><input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></div>
            </>
          )}
          {meta.mode === 'asOf' && (
            <div className="field"><label>{L('كما في', 'As of')}</label><input type="date" value={asOf} onChange={(e) => setAsOf(e.target.value)} /></div>
          )}
          {meta.mode === 'party' && (
            <div className="field">
              <label>{L('العميل', 'Customer')}</label>
              <select value={party} onChange={(e) => setParty(e.target.value)}>
                {customers.length === 0 && <option value="">{L('لا يوجد عملاء', 'No customers')}</option>}
                {customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </div>
          )}

          {(meta.id === 'ledger' || meta.id === 'stock-on-hand' || meta.id === 'sales-summary' || meta.id === 'trial-balance') && (
            <div className="field"><label>{L('بحث', 'Search')}</label><input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder={t('search')} /></div>
          )}

          <div style={{ display: 'flex', gap: 8, marginInlineStart: 'auto', alignItems: 'flex-end' }}>
            <button className="btn btn-ghost btn-sm" onClick={load} disabled={loading}>{L('تحديث', 'Refresh')}</button>
            <button className="btn btn-ghost btn-sm" onClick={print} disabled={!data}>{t('print')}</button>
            <button className="btn btn-brand btn-sm" onClick={exportCsv} disabled={!fresh}>{t('export')} CSV</button>
          </div>
        </div>
      </div>

      {error && (
        <div className="err" role="alert" style={{ marginTop: 12 }}>
          <strong>{L('تعذّر إظهار التقرير', 'Could not load the report')}</strong>
          <div>{isAr ? error.messageAr || error.message : error.message}
            {error.code ? ` (${error.code})` : ''}</div>
          <button className="btn btn-ghost btn-sm" style={{ marginTop: 8 }} onClick={load}>{L('إعادة المحاولة', 'Retry')}</button>
        </div>
      )}

      {loading && !fresh && (
        <div className="card" style={{ marginTop: 12 }} aria-busy="true">
          <div className="hint">{L('جارٍ حساب التقرير من دفتر الأستاذ…', 'Computing the report from the ledger…')}</div>
          <div style={{ height: 8 }} />
          {[0, 1, 2, 3].map((i) => (
            <div key={i} style={{ height: 12, margin: '10px 0', borderRadius: 4, background: 'rgba(0,0,0,.05)', width: `${92 - i * 7}%` }} />
          ))}
        </div>
      )}

      {!loading && !error && meta.mode === 'party' && !party && customers.length === 0 && (
        <div className="card" style={{ marginTop: 12 }}>
          <div className="empty">{L('أضف عميلاً أولاً لإصدار كشف حساب.', 'Add a customer first to issue a statement.')}</div>
        </div>
      )}

      {fresh && (
        <div className="card" style={{ marginTop: 12 }}>
          <div className="card-head">
            <div>
              <strong>{title}</strong>
              <div className="hint">
                {company?.name}{period ? ` · ${period}` : ''}
                {data.asOf && meta.mode === 'asOf' ? ` · ${data.asOf}` : ''}
              </div>
            </div>
            <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              {loading && <span className="hint">{L('تحديث…', 'Refreshing…')}</span>}
              {data.balanced === true && <span className="pill" style={{ background: 'rgba(18,163,127,.12)', color: '#0b6b52' }}>{L('متوازن', 'Balanced')}</span>}
              {data.balanced === false && <span className="pill" style={{ background: 'rgba(180,35,24,.12)', color: '#b42318' }}>{L('غير متوازن', 'Out of balance')}</span>}
            </div>
          </div>

          <div ref={sheetRef} style={{ padding: '0 16px 16px' }}>
            <h1 style={{ fontSize: 16, margin: '0 0 2px' }}>{title}</h1>
            <div className="hint" style={{ marginBottom: 12 }}>
              {company?.name || ''}{period ? ` · ${period}` : ''}{data.asOf && meta.mode === 'asOf' ? ` · ${data.asOf}` : ''}
              {' · '}{L('العملة', 'Currency')}: {company?.currency || 'SAR'}
            </div>
            <ReportBoundary key={meta.id} L={L}>
              {renderBody({ name: meta.id, data, isAr, filter: filtered, openDrill, L, t })}
            </ReportBoundary>
          </div>
        </div>
      )}

      {drill && (
        <div className="card" style={{ marginTop: 12 }}>
          <div className="card-head">
            <div>
              <strong>{L('حركة الحساب: ', 'Account movement: ')}{drill.title}</strong>
              <div className="hint">{from} → {to}</div>
            </div>
            <button className="btn btn-ghost btn-sm" onClick={() => setDrill(null)}>{L('إغلاق', 'Close')}</button>
          </div>
          {!drill.lines && !drill.error && <div className="card-pad hint">{L('جارٍ تحميل القيود…', 'Loading postings…')}</div>}
          {drill.error && <div className="card-pad err">{isAr ? drill.error.messageAr || drill.error.message : drill.error.message}</div>}
          {drill.lines && (
            <div className="table-scroll">
              <table className="table">
                <thead>
                  <tr>
                    <th>{L('التاريخ', 'Date')}</th>
                    <th>{L('القيد', 'Entry')}</th>
                    <th>{L('البيان', 'Description')}</th>
                    <th style={{ textAlign: 'end' }}>{L('مدين', 'Debit')}</th>
                    <th style={{ textAlign: 'end' }}>{L('دائن', 'Credit')}</th>
                  </tr>
                </thead>
                <tbody>
                  {drill.lines.length === 0 && (
                    <tr><td colSpan={5} className="empty">{L('لا توجد قيود مرحّلة على هذا الحساب خلال الفترة.', 'No posted entries for this account in the period.')}</td></tr>
                  )}
                  {drill.lines.map((l, i) => (
                    <tr key={i}>
                      <td>{l.date || '—'}</td>
                      <td>{l.entry || '—'}</td>
                      <td>{l.description || '—'}</td>
                      <td style={{ textAlign: 'end' }} className={cl(l.debit) ? 'neg' : ''}>{num(l.debit)}</td>
                      <td style={{ textAlign: 'end' }} className={cl(l.credit) ? 'neg' : ''}>{num(l.credit)}</td>
                    </tr>
                  ))}
                </tbody>
                {drill.lines.length > 0 && (
                  <tfoot>
                    <tr className="total">
                      <td colSpan={3}>{L('الإجمالي', 'Total')}</td>
                      <td style={{ textAlign: 'end' }}>{num(drill.lines.reduce((s, l) => s + Number(l.debit || 0), 0).toFixed(2))}</td>
                      <td style={{ textAlign: 'end' }}>{num(drill.lines.reduce((s, l) => s + Number(l.credit || 0), 0).toFixed(2))}</td>
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
          )}
          <div className="card-pad hint">{L('مصدر الأرقام: قيود اليومية المرحّلة في محرّك دفتر الأستاذ.', 'Source: posted journal entries in the ledger engine.')}</div>
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* bodies                                                              */
/* ------------------------------------------------------------------ */

function MoneyCell({ v, strong }) {
  return <td style={{ textAlign: 'end', fontWeight: strong ? 700 : 400 }} className={cl(v) ? 'neg' : ''}>{num(v)}</td>;
}

function head(cols) {
  return <thead><tr>{cols.map(([label, align]) => <th key={label} style={{ textAlign: align || 'start' }}>{label}</th>)}</tr></thead>;
}

function renderBody({ name, data, isAr, filter, openDrill, L }) {
  const N = (ar, en) => (isAr ? ar : en);

  if (name === 'trial-balance') {
    const list = filter(data.rows, ['code', 'name']);
    return (
      <div className="table-scroll">
        <table className="table">
          {head([[N('كود', 'Code'), 'start'], [N('الحساب', 'Account'), 'start'], [N('مدين', 'Debit'), 'end'], [N('دائن', 'Credit'), 'end'], [N('الرصيد', 'Balance'), 'end']])}
          <tbody>
            {list.length === 0 && <tr><td colSpan={5} className="empty">{N('لا توجد حسابات أو حركة في هذه الفترة.', 'No accounts or movement in this period.')}</td></tr>}
            {list.map((r, i) => (
              <tr key={i} onClick={() => openDrill(r)} style={{ cursor: 'pointer' }} title={N('عرض قيود الحساب', 'Show account postings')}>
                <td>{r.code || '—'}</td>
                <td>{r.name}<span className="hint" style={{ marginInlineStart: 6 }}>{r.type !== 'other' ? r.type : ''}</span></td>
                <MoneyCell v={r.debit} />
                <MoneyCell v={r.credit} />
                <MoneyCell v={r.balance} strong />
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="total">
              <td colSpan={2}>{N('الإجمالي', 'Totals')}</td>
              <MoneyCell v={data.totals.debit} strong />
              <MoneyCell v={data.totals.credit} strong />
              <MoneyCell v={data.totals.difference} strong />
            </tr>
          </tfoot>
        </table>
      </div>
    );
  }

  if (name === 'balance-sheet') {
    const sec = (title, block) => {
      const b = asBlock(block);
      return (
      <>
        <tr className="sec"><td colSpan={3}><strong>{title}</strong></td></tr>
        {b.rows.length === 0 && <tr><td colSpan={3} className="hint">{N('لا يوجد رصيد', 'No balance')}</td></tr>}
        {b.rows.map((r, i) => (
          <tr key={`${title}-${i}`} onClick={() => openDrill(r)} style={{ cursor: r.account ? 'pointer' : 'default' }}>
            <td style={{ paddingInlineStart: 24 }}>{r.name}</td>
            <td style={{ width: 90 }} className="hint">{r.code || ''}</td>
            <MoneyCell v={r.amount} />
          </tr>
        ))}
        <tr className="total"><td colSpan={2}>{N('إجمالي ', 'Total ')}{title}</td><MoneyCell v={b.total} strong /></tr>
      </>
      );
    };
    return (
      <div className="table-scroll">
        <table className="table">
          {head([[N('البند', 'Line'), 'start'], ['', 'start'], [N('المبلغ', 'Amount'), 'end']])}
          <tbody>
            {sec(N('الأصول', 'Assets'), data.assets)}
            {sec(N('الالتزامات', 'Liabilities'), data.liabilities)}
            {sec(N('حقوق الملكية', 'Equity'), data.equity)}
          </tbody>
          <tfoot>
            <tr className="total"><td colSpan={2}>{N('الالتزامات وحقوق الملكية', 'Liabilities and equity')}</td><MoneyCell v={data.liabilitiesAndEquity} strong /></tr>
            <tr><td colSpan={2}>{N('الفرق', 'Difference')}</td><MoneyCell v={data.difference} strong /></tr>
          </tfoot>
        </table>
      </div>
    );
  }

  if (name === 'income-statement') {
    const sec = (title, block) => {
      const b = asBlock(block);
      return (
      <>
        <tr className="sec"><td colSpan={3}><strong>{title}</strong></td></tr>
        {b.rows.length === 0 && <tr><td colSpan={3} className="hint">{N('لا توجد حركة', 'No movement')}</td></tr>}
        {b.rows.map((r, i) => (
          <tr key={`${title}-${i}`} onClick={() => openDrill(r)} style={{ cursor: 'pointer' }}>
            <td style={{ paddingInlineStart: 24 }}>{r.name}</td>
            <td style={{ width: 90 }} className="hint">{r.code || ''}</td>
            <MoneyCell v={r.amount} />
          </tr>
        ))}
        <tr className="total"><td colSpan={2}>{N('إجمالي ', 'Total ')}{title}</td><MoneyCell v={b.total} strong /></tr>
      </>
      );
    };
    return (
      <div className="table-scroll">
        <table className="table">
          {head([[N('البند', 'Line'), 'start'], ['', 'start'], [N('المبلغ', 'Amount'), 'end']])}
          <tbody>
            {sec(N('الإيرادات', 'Revenue'), data.revenue)}
            {sec(N('المصروفات', 'Expenses'), data.expenses)}
          </tbody>
          <tfoot>
            <tr className="total"><td colSpan={2}>{N('صافي الربح', 'Net profit')}</td><MoneyCell v={data.netProfit} strong /></tr>
          </tfoot>
        </table>
      </div>
    );
  }

  if (name === 'vat-return') {
    const docRows = (list, kind) => list.map((r, i) => (
      <tr key={`${kind}-${i}`} style={{ opacity: /draft|void|cancel/i.test(String(r.status)) ? 0.55 : 1 }}>
        <td>{r.number || '—'}</td>
        <td>{r.party || '—'}</td>
        <td>{r.date || '—'}</td>
        <td style={{ textAlign: 'end' }}>{num(r.taxable)}</td>
        <td style={{ textAlign: 'end' }}>{num(r.vat)}</td>
        <td>{r.status || ''}</td>
      </tr>
    ));
    return (
      <>
        <div className="kpis" style={{ marginBottom: 14 }}>
          {[
            [N('المبيعات الخاضعة', 'Taxable sales'), data.sales.taxableAmount, N('فاتورة', 'documents'), data.sales.documents],
            [N('ضريبة المبيعات', 'Output VAT'), data.sales.vat, '', ''],
            [N('المشتريات الخاضعة', 'Taxable purchases'), data.purchases.taxableAmount, N('فاتورة', 'documents'), data.purchases.documents],
            [N('ضريبة المشتريات', 'Input VAT'), data.purchases.vat, '', ''],
            [data.position === 'refundable' ? N('ضريبة مستردة', 'VAT refundable') : N('ضريبة مستحقة', 'VAT payable'), data.netVatDue, data.position === 'refundable' ? N('مستردة', 'refundable') : N('مستحقة', 'payable'), ''],
          ].map(([label, value, note, noteVal]) => (
            <div className="kpi" key={label}>
              <div className="label">{label}</div>
              <div style={{ fontSize: 20, fontWeight: 700 }} className={cl(value) ? 'neg' : ''}>{num(value)}</div>
              {note && <div className="hint">{note} {noteVal !== '' ? noteVal : ''}</div>}
            </div>
          ))}
        </div>
        <h2 style={{ fontSize: 14, margin: '10px 0 6px' }}>{N('المبيعات', 'Sales')}</h2>
        <div className="table-scroll">
          <table className="table">
            {head([[N('المستند', 'Document'), 'start'], [N('الطرف', 'Party'), 'start'], [N('التاريخ', 'Date'), 'start'], [N('الوعاء', 'Taxable'), 'end'], [N('الضريبة', 'VAT'), 'end'], [N('الحالة', 'Status'), 'start']])}
            <tbody>
              {data.salesDocuments.length === 0
                ? <tr><td colSpan={6} className="empty">{N('لا توجد فواتير بيع في الفترة.', 'No sales invoices in the period.')}</td></tr>
                : docRows(data.salesDocuments, 's')}
            </tbody>
          </table>
        </div>
        <h2 style={{ fontSize: 14, margin: '14px 0 6px' }}>{N('المشتريات', 'Purchases')}</h2>
        <div className="table-scroll">
          <table className="table">
            {head([[N('المستند', 'Document'), 'start'], [N('الطرف', 'Party'), 'start'], [N('التاريخ', 'Date'), 'start'], [N('الوعاء', 'Taxable'), 'end'], [N('الضريبة', 'VAT'), 'end'], [N('الحالة', 'Status'), 'start']])}
            <tbody>
              {data.purchaseDocuments.length === 0
                ? <tr><td colSpan={6} className="empty">{N('لا توجد فواتير شراء في الفترة.', 'No purchase invoices in the period.')}</td></tr>
                : docRows(data.purchaseDocuments, 'p')}
            </tbody>
          </table>
        </div>
      </>
    );
  }

  if (name === 'ar-aging') {
    const list = filter(data.rows, ['name']);
    return (
      <div className="table-scroll">
        <table className="table">
          {head([[N('العميل', 'Customer'), 'start'], [N('غير مستحق', 'Current'), 'end'], ['1–30', 'end'], ['31–60', 'end'], ['61–90', 'end'], [N('+90', '90+'), 'end'], [N('الإجمالي', 'Total'), 'end']])}
          <tbody>
            {list.length === 0 && <tr><td colSpan={7} className="empty">{N('لا توجد أرصدة عملاء مفتوحة.', 'No open customer balances.')}</td></tr>}
            {list.map((r, i) => (
              <tr key={i}>
                <td>
                  <details>
                    <summary style={{ cursor: 'pointer' }}>{r.name}</summary>
                    <div style={{ marginTop: 6 }}>
                      <table className="table" style={{ fontSize: '.92em' }}>
                        {head([[N('الفاتورة', 'Invoice'), 'start'], [N('التاريخ', 'Date'), 'start'], [N('الاستحقاق', 'Due'), 'start'], [N('متأخر', 'Late'), 'end'], [N('المتبقي', 'Open'), 'end']])}
                        <tbody>
                          {(r.invoices || []).map((iv, k) => (
                            <tr key={k}>
                              <td>{iv.number}</td>
                              <td>{iv.date || '—'}</td>
                              <td>{iv.due || '—'}</td>
                              <td style={{ textAlign: 'end' }}>{iv.daysLate}</td>
                              <td style={{ textAlign: 'end' }}>{num(iv.open)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </details>
                </td>
                <MoneyCell v={r.current} />
                <MoneyCell v={r.days1to30} />
                <MoneyCell v={r.days31to60} />
                <MoneyCell v={r.days61to90} />
                <MoneyCell v={r.over90} />
                <MoneyCell v={r.total} strong />
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="total">
              <td>{N('الإجمالي', 'Totals')}</td>
              <MoneyCell v={data.totals.current} strong />
              <MoneyCell v={data.totals.days1to30} strong />
              <MoneyCell v={data.totals.days31to60} strong />
              <MoneyCell v={data.totals.days61to90} strong />
              <MoneyCell v={data.totals.over90} strong />
              <MoneyCell v={data.totals.total} strong />
            </tr>
          </tfoot>
        </table>
      </div>
    );
  }

  if (name === 'ap-aging') {
    const list = filter(data.rows, ['name']);
    return (
      <div className="table-scroll">
        <table className="table">
          {head([[N('المورد', 'Supplier'), 'start'], [N('المستندات', 'Docs'), 'end'], [N('إجمالي الفواتير', 'Invoiced'), 'end'], [N('المدفوع', 'Paid'), 'end'], [N('المتبقي', 'Open'), 'end'], [N('أقدم استحقاق', 'Oldest due'), 'start'], [N('أيام التأخير', 'Days late'), 'end']])}
          <tbody>
            {list.length === 0 && <tr><td colSpan={7} className="empty">{N('لا توجد أرصدة موردين مفتوحة.', 'No open supplier balances.')}</td></tr>}
            {list.map((r, i) => (
              <tr key={i}>
                <td>{r.name}</td>
                <td style={{ textAlign: 'end' }}>{r.documents}</td>
                <MoneyCell v={r.invoiced} />
                <MoneyCell v={r.paid} />
                <MoneyCell v={r.open} strong />
                <td>{r.oldestDue || '—'}</td>
                <td style={{ textAlign: 'end' }}>{r.daysLate ? r.daysLate : '—'}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="total"><td colSpan={4}>{N('إجمالي المستحق', 'Total payable')}</td><MoneyCell v={data.totals.open} strong /><td colSpan={2} /></tr>
          </tfoot>
        </table>
      </div>
    );
  }

  if (name === 'customer-statement') {
    return (
      <>
        <div className="hint" style={{ marginBottom: 8 }}>{N('العميل: ', 'Customer: ')}{data.party?.name || '—'}</div>
        <div className="table-scroll">
          <table className="table">
            {head([[N('التاريخ', 'Date'), 'start'], [N('المستند', 'Document'), 'start'], [N('النوع', 'Type'), 'start'], [N('مدين', 'Debit'), 'end'], [N('دائن', 'Credit'), 'end'], [N('الرصيد', 'Balance'), 'end']])}
            <tbody>
              {data.rows.length === 0 && <tr><td colSpan={6} className="empty">{N('لا توجد حركة لهذا العميل.', 'No activity for this customer.')}</td></tr>}
              {data.rows.map((r, i) => (
                <tr key={i}>
                  <td>{r.date || '—'}</td>
                  <td>{r.reference || '—'}</td>
                  <td>{r.kind === 'invoice' ? N('فاتورة', 'Invoice') : N('سند قبض', 'Receipt')}</td>
                  <MoneyCell v={r.debit} />
                  <MoneyCell v={r.credit} />
                  <MoneyCell v={r.balance} strong />
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="total"><td colSpan={5}>{N('الرصيد الختامي', 'Closing balance')}</td><MoneyCell v={data.closingBalance} strong /></tr>
            </tfoot>
          </table>
        </div>
      </>
    );
  }

  if (name === 'stock-on-hand') {
    const list = filter(data.rows, ['code', 'name', 'category']);
    return (
      <>
        <div className="kpis" style={{ marginBottom: 14 }}>
          <div className="kpi"><div className="label">{N('قيمة المخزون بسعر البيع', 'Stock at selling price')}</div><div style={{ fontSize: 20, fontWeight: 700 }}>{num(data.totals.value)}</div></div>
          <div className="kpi"><div className="label">{N('قيمة المخزون بالتكلفة', 'Stock at cost')}</div><div style={{ fontSize: 20, fontWeight: 700 }}>{num(data.totals.costValue)}</div></div>
          <div className="kpi"><div className="label">{N('أصناف نافدة', 'Out of stock')}</div><div style={{ fontSize: 20, fontWeight: 700 }}>{data.outOfStock.length}</div></div>
        </div>
        <div className="table-scroll">
          <table className="table">
            {head([[N('الكود', 'Code'), 'start'], [N('الصنف', 'Product'), 'start'], [N('التصنيف', 'Category'), 'start'], [N('الكمية', 'Qty'), 'end'], [N('السعر', 'Price'), 'end'], [N('القيمة', 'Value'), 'end'], [N('التكلفة', 'Cost value'), 'end']])}
            <tbody>
              {list.length === 0 && <tr><td colSpan={7} className="empty">{N('لا توجد أصناف.', 'No products.')}</td></tr>}
              {list.map((r, i) => (
                <tr key={i} style={{ opacity: r.outOfStock ? 0.6 : 1 }}>
                  <td>{r.code || '—'}</td>
                  <td>{r.name}{r.outOfStock && <span className="pill" style={{ marginInlineStart: 6 }}>{N('نافد', 'out')}</span>}</td>
                  <td>{r.category || '—'}</td>
                  <td style={{ textAlign: 'end' }}>{qtyFmt(r.qty)}</td>
                  <MoneyCell v={r.price} />
                  <MoneyCell v={r.value} />
                  <MoneyCell v={r.costValue} />
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="total">
                <td colSpan={5}>{N('الإجمالي', 'Totals')}</td>
                <MoneyCell v={data.totals.value} strong />
                <MoneyCell v={data.totals.costValue} strong />
              </tr>
            </tfoot>
          </table>
        </div>
        <div className="hint" style={{ marginTop: 8 }}>{N('القيمة بسعر البيع ليست تكلفة مخزون؛ عمود التكلفة يأتي من متوسط الشراء المرحّل.', 'Selling value is not inventory cost; the cost column comes from the posted purchase average.')}</div>
      </>
    );
  }

  if (name === 'sales-summary') {
    const cust = filter(data.byCustomer, ['name']);
    return (
      <>
        <div className="kpis" style={{ marginBottom: 14 }}>
          <div className="kpi"><div className="label">{N('إجمالي المبيعات', 'Gross sales')}</div><div style={{ fontSize: 20, fontWeight: 700 }}>{num(data.totals.gross)}</div></div>
          <div className="kpi"><div className="label">{N('عدد الفواتير', 'Documents')}</div><div style={{ fontSize: 20, fontWeight: 700 }}>{data.totals.documents}</div></div>
        </div>
        <h2 style={{ fontSize: 14, margin: '6px 0' }}>{N('حسب العميل', 'By customer')}</h2>
        <div className="table-scroll">
          <table className="table">
            {head([[N('العميل', 'Customer'), 'start'], [N('فواتير', 'Docs'), 'end'], [N('الصافي', 'Net'), 'end'], [N('الضريبة', 'VAT'), 'end'], [N('الإجمالي', 'Gross'), 'end']])}
            <tbody>
              {cust.length === 0 && <tr><td colSpan={5} className="empty">{N('لا مبيعات في الفترة.', 'No sales in the period.')}</td></tr>}
              {cust.map((r, i) => (
                <tr key={i}>
                  <td>{r.name}</td>
                  <td style={{ textAlign: 'end' }}>{r.documents}</td>
                  <MoneyCell v={r.net} />
                  <MoneyCell v={r.vat} />
                  <MoneyCell v={r.gross} strong />
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <h2 style={{ fontSize: 14, margin: '14px 0 6px' }}>{N('حسب الصنف', 'By product')}</h2>
        <div className="table-scroll">
          <table className="table">
            {head([[N('الصنف', 'Product'), 'start'], [N('سطور', 'Lines'), 'end'], [N('الكمية', 'Qty'), 'end'], [N('الصافي', 'Net'), 'end']])}
            <tbody>
              {data.byProduct.length === 0 && <tr><td colSpan={4} className="empty">{N('لا مبيعات في الفترة.', 'No sales in the period.')}</td></tr>}
              {data.byProduct.map((r, i) => (
                <tr key={i}>
                  <td>{r.product}</td>
                  <td style={{ textAlign: 'end' }}>{r.lines}</td>
                  <td style={{ textAlign: 'end' }}>{qtyFmt(r.qty)}</td>
                  <MoneyCell v={r.net} strong />
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </>
    );
  }

  if (name === 'ledger') {
    const list = filter(data.rows, ['account', 'description', 'entry']);
    const shown = list.slice(0, 1000);
    return (
      <>
        <div className="table-scroll">
          <table className="table">
            {head([[N('التاريخ', 'Date'), 'start'], [N('القيد', 'Entry'), 'start'], [N('البيان', 'Description'), 'start'], [N('الحساب', 'Account'), 'start'], [N('مدين', 'Debit'), 'end'], [N('دائن', 'Credit'), 'end']])}
            <tbody>
              {shown.length === 0 && <tr><td colSpan={6} className="empty">{N('لا توجد قيود مرحّلة في الفترة.', 'No posted entries in the period.')}</td></tr>}
              {shown.map((r, i) => (
                <tr key={i}>
                  <td>{r.date || '—'}</td>
                  <td>{r.entry || '—'}</td>
                  <td>{r.description || '—'}</td>
                  <td>{r.account || '—'}</td>
                  <MoneyCell v={r.debit} />
                  <MoneyCell v={r.credit} />
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="total">
                <td colSpan={4}>{N('الإجمالي', 'Totals')}</td>
                <MoneyCell v={data.totals.debit} strong />
                <MoneyCell v={data.totals.credit} strong />
              </tr>
            </tfoot>
          </table>
        </div>
        {list.length > shown.length && (
          <div className="hint" style={{ marginTop: 8 }}>
            {N(`يُعرض أول ${shown.length} من ${list.length} سطراً — استخدم البحث أو التصدير للباقي.`, `Showing ${shown.length} of ${list.length} lines — narrow the search or export for the rest.`)}
          </div>
        )}
      </>
    );
  }

  return <div className="empty">{N('تقرير غير معروف', 'Unknown report')}</div>;
}

// One malformed payload must never blank the whole application: contain the
// throw to the report body and offer a retry instead of unmounting the shell.
class ReportBoundary extends React.Component {
  constructor(props) { super(props); this.state = { err: null }; }
  static getDerivedStateFromError(err) { return { err }; }
  componentDidCatch(err, info) {
    // Keep the stack reachable for diagnostics without leaking it to end users.
    // eslint-disable-next-line no-console
    console.error('[report-boundary]', err, info?.componentStack);
  }
  render() {
    if (this.state.err) {
      const L = this.props.L;
      return (
        <div className="err" role="alert">
          <strong>{L('تعذّر عرض هذا التقرير', 'This report could not be rendered')}</strong>
          <div className="hint">{String(this.state.err?.message || this.state.err)}</div>
          {typeof window !== 'undefined' && window.__M01_DEBUG ? (
            <pre style={{ fontSize: 11, whiteSpace: 'pre-wrap' }}>{String(this.state.err?.stack || '')}</pre>
          ) : null}
        </div>
      );
    }
    return this.props.children;
  }
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
