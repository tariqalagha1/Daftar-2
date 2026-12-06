import { useMemo } from 'react';
import { rows, fmt, download, toast } from '../store.js';
import { entities } from '../schema.js';
import { useLang } from '../i18n.jsx';
import { useStoreVersion } from '../ui.jsx';
import Icon from '../icons.jsx';

export default function Reports() {
  useStoreVersion();
  const { t, isAr } = useLang();

  const data = useMemo(
    () =>
      entities.map((e) => {
        const list = rows(e.key);
        const moneyField = e.fields.find((f) => f.type === 'money');
        const total = moneyField ? list.reduce((a, r) => a + (Number(r[moneyField.k]) || 0), 0) : 0;
        return { entity: e, count: list.length, total, moneyField };
      }),
    [],
  );

  const grand = data.reduce((a, d) => a + d.total, 0);

  function exportAll() {
    const text = data
      .map((d) => `"${isAr ? d.entity.ar : d.entity.en}",${d.count},${d.total.toFixed(2)}`)
      .join('\n');
    const head = isAr ? 'الشاشة,عدد السجلات,الإجمالي' : 'Screen,Records,Total';
    download('reports.csv', `\uFEFF${head}\n${text}`);
    toast(isAr ? 'تم تصدير التقرير' : 'Report exported');
  }

  return (
    <div>
      <div className="page-head">
        <div>
          <div className="crumbs">
            <a href="/Dashboard">{t('dashboard')}</a> / <b>{isAr ? 'التقارير' : 'Reports'}</b>
          </div>
          <h1>{isAr ? 'التقارير' : 'Reports'}</h1>
          <p>{isAr ? 'ملخص لكل شاشة في النظام مع إمكانية التصدير.' : 'A summary of every screen, ready to export.'}</p>
        </div>
        <div className="spacer" />
        <button className="btn btn-ghost" onClick={exportAll}>
          <Icon name="download" size={16} /> {t('export')}
        </button>
      </div>

      <div className="kpis">
        <div className="kpi">
          <div className="k-top">{isAr ? 'عدد الشاشات' : 'Screens'}</div>
          <div className="k-val">{entities.length}</div>
        </div>
        <div className="kpi">
          <div className="k-top">{t('totals')}</div>
          <div className="k-val">{data.reduce((a, d) => a + d.count, 0)}</div>
        </div>
        <div className="kpi">
          <div className="k-top">{isAr ? 'إجمالي القيم' : 'Total value'}</div>
          <div className="k-val">{fmt(Math.round(grand), 'money')}</div>
        </div>
        <div className="kpi">
          <div className="k-top">{isAr ? 'أعلى شاشة' : 'Largest screen'}</div>
          <div className="k-val" style={{ fontSize: 16 }}>
            {isAr
              ? [...data].sort((a, b) => b.count - a.count)[0]?.entity.ar
              : [...data].sort((a, b) => b.count - a.count)[0]?.entity.en}
          </div>
        </div>
      </div>

      <div className="card">
        <div className="card-head">
          <h2>{isAr ? 'تفصيل الشاشات' : 'Per screen'}</h2>
        </div>
        <div className="table-scroll">
          <table className="data">
            <thead>
              <tr>
                <th>{isAr ? 'الشاشة' : 'Screen'}</th>
                <th>{t('totals')}</th>
                <th>{isAr ? 'القيمة' : 'Value'}</th>
                <th style={{ cursor: 'default' }}>{t('actions')}</th>
              </tr>
            </thead>
            <tbody>
              {data.map((d) => (
                <tr key={d.entity.key}>
                  <td>
                    <a href={d.entity.path} style={{ color: 'var(--brand)' }}>
                      {isAr ? d.entity.ar : d.entity.en}
                    </a>
                  </td>
                  <td>{d.count}</td>
                  <td>{d.moneyField ? fmt(d.total, 'money') : '—'}</td>
                  <td>
                    <a className="mini" href={`${d.entity.path}/new`} title={t('add')} aria-label={t('add')}>
                      <Icon name="plus" size={15} />
                    </a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
