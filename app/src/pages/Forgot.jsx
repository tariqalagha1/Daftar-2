import { useState } from 'react';
import { navigate } from '../router.jsx';
import { api } from '../api.js';

/* Password recovery, step one: ask the server to email a one-time link.
   The server always answers the same way, so this screen can never be used
   to find out which addresses have accounts. */

const COPY = {
  ar: {
    back: 'العودة لتسجيل الدخول',
    title: 'استعادة كلمة المرور',
    sub: 'أدخل بريدك وسنرسل رابطاً لإعادة التعيين',
    email: 'البريد الإلكتروني',
    emailPh: 'أدخل بريدك الإلكتروني...',
    submit: 'إرسال رابط الاستعادة',
    working: 'جارٍ الإرسال…',
    okTitle: 'تحقق من بريدك',
    okBody: 'إذا كان هذا البريد مسجّلاً لدينا فسيصلك رابط لإعادة تعيين كلمة المرور خلال دقائق.',
    okHint: 'لم يصلك؟ تحقق من مجلد الرسائل غير المرغوبة، أو أعد المحاولة بعد دقيقة.',
    again: 'إرسال مرة أخرى',
    errEmail: 'اكتب بريداً إلكترونياً صحيحاً.',
    offline: 'تعذّر الوصول إلى الخادم. تحقق من اتصالك.',
  },
  en: {
    back: 'Back to sign in',
    title: 'Reset your password',
    sub: 'Enter your email and we will send a reset link',
    email: 'Email address',
    emailPh: 'Enter your email address...',
    submit: 'Send the reset link',
    working: 'Sending…',
    okTitle: 'Check your inbox',
    okBody: 'If that address has an account, a password reset link is on its way.',
    okHint: "Nothing yet? Check the spam folder, or try again in a minute.",
    again: 'Send again',
    errEmail: 'Enter a valid email address.',
    offline: 'Cannot reach the server. Check your connection.',
  },
};

const isEmail = (v) => /^\S+@\S+\.\S+$/.test(v || '');

export default function Forgot() {
  const [lang, setLang] = useState(() => {
    try {
      return localStorage.getItem('fatoorah-rebuild:lang') === 'en' ? 'en' : 'ar';
    } catch (e) {
      return 'ar';
    }
  });
  const c = COPY[lang];
  const rtl = lang === 'ar';
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState('');

  async function submit(e) {
    e.preventDefault();
    if (!isEmail(email)) return setError(c.errEmail);
    setBusy(true);
    setError('');
    try {
      await api.forgot(email.trim(), lang);
      setSent(true);
    } catch (err) {
      if (err.status === 429) setError(lang === 'ar' ? 'محاولات كثيرة. انتظر دقيقة.' : 'Too many attempts. Wait a minute.');
      else if (err.code === 'offline' || err.code === 'timeout') setError(c.offline);
      else setError(err.text ? err.text(lang) : String(err.message || err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-page" dir={rtl ? 'rtl' : 'ltr'} lang={lang}>
      <main className="auth-main" role="main" aria-label={c && (c.title || c.okTitle) ? (c.title || c.okTitle) : 'Sign in'}>
        <div className="auth-container">
          <div className="auth-row">
            <div className="auth-col">
              <div className="auth-card">
                <a
                  className="auth-back"
                  href="/login"
                  onClick={(e) => { e.preventDefault(); navigate('/login'); }}
                >
                  <p>{c.back}</p>
                </a>

                <div className="auth-logo">
                  <img className="img-login" src="/img/logo.png" width="160" height="56" alt="" />
                </div>

                {sent ? (
                  <div className="auth-head" style={{ paddingBottom: 24 }}>
                    <h1 className="auth-title">{c.okTitle}</h1>
                    <p className="auth-desc" style={{ marginTop: 12 }}>{c.okBody}</p>
                    <p className="auth-desc" style={{ marginTop: 8 }}>{c.okHint}</p>
                    <button
                      type="button"
                      className="signin-submit"
                      style={{ marginTop: 20 }}
                      onClick={() => { setSent(false); }}
                    >
                      {c.again}
                    </button>
                  </div>
                ) : (
                  <>
                    <div className="auth-head">
                      <h1 className="auth-title">{c.title}</h1>
                      <p className="auth-sub">{c.sub}</p>
                    </div>

                    <form className="signin-form" onSubmit={submit} noValidate>
                      <div className="signin-field signin-field--last">
                        <label htmlFor="fp-email">{c.email}<span className="req">*</span></label>
                        <input
                          id="fp-email"
                          className="signin-input"
                          type="email"
                          dir="ltr"
                          autoComplete="email"
                          inputMode="email"
                          placeholder={c.emailPh}
                          value={email}
                          onChange={(e) => { setEmail(e.target.value); setError(''); }}
                          autoFocus
                        />
                      </div>

                      <button type="submit" className={isEmail(email) ? 'signin-submit' : 'signin-submit is-empty'} disabled={busy}>
                        {busy ? c.working : c.submit}
                      </button>

                      {error && <p className="err-line" style={{ marginTop: 10 }} role="alert">{error}</p>}
                    </form>
                  </>
                )}

                <p className="auth-spacer" />
              </div>
            </div>
          </div>
        </div>
      </main>

      <footer className="auth-footer" />
    </div>
  );
}
