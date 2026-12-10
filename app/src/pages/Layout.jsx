import { useEffect, useState } from 'react';
import { groups, entities } from '../schema.js';
import { rows, setCompany, refresh, subscribeSync, syncState } from '../store.js';
import { api, clearSession } from '../api.js';
import { useStoreVersion } from '../ui.jsx';
import { useLang } from '../i18n.jsx';
import { navigate, useRouter } from '../router.jsx';
import Icon, { Logo } from '../icons.jsx';

const groupIcon = {
  main: 'home',
  sales: 'invoice',
  purchases: 'cart',
  stock: 'box',
  parties: 'users',
  accounting: 'book',
  hr: 'people',
  payments: 'card',
  settings: 'settings',
};

function initialsOf(fullName, isAr) {
  const parts = String(fullName || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return isAr ? '؟' : '?';
  const first = parts[0].charAt(0);
  const last = parts.length > 1 ? parts[parts.length - 1].charAt(0) : '';
  return (first + last).toUpperCase();
}

function whenLabel(iso, isAr) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  try {
    return d.toLocaleString(isAr ? 'ar' : 'en', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  } catch (e) {
    return d.toISOString().slice(0, 10);
  }
}

export default function Layout({ children, me }) {
  useStoreVersion();
  const { path } = useRouter();
  const { t, lang, setLang, isAr } = useLang();
  const [openMenu, setOpenMenu] = useState(false);
  const [pop, setPop] = useState(null);
  const [sync, setSync] = useState(syncState());
  const [switching, setSwitching] = useState(false);

  const user = me?.user || {};
  const companies = me?.companies || [];
  const activeCompany = companies.find((c) => c.id === me?.activeCompanyId) || companies[0] || null;
  const name = user.fullName || user.email || (isAr ? 'حسابي' : 'My account');
  const initials = initialsOf(user.fullName || user.email, isAr);

  useEffect(() => {
    setOpenMenu(false);
    setPop(null);
  }, [path]);

  const isHere = (p) => path === p || path.startsWith(`${p}/`);

  useEffect(() => subscribeSync(setSync), []);

  /* ---- notification centre: counts and rows come from the server, which
     derives them from real invoices, payments and stock ---- */
  const companyId = activeCompany ? activeCompany.id : null;
  const [notifs, setNotifs] = useState({ items: [], unread: 0, loaded: false, error: null });

  async function loadNotifications({ derive = false } = {}) {
    if (!companyId) return;
    if (derive) {
      // Recompute today's alerts; best effort, because a role that may not
      // derive still has every right to read what already exists.
      try { await api.refreshNotifications(companyId); } catch (e) { /* keep listing */ }
    }
    try {
      const res = await api.notifications({ companyId, limit: 30 });
      setNotifs({ items: res.notifications || [], unread: res.unread || 0, loaded: true, error: null });
    } catch (err) {
      setNotifs((prev) => ({ ...prev, loaded: true, error: err }));
    }
  }

  useEffect(() => {
    if (!companyId) {
      setNotifs({ items: [], unread: 0, loaded: false, error: null });
      return undefined;
    }
    let live = true;
    loadNotifications({ derive: true });
    // A quiet count refresh keeps the badge honest between list loads.
    const timer = setInterval(() => {
      api.notificationCount(companyId)
        .then((res) => { if (live) setNotifs((prev) => ({ ...prev, unread: res.unread || 0 })); })
        .catch(() => { /* offline: the next tick retries */ });
    }, 60000);
    return () => { live = false; clearInterval(timer); };
  }, [companyId]);

  async function openNotification(n) {
    setPop(null);
    try {
      await api.markNotifications({ companyId, ids: [n.id] });
      setNotifs((prev) => ({
        ...prev,
        items: prev.items.map((x) => (x.id === n.id ? { ...x, read_at: x.read_at || new Date().toISOString() } : x)),
        unread: Math.max(0, prev.unread - (n.read_at ? 0 : 1)),
      }));
    } catch (e) { /* reading it must not block the jump */ }
    const link = String(n.link || '');
    const deep = link.match(/^(\/[^/]+)\/([^/?#]+)$/);
    // Alerts link to the record (/invoices/<id>); the screen wants /path/view?id=
    if (deep) navigate(`${deep[1]}/view?id=${encodeURIComponent(deep[2])}`);
    else navigate(link || '/Dashboard');
  }

  async function markAllRead() {
    try {
      const res = await api.markNotifications({ companyId, all: true });
      setNotifs((prev) => ({
        ...prev,
        unread: res.unread || 0,
        items: prev.items.map((x) => ({ ...x, read_at: x.read_at || new Date().toISOString() })),
      }));
    } catch (e) { /* the badge keeps its count until the server agrees */ }
  }

  async function logout() {
    try {
      await api.logout();
    } catch (e) {
      /* the local session is dropped either way */
    }
    clearSession();
    setCompany(null);
    setPop(null);
    navigate('/login');
  }

  async function switchCompany(id) {
    if (!id || id === activeCompany?.id) return;
    setSwitching(true);
    try {
      await api.switchCompany(id);
      setCompany(id);
      await refresh();
      setPop(null);
      navigate('/Dashboard');
    } catch (e) {
      // stay on the current company so the screen keeps matching the data
    } finally {
      setSwitching(false);
    }
  }

  return (
    <div className="shell">
      <div
        className={`overlay${openMenu ? ' show' : ''}`}
        onClick={() => setOpenMenu(false)}
        aria-hidden="true"
      />

      <aside className={`sidebar${openMenu ? ' open' : ''}`} aria-label={t('pages')}>
        <div className="sidebar-head">
          <a href="/Dashboard" style={{ display: 'flex' }}>
            <Logo />
          </a>
        </div>
        <nav className="sidebar-scroll">
          <div className="menu-title">{isAr ? 'الرئيسية' : 'Main'}</div>
          <a href="/Dashboard" className={`menu-item${path === '/Dashboard' ? ' active' : ''}`}>
            <Icon name="grid" />
            <span>{t('dashboard')}</span>
          </a>

          {groups
            .filter((g) => g.id !== 'main' && g.id !== 'settings')
            .map((g) => {
              const list = entities.filter((e) => e.group === g.id);
              if (!list.length) return null;
              return (
                <div key={g.id}>
                  <div className="menu-title">{isAr ? g.ar : g.en}</div>
                  {list.map((e) => (
                    <a
                      key={e.key}
                      href={e.path}
                      className={`menu-item${isHere(e.path) ? ' active' : ''}`}
                    >
                      <Icon name={groupIcon[g.id]} />
                      <span>{isAr ? e.ar : e.en}</span>
                      <span className="menu-count">{rows(e.key).length}</span>
                    </a>
                  ))}
                </div>
              );
            })}

          <div>
            <div className="menu-title">{isAr ? 'الإعدادات' : 'Settings'}</div>
            {entities
              .filter((e) => e.group === 'settings')
              .map((e) => (
                <a key={e.key} href={e.path} className={`menu-item${isHere(e.path) ? ' active' : ''}`}>
                  <Icon name={groupIcon.settings} />
                  <span>{isAr ? e.ar : e.en}</span>
                </a>
              ))}
            <a href="/Admin" className={`menu-item${path === '/Admin' ? ' active' : ''}`}>
              <Icon name="users" />
              <span>{isAr ? 'الإدارة' : 'Administration'}</span>
            </a>
            <a href="/settings" className={`menu-item${path === '/settings' ? ' active' : ''}`}>
              <Icon name="settings" />
              <span>{t('openSettings')}</span>
            </a>
          </div>
        </nav>
      </aside>

      <div className="main">
        <header className="topbar">
          <button
            className="icon-btn hamburger"
            aria-label="menu"
            onClick={() => setOpenMenu((v) => !v)}
          >
            <Icon name="menu" />
          </button>

          <span
            className={`sync-pill ${sync.pending ? 'is-pending' : sync.error ? 'is-error' : 'is-ok'}`}
            title={activeCompany ? activeCompany.name : ''}
            style={{
              display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11,
              padding: '4px 10px', borderRadius: 999, whiteSpace: 'nowrap',
              background: sync.error ? '#fdecec' : sync.pending ? '#fff6e5' : '#e8f5f1',
              color: sync.error ? '#b42318' : sync.pending ? '#8a5a00' : '#0f6b5c',
            }}
          >
            <i
              aria-hidden="true"
              style={{
                width: 7, height: 7, borderRadius: 999,
                background: sync.error ? '#b42318' : sync.pending ? '#d99400' : '#12a37f',
              }}
            />
            {sync.error
              ? (isAr ? 'غير متصل' : 'Offline')
              : sync.pending
                ? (isAr ? 'جارٍ الحفظ…' : 'Saving…')
                : (activeCompany ? activeCompany.name : (isAr ? 'متصل' : 'Online'))}
          </span>

          <div className="topsearch">
            <input
              placeholder={t('searchAll')}
              aria-label={t('searchAll')}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && e.currentTarget.value.trim()) {
                  const q = e.currentTarget.value.trim();
                  const hit =
                    entities.find((en) => (en.ar + en.en).includes(q)) || entities[0];
                  navigate(hit.path);
                  e.currentTarget.value = '';
                }
              }}
            />
            <Icon name="search" />
          </div>

          <div className="top-actions">
            <button
              className="icon-btn"
              aria-label={notifs.unread > 0
                ? `${t('notifications')}: ${notifs.unread} ${t('unreadNotifications')}`
                : t('notifications')}
              onClick={() => {
                const next = pop === 'bell' ? null : 'bell';
                setPop(next);
                if (next === 'bell') loadNotifications();
              }}
            >
              <Icon name="bell" />
              {notifs.unread > 0 && <span className="badge-dot" />}
            </button>
            <button
              className="icon-btn"
              aria-label={t('openSettings')}
              onClick={() => navigate('/settings')}
            >
              <Icon name="settings" />
            </button>
            <button className="user-chip" onClick={() => setPop(pop === 'user' ? null : 'user')}>
              <span className="avatar">{initials}</span>
              <span className="who">
                {name}
                <br />
                <small>{t('signedInAs')}</small>
              </span>
              <Icon name="chevronDown" size={14} />
            </button>
          </div>
        </header>

        {pop === 'bell' && (
          <div className="popover notif-popover">
            <div className="notif-head">
              <h4>{t('notifications')}</h4>
              {notifs.unread > 0 && (
                <button className="notif-mark-all" onClick={markAllRead}>{t('markAllRead')}</button>
              )}
            </div>
            {notifs.error && <p className="notif-empty">{t('notificationsUnavailable')}</p>}
            {!notifs.error && notifs.loaded && notifs.items.length === 0 && (
              <p className="notif-empty">{t('noNotifications')}</p>
            )}
            {notifs.items.map((n) => {
              const body = isAr ? (n.body_ar || n.body_en) : (n.body_en || n.body_ar);
              return (
                <button
                  key={n.id}
                  className={`notif-item${n.read_at ? ' is-read' : ''} sev-${n.severity || 'info'}`}
                  onClick={() => openNotification(n)}
                  title={n.link || ''}
                >
                  <span className="notif-title">{isAr ? (n.title_ar || n.title_en) : (n.title_en || n.title_ar)}</span>
                  {body ? <span className="notif-body">{body}</span> : null}
                  <span className="notif-when">{whenLabel(n.created_at, isAr)}</span>
                </button>
              );
            })}
          </div>
        )}

        {pop === 'user' && (
          <div className="popover">
            <h4>{t('account')}</h4>
            <p style={{ padding: '0 14px 8px', margin: 0, fontSize: 12, color: 'var(--muted, #6b7b78)' }} dir="ltr">
              {user.email}
            </p>
            <button onClick={() => navigate('/settings')}>{t('profile')}</button>
            <button
              onClick={() => {
                setLang(isAr ? 'en' : 'ar');
                setPop(null);
              }}
            >
              {isAr ? 'English' : 'العربية'}
            </button>
            <button onClick={logout}>{t('logout')}</button>

            {companies.length > 1 && (
              <>
                <h4 style={{ marginTop: 8 }}>{isAr ? 'الشركات' : 'Companies'}</h4>
                {companies.map((co) => (
                  <button
                    key={co.id}
                    disabled={switching || co.id === activeCompany?.id}
                    onClick={() => switchCompany(co.id)}
                    style={co.id === activeCompany?.id ? { fontWeight: 700 } : undefined}
                  >
                    {co.id === activeCompany?.id ? '✓ ' : ''}
                    {co.name}
                    <span style={{ float: isAr ? 'left' : 'right', opacity: 0.6, fontSize: 11 }}>
                      {co.role}
                    </span>
                  </button>
                ))}
              </>
            )}
          </div>
        )}

        {pop === 'bell' && (
          <div className="popover">
            <h4>{t('notifications')}</h4>
            <button>
              {isAr ? 'فاتورة جديدة بانتظار الإرسال' : 'A new invoice is waiting'}
            </button>
            <button>{isAr ? 'تم استلام دفعة من عميل' : 'A payment was received'}</button>
            <button>{isAr ? 'طلب إجازة بانتظار الموافقة' : 'A leave request needs review'}</button>
          </div>
        )}

        <main className="content">{children}</main>
      </div>
    </div>
  );
}
