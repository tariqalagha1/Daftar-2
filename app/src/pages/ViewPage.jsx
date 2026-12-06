import { useState } from 'react';
import { getRow, rows, deleteRow, fmt, toast } from '../store.js';
import { useLang } from '../i18n.jsx';
import { useWords } from '../words.js';
import { useRouter, navigate } from '../router.jsx';
import { useStoreVersion, StatusPill, Confirm } from '../ui.jsx';
import Icon from '../icons.jsx';

export default function ViewPage({ entity }) {
  useStoreVersion();
  const { t, isAr } = useLang();
  const tr = useWords();
  const { query } = useRouter();
  const id = query.get('id');
  const all = rows(entity.key);
  const row = (id && getRow(entity.key, id)) || all[0];
  const [ask, setAsk] = useState(false);

  if (!row) {
    return (
      <div className="card card-pad">
        <p>{t('nothingHere')}</p>
        <a className="btn btn-brand" href={`${entity.path}/new`}>
          {t('add')}
        </a>
      </div>
    );
  }

  const label = (f) => (isAr ? f.ar : f.en);
  const title = tr(row[entity.fields[0].k]);
  const statusField = entity.fields.find((f) => f.type === 'status');
  const moneyField = entity.fields.find((f) => f.type === 'money');

  return (
    <div>
      <div className="page-head">
        <div>
          <div className="crumbs">
            <a href="/Dashboard">{t('dashboard')}</a> / <a href={entity.path}>{isAr ? entity.ar : entity.en}</a> /{' '}
            <b>{String(title)}</b>
          </div>
          <h1>{String(title)}</h1>
          <p>{isAr ? entity.desc : entity.descEn}</p>
        </div>
        <div className="spacer" />
        <button className="btn btn-ghost" onClick={() => window.print()}>
          <Icon name="print" size={16} /> {t('print')}
        </button>
        <a className="btn btn-brand" href={`${entity.path}/edit?id=${row.id}`}>
          <Icon name="edit" size={16} /> {t('edit')}
        </a>
        <a className="btn btn-ghost" href={entity.path}>
          {t('backToList')}
        </a>
      </div>

      <div className="grid-2">
        <div className="card">
          <div className="card-head">
            <h2>{t('detail')}</h2>
            <div className="spacer" />
            {statusField && <StatusPill value={row[statusField.k]} />}
          </div>
          <div className="card-pad">
            <div className="detail-grid">
              {entity.fields.map((f) => (
                <div className="detail-row" key={f.k}>
                  <span className="k">{label(f)}</span>
                  <span className="v">
                    {f.type === 'status' ? <StatusPill value={row[f.k]} /> : fmt(tr(row[f.k]), f.type)}
                  </span>
                </div>
              ))}
            </div>
          </div>
          <div className="form-actions" style={{ justifyContent: 'space-between' }}>
            <button className="btn btn-danger" onClick={() => setAsk(true)}>
              <Icon name="trash" size={16} /> {t('del')}
            </button>
            <a className="btn btn-ghost" href={`${entity.path}/new`}>
              <Icon name="plus" size={16} /> {t('add')}
            </a>
          </div>
        </div>

        <div>
          {moneyField && (
            <div className="card" style={{ marginBottom: 20 }}>
              <div className="card-head">
                <h2>{isAr ? 'المبلغ' : 'Amount'}</h2>
              </div>
              <div className="card-pad">
                <div style={{ fontSize: 28, fontWeight: 800, color: 'var(--brand)' }}>
                  {fmt(row[moneyField.k], 'money')}
                </div>
                <div style={{ color: 'var(--muted)', fontSize: 13, marginTop: 4 }}>
                  {isAr ? `تاريخ السجل ${row._created || ''}` : `Recorded ${row._created || ''}`}
                </div>
              </div>
            </div>
          )}

          <div className="card">
            <div className="card-head">
              <h2>{isAr ? 'سجل النشاط' : 'Activity'}</h2>
            </div>
            <div>
              {[
                isAr ? 'أُنشئ السجل' : 'Record created',
                isAr ? 'تم التحقق من البيانات' : 'Data checked',
                isAr ? 'آخر تحديث على السجل' : 'Last updated',
              ].map((line, i) => (
                <div className="list-line" key={line}>
                  <span className="avatar" style={{ background: '#eef6f5' }}>
                    <Icon name="check" size={13} />
                  </span>
                  <div>
                    {line}
                    <div className="mut">{row._created || ''}</div>
                  </div>
                  <div className="spacer" />
                  <span className="mut">{i + 1}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      <Confirm
        open={ask}
        text={`${t('confirmDelete')} (${String(title)})`}
        onYes={() => {
          deleteRow(entity.key, row.id);
          toast(t('deleted'));
          navigate(entity.path);
        }}
        onNo={() => setAsk(false)}
      />
    </div>
  );
}
