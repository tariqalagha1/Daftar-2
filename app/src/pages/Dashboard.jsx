import { useMemo } from 'react';
import { rows, fmt } from '../store.js';
import { entities } from '../schema.js';
import { useLang } from '../i18n.jsx';
import { useWords } from '../words.js';
import { useStoreVersion, StatusPill, Money } from '../ui.jsx';
import Icon from '../icons.jsx';

export default function Dashboard() {
  useStoreVersion();
  const { t, isAr } = useLang();
  const tr = useWords();
  const invoices = rows('invoices');
  const customers = rows('customers');
  const purchases = rows('purchases');
  const products = rows('products');

  const totals = useMemo(() => {
    const sum = (list) => list.reduce((acc, r) => acc + (Number(r.total) || 0), 0);
    const paid = invoices.filter((r) => r.status === 'مدفوعة');
    return {
      sales: sum(invoices),
      paid: sum(paid),
      purchases: sum(purchases),
      due: sum(invoices.filter((r) => r.status !== 'مدفوعة' && r.status !== 'ملغاة')),
      count: invoices.length,
    };
  }, [invoices, purchases]);

  const months = useMemo(() => {
    const labels = isAr
      ? ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو']
      : ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun'];
    const sales = [72, 88, 64, 96, 81, 100];
    const cost = [48, 55, 42, 60, 52, 66];
    return labels.map((label, i) => ({ label, sales: sales[i], cost: cost[i] }));
  }, [isAr]);

  const statuses = useMemo(() => {
    const map = new Map();
    invoices.forEach((r) => map.set(r.status, (map.get(r.status) || 0) + 1));
    return [...map.entries()];
  }, [invoices]);

  const topCustomers = useMemo(() => {
    const map = new Map();
    invoices.forEach((r) => map.set(r.customer, (map.get(r.customer) || 0) + (Number(r.total) || 0)));
    return [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  }, [invoices]);

  const totalStatus = statuses.reduce((a, s) => a + s[1], 0) || 1;
  const palette = { 'مدفوعة': '#268f87', 'غير مدفوعة': '#e8a33d', 'مدفوعة جزئيا': '#4b8bd6', 'ملغاة': '#d60000' };

  let offset = 0;
  const donut = statuses.map(([k, v]) => {
    const share = v / totalStatus;
    const seg = { label: k, value: v, share, dash: `${share * 2 * Math.PI * 54} ${2 * Math.PI * 54}`, offset };
    offset -= share * 2 * Math.PI * 54;
    return seg;
  });

  const kpis = [
    { label: isAr ? 'إجمالي المبيعات' : 'Total sales', value: totals.sales, icon: 'chart', sub: `${invoices.length} ${isAr ? 'فاتورة' : 'invoices'}` },
    { label: isAr ? 'المبالغ المحصلة' : 'Collected', value: totals.paid, icon: 'wallet', sub: isAr ? 'مدفوع بالكامل' : 'fully paid' },
    { label: isAr ? 'المبالغ المستحقة' : 'Outstanding', value: totals.due, icon: 'clock', sub: isAr ? 'بانتظار السداد' : 'awaiting payment' },
    { label: isAr ? 'المشتريات' : 'Purchases', value: totals.purchases, icon: 'cart', sub: `${products.length} ${isAr ? 'منتج' : 'products'}` },
  ];

  const quick = [
    { label: t('newInvoice'), href: '/invoices/new', icon: 'invoice' },
    { label: t('newCustomer'), href: '/customers/new', icon: 'users' },
    { label: t('addProduct'), href: '/products/new', icon: 'box' },
    { label: t('newRecord'), href: '/purchases/new', icon: 'cart' },
  ];

  return (
    <div>
      <div className="page-head">
        <div>
          <h1>{t('dashboard')}</h1>
          <p>{isAr ? 'ملخص حركة المنشأة خلال الفترة الحالية.' : 'A summary of the business for the current period.'}</p>
        </div>
        <div className="spacer" />
        <a className="btn btn-brand" href="/invoices/new">
          <Icon name="plus" size={16} /> {t('newInvoice')}
        </a>
        <a className="btn btn-ghost" href="/invoices">
          {isAr ? 'كل الفواتير' : 'All invoices'}
        </a>
      </div>

      <div className="kpis">
        {kpis.map((k) => (
          <div className="kpi" key={k.label}>
            <div className="k-top">
              <span>{k.label}</span>
              <span className="k-ico">
                <Icon name={k.icon} size={18} />
              </span>
            </div>
            <div className="k-val">
              <Money value={k.value} /> <span style={{ fontSize: 12, color: 'var(--muted)' }}>{isAr ? 'ر.س' : 'SAR'}</span>
            </div>
            <div className="k-sub">{k.sub}</div>
          </div>
        ))}
      </div>

      <div className="grid-2">
        <div className="card">
          <div className="card-head">
            <h2>{t('revenue')}</h2>
            <div className="spacer" />
            <span className="pill info">{isAr ? 'آخر 6 أشهر' : 'Last 6 months'}</span>
          </div>
          <div className="card-pad">
            <div className="bars">
              {months.map((m) => (
                <div className="bar-col" key={m.label}>
                  <div className="bar" style={{ height: `${m.sales}%` }} title={`${m.label}: ${m.sales}`} />
                  <div className="bar alt" style={{ height: `${m.cost}%` }} title={`${m.label}: ${m.cost}`} />
                  <span>{m.label}</span>
                </div>
              ))}
            </div>
            <div className="legend" style={{ gridTemplateColumns: 'repeat(2, minmax(0,1fr))', marginTop: 12 }}>
              <span>
                <i style={{ background: '#268f87' }} />
                {isAr ? 'المبيعات' : 'Sales'}
              </span>
              <span>
                <i style={{ background: '#cfd8dd' }} />
                {isAr ? 'المشتريات' : 'Purchases'}
              </span>
            </div>
          </div>
        </div>

        <div className="card">
          <div className="card-head">
            <h2>{t('byStatus')}</h2>
          </div>
          <div className="card-pad">
            <div className="donut-wrap">
              <svg width="140" height="140" viewBox="0 0 140 140" role="img" aria-label={t('byStatus')}>
                <circle cx="70" cy="70" r="54" fill="none" stroke="#eef1f3" strokeWidth="18" />
                {donut.map((s) => (
                  <circle
                    key={s.label}
                    cx="70"
                    cy="70"
                    r="54"
                    fill="none"
                    stroke={palette[s.label] || '#878a99'}
                    strokeWidth="18"
                    strokeDasharray={s.dash}
                    strokeDashoffset={s.offset}
                    transform="rotate(-90 70 70)"
                  />
                ))}
                <text x="70" y="66" textAnchor="middle" fontSize="16" fontWeight="700" fill="#2e4652">
                  {invoices.length}
                </text>
                <text x="70" y="84" textAnchor="middle" fontSize="10" fill="#878a99">
                  {isAr ? 'فاتورة' : 'invoices'}
                </text>
              </svg>
              <div className="legend">
                {statuses.map(([k, v]) => (
                  <span key={k}>
                    <i style={{ background: palette[k] || '#878a99' }} />
                    {tr(k)} ({v})
                  </span>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="grid-2b">
        <div className="card">
          <div className="card-head">
            <h2>{t('recentInvoices')}</h2>
            <div className="spacer" />
            <a href="/invoices" style={{ color: 'var(--brand)', fontSize: 13 }}>
              {isAr ? 'عرض الكل' : 'View all'}
            </a>
          </div>
          <div className="table-scroll">
            <table className="data" style={{ minWidth: 0 }}>
              <thead>
                <tr>
                  <th>{isAr ? 'الرقم' : 'No.'}</th>
                  <th>{isAr ? 'العميل' : 'Customer'}</th>
                  <th>{isAr ? 'الإجمالي' : 'Total'}</th>
                  <th>{t('status')}</th>
                </tr>
              </thead>
              <tbody>
                {invoices.slice(0, 5).map((r) => (
                  <tr key={r.id}>
                    <td>
                      <a href={`/invoices/view?id=${r.id}`} style={{ color: 'var(--brand)' }}>
                        {r.number}
                      </a>
                    </td>
                    <td className="wrap">{tr(r.customer)}</td>
                    <td>{fmt(r.total, 'money')}</td>
                    <td>
                      <StatusPill value={r.status} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="card">
          <div className="card-head">
            <h2>{t('topCustomers')}</h2>
          </div>
          <div>
            {topCustomers.map(([name, amount], i) => (
              <div className="list-line" key={name}>
                <span className="avatar" style={{ background: '#eef6f5' }}>
                  {String(i + 1)}
                </span>
                <div>
                  {tr(name)}
                  <div className="mut">{customers.length} {isAr ? 'عميل مسجل' : 'customers'}</div>
                </div>
                <div className="spacer" />
                <b style={{ color: 'var(--brand-dark)' }}>{fmt(Math.round(amount), 'money')}</b>
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="card" style={{ marginTop: 20 }}>
        <div className="card-head">
          <h2>{t('quickActions')}</h2>
        </div>
        <div className="card-pad" style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          {quick.map((q) => (
            <a className="btn btn-ghost" href={q.href} key={q.href}>
              <Icon name={q.icon} size={16} /> {q.label}
            </a>
          ))}
          <a className="btn btn-ghost" href="/reports">
            <Icon name="chart" size={16} /> {isAr ? 'التقارير' : 'Reports'}
          </a>
        </div>
      </div>
    </div>
  );
}
