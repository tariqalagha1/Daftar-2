import { useMemo, useState } from 'react';
import { createRow, getRow, updateRow, toast, money } from '../store.js';
import { useLang } from '../i18n.jsx';
import { useWords } from '../words.js';
import { navigate, useRouter } from '../router.jsx';
import Icon from '../icons.jsx';
import { poolsFor } from './pools.js';

export default function FormPage({ entity, mode }) {
  const { t, isAr } = useLang();
  const tr = useWords();
  const { query } = useRouter();
  const id = query.get('id');
  const existing = id ? getRow(entity.key, id) : null;

  const [values, setValues] = useState(() => {
    if (existing) return { ...existing };
    const base = {};
    for (const f of entity.fields) {
      if (f.type === 'date') base[f.k] = new Date().toISOString().slice(0, 10);
      else if (f.type === 'percent') base[f.k] = 15;
      else if (f.type === 'status') base[f.k] = f.options[0];
      else if (f.options) base[f.k] = '';
      else base[f.k] = '';
    }
    return base;
  });
  const [errors, setErrors] = useState({});
  const pools = useMemo(() => poolsFor(), []);

  const label = (f) => (isAr ? f.ar : f.en);
  const required = (f) => entity.fields.indexOf(f) < 2;

  function set(k, v) {
    setValues((prev) => ({ ...prev, [k]: v }));
    setErrors((e) => ({ ...e, [k]: undefined }));
  }

  function submit(ev) {
    ev.preventDefault();
    const next = {};
    entity.fields.forEach((f) => {
      if (required(f) && String(values[f.k] ?? '').trim() === '') {
        next[f.k] = t('required');
      }
      if ((f.type === 'money' || f.type === 'number' || f.type === 'percent') && values[f.k] !== '' && isNaN(Number(values[f.k]))) {
        next[f.k] = isAr ? 'أدخل رقماً صحيحاً' : 'Enter a valid number';
      }
    });
    setErrors(next);
    if (Object.keys(next).length) {
      toast(isAr ? 'تحقق من الحقول المطلوبة' : 'Please check the required fields');
      return;
    }
    const payload = { ...values };
    entity.fields.forEach((f) => {
      if (['money', 'number', 'percent'].includes(f.type)) payload[f.k] = Number(payload[f.k] || 0);
    });
    if (mode === 'edit' && id) {
      updateRow(entity.key, id, payload);
    } else {
      createRow(entity.key, payload);
    }
    toast(t('saved'));
    navigate(entity.path);
  }

  const total = Number(values.total) || 0;
  const vatRate = Number(values.vat) || 0;
  const showMoney = entity.fields.some((f) => f.k === 'total');

  return (
    <div>
      <div className="page-head">
        <div>
          <div className="crumbs">
            <a href="/Dashboard">{t('dashboard')}</a> / <a href={entity.path}>{isAr ? entity.ar : entity.en}</a> /{' '}
            <b>{mode === 'edit' ? t('editRecord') : t('newRecord')}</b>
          </div>
          <h1>{mode === 'edit' ? t('editRecord') : t('newRecord')}</h1>
          <p>{isAr ? entity.desc : entity.descEn}</p>
        </div>
        <div className="spacer" />
        <a className="btn btn-ghost" href={entity.path}>
          <Icon name="back" size={16} /> {t('backToList')}
        </a>
      </div>

      <form className="card" onSubmit={submit} noValidate>
        <div className="card-pad">
          <div className="form-grid">
            {entity.fields.map((f) => {
              const err = errors[f.k];
              const pool = f.source ? pools[f.source] || [] : null;
              const common = {
                id: `f-${f.k}`,
                className: `control${err ? ' bad' : ''}`,
                value: values[f.k] ?? '',
                onChange: (e) => set(f.k, e.target.value),
                'aria-invalid': !!err,
              };
              return (
                <div className={`field${f.type === 'text' && f.k === 'desc' ? ' full' : ''}`} key={f.k}>
                  <label htmlFor={`f-${f.k}`}>
                    {label(f)}
                    {required(f) && <span className="req">*</span>}
                  </label>

                  {f.type === 'status' ? (
                    <select {...common}>
                      {f.options.map((o) => (
                        <option key={o} value={o}>
                          {tr(o)}
                        </option>
                      ))}
                    </select>
                  ) : f.type === 'select' && pool ? (
                    <select {...common}>
                      <option value="">{isAr ? '— اختر —' : '— select —'}</option>
                      {pool.map((o) => (
                        <option key={o} value={o}>
                          {tr(o)}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      {...common}
                      type={
                        f.type === 'money' || f.type === 'number' || f.type === 'percent'
                          ? 'number'
                          : f.type === 'date'
                            ? 'date'
                            : f.type === 'email'
                              ? 'email'
                              : f.type === 'phone'
                                ? 'tel'
                                : 'text'
                      }
                      inputMode={f.type === 'phone' ? 'tel' : undefined}
                      placeholder={label(f)}
                      step={f.type === 'percent' ? '0.1' : f.type === 'money' ? '0.01' : undefined}
                      min={f.type === 'money' || f.type === 'number' ? 0 : undefined}
                    />
                  )}

                  {f.k === 'vat' && <div className="hint">{isAr ? 'تُحسب على الإجمالي قبل الضريبة.' : 'Applied to the amount before tax.'}</div>}
                  {err && <div className="err">{err}</div>}
                </div>
              );
            })}
          </div>

          {showMoney && (
            <div
              style={{
                marginTop: 20,
                padding: 16,
                background: 'var(--light)',
                borderRadius: 10,
                display: 'flex',
                gap: 28,
                flexWrap: 'wrap',
              }}
            >
              <div>
                <div style={{ color: 'var(--muted)', fontSize: 13 }}>{isAr ? 'الإجمالي قبل الضريبة' : 'Net'}</div>
                <b style={{ fontSize: 18, color: 'var(--brand-dark)' }}>{money(total)}</b>
              </div>
              <div>
                <div style={{ color: 'var(--muted)', fontSize: 13 }}>{isAr ? 'الضريبة' : 'VAT'}</div>
                <b style={{ fontSize: 18, color: 'var(--brand-dark)' }}>
                  {money((total * vatRate) / 100)}
                </b>
              </div>
              <div>
                <div style={{ color: 'var(--muted)', fontSize: 13 }}>{isAr ? 'الإجمالي بعد الضريبة' : 'Total with tax'}</div>
                <b style={{ fontSize: 18, color: 'var(--brand)' }}>
                  {money(total + (total * vatRate) / 100)}
                </b>
              </div>
            </div>
          )}
        </div>

        <div className="form-actions">
          <button type="submit" className="btn btn-brand">
            <Icon name="check" size={16} /> {t('save')}
          </button>
          <a className="btn btn-ghost" href={entity.path}>
            {t('cancel')}
          </a>
        </div>
      </form>
    </div>
  );
}
