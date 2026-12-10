import { useEffect, useId, useRef, useState } from 'react';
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
  const uid = useId();
  const dialog = useRef(null);
  const back = useRef(null);
  // The cancel handler is usually an inline arrow, so it changes identity on
  // every parent render. Holding it in a ref keeps the effect keyed on `open`
  // alone — otherwise every re-render would re-run the focus handover and pull
  // the caret out of whatever the user was doing inside the dialog.
  const noRef = useRef(onNo);
  noRef.current = onNo;

  // Focus moves into the dialog, stays inside it, and returns to the control
  // that opened it — Escape behaves like Cancel, never like "delete".
  useEffect(() => {
    if (!open) return undefined;
    back.current = document.activeElement;
    const node = dialog.current;
    const timer = setTimeout(() => node?.querySelector('button')?.focus(), 0);
    const onKey = (ev) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        noRef.current();
        return;
      }
      if (ev.key !== 'Tab' || !node) return;
      const list = [...node.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
        .filter((el) => !el.disabled && el.offsetParent !== null);
      if (!list.length) return;
      const head = list[0];
      const tail = list[list.length - 1];
      if (ev.shiftKey && document.activeElement === head) {
        ev.preventDefault();
        tail.focus();
      } else if (!ev.shiftKey && document.activeElement === tail) {
        ev.preventDefault();
        head.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      clearTimeout(timer);
      const target = back.current;
      if (target && target.focus) target.focus();
    };
  }, [open]);

  if (!open) return null;
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={`${uid}-title`}
      aria-describedby={`${uid}-body`}
      ref={dialog}
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(20,26,30,.4)',
        display: 'grid',
        placeItems: 'center',
        zIndex: 120,
        padding: 16,
      }}
      onClick={() => noRef.current()}
    >
      <div
        className="card card-pad"
        style={{ maxWidth: 380, width: '100%' }}
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id={`${uid}-title`} className="sr-only">{t('confirmDelete')}</h2>
        <p id={`${uid}-body`} style={{ margin: '0 0 16px' }}>{text}</p>
        <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
          <button className="btn btn-ghost" onClick={() => noRef.current()}>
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
