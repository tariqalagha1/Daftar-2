import { useEffect, useState } from 'react';
import { onToast, subscribe, tone } from './store.js';
import { useLang } from './i18n.jsx';
import { useWords } from './words.js';

// Re-render any screen when the shared store changes.
export function useStoreVersion() {
  const [, setV] = useState(0);
  useEffect(() => subscribe(() => setV((v) => v + 1)), []);
}

export function ToastHost() {
  const [items, setItems] = useState([]);
  useEffect(
    () =>
      onToast((message) => {
        const id = Math.random().toString(36).slice(2);
        setItems((list) => [...list, { id, message }]);
        setTimeout(() => setItems((list) => list.filter((i) => i.id !== id)), 2600);
      }),
    [],
  );
  if (!items.length) return null;
  return (
    <div className="toast-wrap" role="status" aria-live="polite">
      {items.map((i) => (
        <div className="toast" key={i.id}>
          {i.message}
        </div>
      ))}
    </div>
  );
}

export function StatusPill({ value }) {
  const tr = useWords();
  if (!value) return <span className="pill">{'—'}</span>;
  return <span className={`pill ${tone(value)}`}>{tr(value)}</span>;
}

export function Money({ value }) {
  const n = Number(value) || 0;
  return (
    <span style={{ fontVariantNumeric: 'tabular-nums' }}>
      {new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n)}
    </span>
  );
}

export function Breadcrumbs({ trail }) {
  const { t } = useLang();
  return (
    <div className="crumbs">
      <a href="/Dashboard">{t('dashboard')}</a>
      {trail.map((item, i) => (
        <span key={item.label}>
          {' / '}
          {item.href ? <a href={item.href}>{item.label}</a> : <b>{item.label}</b>}
        </span>
      ))}
    </div>
  );
}

export function Confirm({ open, text, onYes, onNo }) {
  const { t } = useLang();
  if (!open) return null;
  return (
    <div
      role="dialog"
      aria-modal="true"
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(20,26,30,.4)',
        display: 'grid',
        placeItems: 'center',
        zIndex: 120,
        padding: 16,
      }}
      onClick={onNo}
    >
      <div
        className="card card-pad"
        style={{ maxWidth: 380, width: '100%' }}
        onClick={(e) => e.stopPropagation()}
      >
        <p style={{ margin: '0 0 16px' }}>{text}</p>
        <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
          <button className="btn btn-ghost" onClick={onNo}>
            {t('cancel')}
          </button>
          <button className="btn btn-danger" onClick={onYes}>
            {t('del')}
          </button>
        </div>
      </div>
    </div>
  );
}
