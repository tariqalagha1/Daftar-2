import { useEffect, useMemo, useState } from 'react';
import { useRouter } from '../router.jsx';
import { rows, deleteRow, fmt, csvFor, download, toast, tone } from '../store.js';
import { useLang } from '../i18n.jsx';
import { useWords } from '../words.js';
import { useStoreVersion, StatusPill, Confirm } from '../ui.jsx';
import Icon from '../icons.jsx';

export default function ListPage({ entity }) {
  useStoreVersion();
  const { t, isAr } = useLang();
  const tr = useWords();
  const list = rows(entity.key);
  const route = useRouter();
  const [q, setQ] = useState(route.query.get('q') || '');
  const [status, setStatus] = useState('');
  const [sort, setSort] = useState({ k: entity.fields[0].k, dir: 1 });
  const [page, setPage] = useState(1);
  const [size, setSize] = useState(8);
  const [ask, setAsk] = useState(null);

  // A search result can deep-link into this list (?q=…), including when the
  // list is already on screen — keep the field in step with the URL.
  const routeQ = route.query.get('q') || '';
  useEffect(() => {
    if (routeQ) setQ(routeQ);
  }, [route.path, routeQ]);

  const statusField = entity.fields.find((f) => f.type === 'status');

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    let out = list.filter((r) => {
      // Search works in either language: the stored word and the word shown on
      // screen both count as a match.
      const okQ =
        !needle ||
        entity.fields.some((f) => {
          const raw = String(r[f.k] ?? '');
          return (
            raw.toLowerCase().includes(needle) ||
            String(tr(raw)).toLowerCase().includes(needle)
          );
        });
      const okS = !status || !statusField || r[statusField.k] === status;
      return okQ && okS;
    });
    out = [...out].sort((a, b) => {
      const av = a[sort.k];
      const bv = b[sort.k];
      const num = typeof av === 'number' && typeof bv === 'number';
      if (num) return (av - bv) * sort.dir;
      return (
        String(tr(av ?? '')).localeCompare(String(tr(bv ?? '')), isAr ? 'ar' : 'en') * sort.dir
      );
    });
    return out;
  }, [list, q, status, sort, entity, statusField, tr, isAr]);

  const pages = Math.max(1, Math.ceil(filtered.length / size));
  const current = Math.min(page, pages);
  const slice = filtered.slice((current - 1) * size, current * size);

  function toggleSort(k) {
    setSort((s) => ({ k, dir: s.k === k ? -s.dir : 1 }));
  }

  function exportCsv() {
    download(`${entity.key}.csv`, csvFor(entity, filtered, isAr, tr));
    toast(isAr ? 'تم تصدير الملف' : 'File exported');
  }

  const label = (f) => (isAr ? f.ar : f.en);

  return (
    <div>
      <div className="page-head">
        <div>
          <div className="crumbs">
            <a href="/Dashboard">{t('dashboard')}</a> / <b>{isAr ? entity.ar : entity.en}</b>
          </div>
          <h1>{isAr ? entity.ar : entity.en}</h1>
          <p>{isAr ? entity.desc : entity.descEn}</p>
        </div>
        <div className="spacer" />
        <button className="btn btn-ghost" onClick={exportCsv}>
          <Icon name="download" size={16} /> {t('export')}
        </button>
        <a className="btn btn-brand" href={`${entity.path}/new`}>
          <Icon name="plus" size={16} /> {t('add')}
        </a>
      </div>

      <div className="card">
        <div className="toolbar">
          <div className="grow" style={{ position: 'relative' }}>
            <input
              value={q}
              onChange={(e) => {
                setQ(e.target.value);
                setPage(1);
              }}
              placeholder={`${t('search')}`}
              aria-label={t('search')}
            />
          </div>

          {statusField && (
            <select
              value={status}
              onChange={(e) => {
                setStatus(e.target.value);
                setPage(1);
              }}
              aria-label={t('status')}
            >
              <option value="">{`${t('all')} — ${label(statusField)}`}</option>
              {statusField.options.map((o) => (
                <option key={o} value={o}>
                  {tr(o)}
                </option>
              ))}
            </select>
          )}

          <select
            value={size}
            onChange={(e) => {
              setSize(Number(e.target.value));
              setPage(1);
            }}
            aria-label={isAr ? 'عدد الصفوف' : 'Rows per page'}
          >
            {[8, 12, 25, 50].map((n) => (
              <option key={n} value={n}>
                {n} / {isAr ? 'صفحة' : 'page'}
              </option>
            ))}
          </select>

          <span className="pill info">
            {filtered.length} {t('rows')}
          </span>
        </div>

        <div className="table-scroll">
          <table className="data">
            <thead>
              <tr>
                {entity.fields.map((f) => (
                  <th key={f.k} onClick={() => toggleSort(f.k)} title={label(f)}>
                    {label(f)}
                    {sort.k === f.k && <span className="arrow"> {sort.dir === 1 ? '▲' : '▼'}</span>}
                  </th>
                ))}
                <th style={{ cursor: 'default' }}>{t('actions')}</th>
              </tr>
            </thead>
            <tbody>
              {slice.map((r) => (
                <tr key={r.id}>
                  {entity.fields.map((f, i) => (
                    <td key={f.k} className={f.type === 'text' && i === 1 ? 'wrap' : ''}>
                      {f.type === 'status' ? (
                        <StatusPill value={r[f.k]} />
                      ) : f.type === 'money' ? (
                        fmt(r[f.k], 'money')
                      ) : f.k === 'number' || f.k === 'code' ? (
                        <a href={`${entity.path}/view?id=${r.id}`} style={{ color: 'var(--brand)' }}>
                          {r[f.k]}
                        </a>
                      ) : (
                        fmt(tr(r[f.k]), f.type)
                      )}
                    </td>
                  ))}
                  <td>
                    <div className="row-actions">
                      <a className="mini" href={`${entity.path}/view?id=${r.id}`} title={t('view')} aria-label={t('view')}>
                        <Icon name="eye" size={15} />
                      </a>
                      <a className="mini" href={`${entity.path}/edit?id=${r.id}`} title={t('edit')} aria-label={t('edit')}>
                        <Icon name="edit" size={15} />
                      </a>
                      <button className="mini" title={t('del')} aria-label={t('del')} onClick={() => setAsk(r)}>
                        <Icon name="trash" size={15} />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {!slice.length && (
          <div className="empty">
            {list.length ? t('noResults') : t('nothingHere')}
          </div>
        )}

        <div className="pager">
          <span className="info">
            {t('pageWord')} {current} {t('ofWord')} {pages} — {filtered.length} {t('rows')}
          </span>
          <div className="pages">
            <button onClick={() => setPage(Math.max(1, current - 1))} disabled={current === 1} aria-label="previous">
              ›
            </button>
            {Array.from({ length: pages }).slice(0, 7).map((_, i) => (
              <button key={i} className={current === i + 1 ? 'on' : ''} onClick={() => setPage(i + 1)}>
                {i + 1}
              </button>
            ))}
            <button onClick={() => setPage(Math.min(pages, current + 1))} disabled={current === pages} aria-label="next">
              ‹
            </button>
          </div>
        </div>
      </div>

      <div className="card" style={{ marginTop: 20 }}>
        <div className="card-head">
          <h2>{isAr ? 'ملخص سريع' : 'Quick summary'}</h2>
        </div>
        <div className="card-pad" style={{ display: 'flex', gap: 28, flexWrap: 'wrap' }}>
          {statusField ? (
            statusField.options.map((o) => {
              const n = list.filter((r) => r[statusField.k] === o).length;
              return (
                <div key={o}>
                  <div style={{ color: 'var(--muted)', fontSize: 13 }}>{tr(o)}</div>
                  <div style={{ fontSize: 20, fontWeight: 700, color: 'var(--brand-dark)' }}>{n}</div>
                  <span className={`pill ${tone(o)}`} style={{ fontSize: 11 }}>
                    {Math.round((n / (list.length || 1)) * 100)}%
                  </span>
                </div>
              );
            })
          ) : (
            <div>
              <div style={{ color: 'var(--muted)', fontSize: 13 }}>{t('totals')}</div>
              <div style={{ fontSize: 20, fontWeight: 700, color: 'var(--brand-dark)' }}>{list.length}</div>
            </div>
          )}
        </div>
      </div>

      <Confirm
        open={!!ask}
        text={`${t('confirmDelete')} (${ask ? tr(ask[entity.fields[0].k]) : ''})`}
        onYes={() => {
          deleteRow(entity.key, ask.id);
          setAsk(null);
          toast(t('deleted'));
        }}
        onNo={() => setAsk(null)}
      />
    </div>
  );
}
