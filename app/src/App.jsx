import { useEffect, useState } from 'react';
import { entityByPath, entities } from './schema.js';
import { useRouter, navigate } from './router.jsx';
import { useLang } from './i18n.jsx';
import Layout from './pages/Layout.jsx';
import Login from './pages/Login.jsx';
import Dashboard from './pages/Dashboard.jsx';
import ListPage from './pages/ListPage.jsx';
import FormPage from './pages/FormPage.jsx';
import ViewPage from './pages/ViewPage.jsx';
import Settings from './pages/Settings.jsx';
import Reports from './pages/Reports.jsx';
import Admin from './pages/Admin.jsx';
import Signup from './pages/Signup.jsx';
import Forgot from './pages/Forgot.jsx';
import { ToastHost } from './ui.jsx';
import { api, readToken, saveSession, clearSession } from './api.js';
import { setCompany, refresh } from './store.js';
import { installFieldLabels } from './a11y.js';

function NotFound() {
  const { t, isAr } = useLang();
  return (
    <div className="card card-pad" style={{ textAlign: 'center' }}>
      <h1 style={{ fontSize: 22, color: 'var(--brand-dark)' }}>404</h1>
      <p>{isAr ? 'هذه الصفحة غير موجودة.' : 'This page does not exist.'}</p>
      <a className="btn btn-brand" href="/Dashboard">
        {t('dashboard')}
      </a>
    </div>
  );
}

// The browser tab's title follows the same language as the page, so an English
// screen never sits under an Arabic title.
function useTitle(path) {
  const { t, isAr } = useLang();
  // Captions and controls are paired programme-wide; see a11y.js.
  useEffect(() => installFieldLabels(), []);

  useEffect(() => {
    const brand = isAr ? 'دفتر ٢' : 'Daftar 2';
    let name = '';
    if (path === '/' || path === '/login' || path === '/Home') name = t('signIn');
    else if (path === '/Signup' || path === '/signup' || path === '/register') name = t('signUp');
    else if (path === '/forgot') name = isAr ? 'استعادة كلمة المرور' : 'Reset password';
    else if (path === '/Dashboard') name = t('dashboardTitle');
    else if (path === '/settings') name = t('openSettings');
    else if (path === '/reports') name = t('reportsTitle');
    else if (path === '/Admin' || path === '/admin') name = isAr ? 'الإدارة' : 'Administration';
    else {
      const hit = entities
        .filter((e) => path.startsWith(e.path))
        .sort((a, b) => b.path.length - a.path.length)[0];
      const e = hit || entityByPath(path);
      if (e) name = isAr ? e.ar : e.en;
    }
    document.title = name ? `${name} | ${brand}` : brand;
  }, [path, isAr, t]);
}

// Restores the session from the stored token, and lets the server decide
// whether it is still valid. While this runs the app shows a quiet splash
// instead of a signed-in shell with no data.
function useAuth() {
  const [auth, setAuth] = useState(() => (readToken() ? { status: 'pending' } : { status: 'anon' }));

  useEffect(() => {
    let alive = true;
    if (!readToken()) {
      setAuth({ status: 'anon' });
    } else {
    api.me()
      .then(async (res) => {
        if (!alive) return;
        saveSession(null, res.user);
        setCompany(res.activeCompanyId || res.companies?.[0]?.id || null);
        setAuth({ status: 'in', me: res });
        try { await refresh(); } catch (e) { /* badge reports the sync state */ }
      })
      .catch((err) => {
        if (!alive) return;
        clearSession();
        setAuth({ status: 'anon', error: err });
      });
    }
    // A sign-in or sign-out inside the running app (not a fresh launch) must
    // re-run this check, or the shell keeps showing the wrong screen.
    const onSession = () => {
      if (!readToken()) { setAuth({ status: 'anon' }); return; }
      setAuth({ status: 'pending' });
      api.me()
        .then((res) => {
          saveSession(null, res.user);
          setCompany(res.activeCompanyId || res.companies?.[0]?.id || null);
          setAuth({ status: 'in', me: res });
          refresh().catch(() => {});
        })
        .catch(() => { clearSession(); setAuth({ status: 'anon' }); });
    };
    window.addEventListener('daftar:session', onSession);
    return () => { alive = false; window.removeEventListener('daftar:session', onSession); };
  }, []);

  return auth;
}

function Splash() {
  const { isAr } = useLang();
  return (
    <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center' }}>
      <div style={{ textAlign: 'center', color: 'var(--muted, #6b7b78)' }}>
        <img src="/img/logo.png" width="140" height="49" alt="" style={{ marginBottom: 16 }} />
        <p>{isAr ? 'جارٍ التحقق من الجلسة…' : 'Checking your session…'}</p>
      </div>
    </div>
  );
}

export default function App() {
  const { path } = useRouter();
  const auth = useAuth();
  useTitle(path);

  const isAuthScreen = path === '/' || path === '/login' || path === '/Home'
    || path === '/Signup' || path === '/signup' || path === '/register'
    || path === '/forgot';

  useEffect(() => {
    if (auth.status === 'anon' && !isAuthScreen) navigate('/login');
    if (auth.status === 'in' && (path === '/login' || path === '/' || path === '/Home')) navigate('/Dashboard');
  }, [auth.status, isAuthScreen, path]);

  if (path === '/forgot') {
    return (
      <>
        <Forgot />
        <ToastHost />
      </>
    );
  }

  if (path === '/Signup' || path === '/signup' || path === '/register') {
    return (
      <>
        <Signup />
        <ToastHost />
      </>
    );
  }

  if (auth.status === 'pending') return <Splash />;

  if (auth.status === 'anon') {
    return (
      <>
        <Login />
        <ToastHost />
      </>
    );
  }

  let screen = null;
  if (path === '/Dashboard') screen = <Dashboard />;
  else if (path === '/settings') screen = <Settings />;
  else if (path === '/reports') screen = <Reports />;
  else if (path === '/Admin' || path === '/admin') screen = <Admin />;
  else {
    // An entity screen: /path, /path/new, /path/edit?id=, /path/view?id=
    const match = entities
      .map((e) => ({ e, rest: path.startsWith(e.path) ? path.slice(e.path.length) : null }))
      .filter((m) => m.rest !== null)
      .sort((a, b) => b.e.path.length - a.e.path.length)[0];

    if (match) {
      const { e, rest } = match;
      if (rest === '' || rest === '/') screen = <ListPage entity={e} />;
      else if (rest === '/new') screen = <FormPage entity={e} mode="new" />;
      else if (rest === '/edit') screen = <FormPage entity={e} mode="edit" />;
      else if (rest === '/view') screen = <ViewPage entity={e} />;
      else screen = <NotFound />;
    } else if (entityByPath(path)) {
      screen = <ListPage entity={entityByPath(path)} />;
    } else {
      screen = <NotFound />;
    }
  }

  return (
    <>
      <Layout me={auth.me}>{screen}</Layout>
      <ToastHost />
    </>
  );
}
