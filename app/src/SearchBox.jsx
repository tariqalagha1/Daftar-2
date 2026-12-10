// The search field in the top bar: a real combobox over the local mirror.
//
// Keyboard and screen-reader behaviour follows the WAI-ARIA combobox pattern:
// the input owns the active option, the list is a listbox grouped into pages and
// records, and Escape/Enter/Tab always leave the field in a known state.
import { useEffect, useMemo, useRef, useState } from 'react';
import { navigate } from './router.jsx';
import { useLang } from './i18n.jsx';
import { useWords } from './words.js';
import { useStoreVersion } from './ui.jsx';
import { searchAll } from './search.js';
import Icon from './icons.jsx';

export default function SearchBox() {
  useStoreVersion();
  const { t, isAr } = useLang();
  const tr = useWords();
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const box = useRef(null);
  const input = useRef(null);

  const result = useMemo(
    () => searchAll(query, { tr, isAr }),
    [query, tr, isAr],
  );

  const items = useMemo(() => [...result.pages, ...result.records], [result]);

  useEffect(() => {
    setActive(0);
  }, [query]);

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (ev) => {
      if (box.current && !box.current.contains(ev.target)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  // Ctrl/⌘+K is the shortcut every keyboard user tries first.
  useEffect(() => {
    const onKey = (ev) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') {
        ev.preventDefault();
        input.current?.focus();
        input.current?.select();
        setOpen(true);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const go = (item) => {
    if (!item) return;
    navigate(item.href);
    setOpen(false);
    setQuery('');
    input.current?.blur();
  };

  const onKeyDown = (ev) => {
    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      setOpen(true);
      setActive((i) => (items.length ? (i + 1) % items.length : 0));
    } else if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      setOpen(true);
      setActive((i) => (items.length ? (i - 1 + items.length) % items.length : 0));
    } else if (ev.key === 'Enter') {
      if (open && items[active]) {
        ev.preventDefault();
        go(items[active]);
      }
    } else if (ev.key === 'Home' && open) {
      setActive(0);
    } else if (ev.key === 'End' && open) {
      setActive(items.length ? items.length - 1 : 0);
    } else if (ev.key === 'Escape') {
      if (open) {
        ev.preventDefault();
        setOpen(false);
      } else if (query) {
        setQuery('');
      }
    } else if (ev.key === 'Tab') {
      setOpen(false);
    }
  };

  const showList = open && query.trim().length > 0;
  const optionId = (item) => `search-${item.key.replace(/[^a-zA-Z0-9:_-]/g, '-')}`;
  let cursor = -1;

  return (
    <div className="topsearch" ref={box}>
      <input
        ref={input}
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onKeyDown={onKeyDown}
        placeholder={t('searchAll')}
        aria-label={t('searchAll')}
        role="combobox"
        aria-expanded={showList}
        aria-controls="global-search-list"
        aria-autocomplete="list"
        aria-activedescendant={showList && items[active] ? optionId(items[active]) : undefined}
        autoComplete="off"
        spellCheck="false"
        type="search"
      />
      <Icon name="search" />

      {showList && (
        <div className="search-pop card" id="global-search-list" role="listbox" aria-label={t('searchAll')}>
          {result.pages.length > 0 && (
            <div role="group" aria-label={t('searchPages')}>
              <div className="search-group" aria-hidden="true">{t('searchPages')}</div>
              {result.pages.map((page) => {
                cursor += 1;
                const at = cursor;
                return (
                  <div
                    key={page.key}
                    id={optionId(page)}
                    role="option"
                    aria-selected={at === active}
                    className={`search-row${at === active ? ' on' : ''}`}
                    onMouseEnter={() => setActive(at)}
                    onMouseDown={(e) => { e.preventDefault(); go(page); }}
                  >
                    <span className="search-ico"><Icon name="book" size={16} /></span>
                    <span className="search-text">
                      <b>{page.label}</b>
                      <small>{page.sub}</small>
                    </span>
                  </div>
                );
              })}
            </div>
          )}

          {result.records.length > 0 && (
            <div role="group" aria-label={t('searchRecords')}>
              <div className="search-group" aria-hidden="true">{t('searchRecords')}</div>
              {result.records.map((rec) => {
                cursor += 1;
                const at = cursor;
                return (
                  <div
                    key={rec.key}
                    id={optionId(rec)}
                    role="option"
                    aria-selected={at === active}
                    className={`search-row${at === active ? ' on' : ''}`}
                    onMouseEnter={() => setActive(at)}
                    onMouseDown={(e) => { e.preventDefault(); go(rec); }}
                  >
                    <span className="search-ico"><Icon name="search" size={16} /></span>
                    <span className="search-text">
                      <b>{rec.label}</b>
                      <small>{rec.sub}</small>
                    </span>
                  </div>
                );
              })}
            </div>
          )}

          {items.length === 0 && (
            <div className="search-empty" role="status">
              {t('searchNoResults')} <b>{query.trim()}</b>
            </div>
          )}

          <div className="search-foot" aria-hidden="true">
            <span>{items.length ? `${result.total} ${t('results')}` : ''}</span>
            <span>{t('searchHint')}</span>
          </div>
        </div>
      )}
    </div>
  );
}
