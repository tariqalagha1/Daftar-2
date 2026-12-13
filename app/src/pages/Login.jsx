import { useState } from 'react';
import { navigate } from '../router.jsx';
import Icon from '../icons.jsx';
import { api, saveSession } from '../api.js';
import { setCompany, refresh, toast } from '../store.js';

/* Sign-in page — one field for the username or the email address.
   Accounts created by the AUTH-002 Smart Registration Assistant are identified
   by a username and never require a confirmed email; older accounts still sign
   in with their address. The server decides which one it was given.
   Every submit is a real request to the Daftar auth server: there is no
   fallback account, no demo password and no local bypass. */

const COPY = {
  ar: {
    back: 'العودة',
    title: 'تسجيل الدخول',
    sub: 'مرحبا بك في دفتر',
    desc: 'نظام يسمح بتبادل الفواتير والإشعارات المدينة والدائنة ومعالجتها بصيغة إلكترونية منظمة بين البائع والمشتري بتنسيق إلكتروني متكامل .',
    email: 'اسم المستخدم أو البريد الإلكتروني',
    emailPh: 'مثال: nour أو name@company.com',
    pass: 'كلمة المرور',
    passPh: 'أدخل كلمة المرور ...',
    remember: 'تذكرني',
    forgot: 'نسيت كلمة المرور ؟',
    submit: 'تسجيل الدخول',
    working: 'جارٍ الدخول…',
    noAccount: 'ليس لديك حساب ؟',
    signup: 'إنشاء حساب جديد',
    errEmail: 'اكتب اسم مستخدم صحيحاً أو بريداً إلكترونياً.',
    errPass: 'كلمة المرور مطلوبة.',
    unverified: 'بريدك لم يُؤكد بعد. أرسلنا رابطاً جديداً — تحقق من صندوق الوارد.',
    resend: 'إعادة إرسال رابط التفعيل',
    resent: 'أُرسل الرابط. تحقق من بريدك.',
    bad: 'اسم المستخدم أو كلمة المرور غير صحيحة.',
    offline: 'تعذّر الوصول إلى الخادم. تحقق من اتصالك ثم حاول مرة أخرى.',
  },
  en: {
    back: 'Back',
    title: 'Sign in',
    sub: 'Welcome to Daftar',
    desc: 'A system for exchanging invoices and debit and credit notes between seller and buyer in one organised electronic format.',
    email: 'Username or email address',
    emailPh: 'e.g. nour or name@company.com',
    pass: 'Password',
    passPh: 'Enter the password...',
    remember: 'Remember me',
    forgot: 'Forgot your password?',
    submit: 'Sign in',
    working: 'Signing in…',
    noAccount: 'No account?',
    signup: 'Create a new account',
    errEmail: 'Enter a valid username or email address.',
    errPass: 'The password is required.',
    unverified: 'Your email is not confirmed yet. We sent a new link — check your inbox.',
    resend: 'Resend the activation link',
    resent: 'Link sent. Check your inbox.',
    bad: 'That username or password is not correct.',
    offline: 'Cannot reach the server. Check your connection and try again.',
  },
};

const isEmail = (v) => /^\S+@\S+\.\S+$/.test(v || '');
// AUTH-002 usernames, or the email addresses of accounts created before it.
const isUsername = (v) => /^[a-z][a-z0-9._-]{2,31}$/.test(String(v || '').trim().toLowerCase());
const isIdentifier = (v) => isEmail(String(v || '').trim()) || isUsername(v);

export default function Login() {
  const [lang, setLang] = useState(() => {
    try {
      return localStorage.getItem('fatoorah-rebuild:lang') === 'en' ? 'en' : 'ar';
    } catch (e) {
      return 'ar';
    }
  });
  const c = COPY[lang];
  const rtl = lang === 'ar';

  const [email, setEmail] = useState(() => {
    try {
      return localStorage.getItem('daftar:lastEmail') || '';
    } catch (e) {
      return '';
    }
  });
  const [password, setPassword] = useState('');
  const [showPass, setShowPass] = useState(false);
  const [remember, setRemember] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [unverified, setUnverified] = useState(false);
  const [deactivated, setDeactivated] = useState(false);
  const [notice, setNotice] = useState('');

  const valid = isIdentifier(email) && password.length > 0;

  async function restore() {
    setBusy(true);
    setError('');
    try {
      await api.restoreAccount({ email: email.trim(), password });
      setNotice(rtl ? 'تمت استعادة الحساب. يمكنك تسجيل الدخول الآن.' : 'Account restored. You can sign in now.');
      setDeactivated(false);
    } catch (err) {
      setError(err.text ? err.text(lang) : (rtl ? 'تعذّرت استعادة الحساب.' : 'Could not restore this account.'));
    } finally {
      setBusy(false);
    }
  }

  async function submit(e) {
    e.preventDefault();
    if (!valid) {
      setError(password.length > 0 ? c.errEmail : c.errPass);
      return;
    }
    setBusy(true);
    setError('');
    setUnverified(false);
    setNotice('');
    setDeactivated(false);
    try {
      // The same field carries a username or an email; the server tells them apart.
      const res = await api.login({ identifier: email.trim(), password, remember });
      saveSession(res.token, res.user);
      try {
        localStorage.setItem('daftar:lastEmail', email.trim());
        localStorage.setItem('fatoorah-rebuild:lang', lang);
      } catch (err) { /* storage may be blocked */ }
      await enter(res.activeCompanyId);
    } catch (err) {
      if (err.code === 'account_deactivated') {
        setDeactivated(true);
        setError(err.text ? err.text(lang) : c.bad);
      } else if (err.code === 'email_unverified') {
        setUnverified(true);
        setError(c.unverified);
      } else if (err.code === 'invalid_credentials' || err.status === 401) {
        setError(c.bad);
      } else if (err.code === 'offline' || err.code === 'timeout') {
        setError(c.offline);
      } else {
        setError(err.text ? err.text(lang) : c.bad);
      }
    } finally {
      setBusy(false);
    }
  }

  async function enter(companyId) {
    setCompany(companyId || null);
    try {
      await refresh();
    } catch (e) {
      /* the dashboard still paints from cache; the sync badge shows the error */
    }
    navigate('/Dashboard');
  }

  async function resend() {
    try {
      await api.resendVerification(email.trim());
      setNotice(c.resent);
    } catch (err) {
      setNotice(err.text ? err.text(lang) : String(err.message || err));
    }
  }

  function switchLang(next) {
    setLang(next);
    try {
      localStorage.setItem('fatoorah-rebuild:lang', next);
    } catch (e) { /* ignore */ }
    document.documentElement.lang = next;
    document.documentElement.dir = next === 'ar' ? 'rtl' : 'ltr';
  }

  return (
    <div className="auth-page" dir={rtl ? 'rtl' : 'ltr'} lang={lang}>
      <main className="auth-main" role="main" aria-label={c && (c.title || c.okTitle) ? (c.title || c.okTitle) : 'Sign in'}>
        <div className="auth-container">
          <div className="auth-row">
            <div className="auth-col">
              <div className="auth-card">
                <a className="auth-back" href="/login" onClick={(e) => { e.preventDefault(); navigate('/login'); }}>
                  <p>{c.back}</p>
                </a>

                <div className="auth-logo">
                  <img className="img-login" src="/img/logo.png" width="160" height="56" alt="" />
                </div>

                <div className="auth-head">
                  <h1 className="auth-title">{c.title}</h1>
                  <p className="auth-sub">{c.sub}</p>
                  <p className="auth-desc">{c.desc}</p>
                </div>

                <form className="signin-form" onSubmit={submit} noValidate>
                  <div className="signin-field">
                    <label htmlFor="signin-email">
                      {c.email}
                      <span className="req">*</span>
                    </label>
                    <input
                      id="signin-email"
                      className="signin-input"
                      type="text"
                      autoComplete="username"
                      dir="ltr"
                      spellCheck="false"
                      placeholder={c.emailPh}
                      value={email}
                      onChange={(e) => { setEmail(e.target.value); setError(''); }}
                      autoFocus
                    />
                  </div>

                  <div className="signin-field signin-field--last">
                    <label htmlFor="signin-pass">
                      {c.pass}
                      <span className="req">*</span>
                    </label>
                    <div className="signin-pass">
                      <input
                        id="signin-pass"
                        className="signin-input"
                        type={showPass ? 'text' : 'password'}
                        autoComplete="current-password"
                        placeholder={c.passPh}
                        value={password}
                        onChange={(e) => { setPassword(e.target.value); setError(''); }}
                      />
                      <button
                        type="button"
                        className="eye-btn"
                        aria-label={showPass ? 'hide password' : 'show password'}
                        onClick={() => setShowPass((v) => !v)}
                      >
                        <span className={showPass ? 'eye-ico eye-ico--off' : 'eye-ico'} aria-hidden="true" />
                      </button>
                    </div>
                  </div>

                  <div className="signin-remember">
                    <label className="rm">
                      <input
                        type="checkbox"
                        checked={remember}
                        onChange={(e) => setRemember(e.target.checked)}
                      />
                      <span>{c.remember}</span>
                    </label>
                    <span
                      className="forgot"
                      role="link"
                      tabIndex={0}
                      onClick={() => navigate('/forgot')}
                      onKeyDown={(e) => { if (e.key === 'Enter') navigate('/forgot'); }}
                    >
                      {c.forgot}
                    </span>
                  </div>

                  <button type="submit" className={valid ? 'signin-submit' : 'signin-submit is-empty'} disabled={busy}>
                    {busy ? c.working : c.submit}
                  </button>

                  {error && (
                    <p className="err-line" style={{ marginTop: 10, direction: rtl ? 'rtl' : 'ltr' }} role="alert">
                      {error}
                    </p>
                  )}
                  {deactivated && (
                    <button
                      type="button"
                      className="auth-alt"
                      style={{ marginTop: 10, background: 'none', border: 0, cursor: 'pointer' }}
                      onClick={restore}
                      disabled={busy}
                    >
                      {rtl ? 'استعادة الحساب' : 'Reactivate account'}
                    </button>
                  )}
                  {unverified && (
                    <button
                      type="button"
                      className="auth-alt"
                      style={{ marginTop: 10, background: 'none', border: 0, cursor: 'pointer' }}
                      onClick={resend}
                    >
                      {c.resend}
                    </button>
                  )}
                  {notice && <p className="mut" style={{ marginTop: 8, fontSize: 13 }}>{notice}</p>}
                </form>

                <p className="auth-signup">
                  {c.noAccount}{' '}
                  <span className="signup-link" role="link" tabIndex={0} onClick={() => navigate('/Signup')}>
                    {c.signup}
                  </span>
                </p>

                <p className="auth-spacer" />

                <p className="auth-lang">
                  <span className={rtl ? 'on' : 'off'} onClick={() => switchLang('ar')}>
                    العربية
                  </span>
                  <span className="sep" aria-hidden="true">|</span>
                  <span className={rtl ? 'off' : 'on'} onClick={() => switchLang('en')}>
                    English
                  </span>
                </p>
              </div>
            </div>
          </div>
        </div>
      </main>

      <footer className="auth-footer" />

      <div className="chat-bubble" aria-hidden="true">
        <span className="chat-ico" />
      </div>
    </div>
  );
}
