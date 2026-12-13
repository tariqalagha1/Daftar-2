import { useState } from 'react';
import { navigate } from '../router.jsx';
import { api } from '../api.js';

/* Offline recovery — DAFTAR2-AUTH-002.

   Two ways back into an account, and the offline one comes first:
     1. a single-use recovery code printed at registration (no email server,
        no internet), which the server exchanges for a short-lived reset token;
     2. the older email link, kept for accounts created before AUTH-002.

   The email option deliberately stays second: it needs an SMTP server, and the
   whole point of AUTH-002 is that recovery works without one. */

const COPY = {
  ar: {
    back: 'العودة',
    title: 'استعادة كلمة المرور',
    sub: 'بدون بريد إلكتروني وبدون إنترنت',
    codeTab: 'رمز الاستعادة',
    emailTab: 'رابط بالبريد',
    codeDesc: 'استخدم أحد رموز الاستعادة التي حصلت عليها عند إنشاء الحساب. كل رمز يُستخدم مرة واحدة.',
    username: 'اسم المستخدم',
    usernamePh: 'مثال: nour',
    code: 'رمز الاستعادة',
    codePh: 'XXXX-XXXX-XXXX',
    verify: 'تحقق من الرمز',
    verifying: 'جارٍ التحقق…',
    newPass: 'كلمة المرور الجديدة',
    passPh: '8 أحرف على الأقل، مع حرف ورقم',
    pass2: 'تأكيد كلمة المرور',
    save: 'حفظ كلمة المرور',
    saving: 'جارٍ الحفظ…',
    doneTitle: 'تم تغيير كلمة المرور',
    doneBody: 'يمكنك الآن تسجيل الدخول بكلمة المرور الجديدة.',
    left: 'رموز استعادة متبقية:',
    signin: 'تسجيل الدخول',
    emailDesc: 'للحسابات القديمة المرتبطة ببريد إلكتروني فقط. يتطلب هذا الخيار خادم بريد.',
    emailLabel: 'البريد الإلكتروني',
    send: 'إرسال الرابط',
    sending: 'جارٍ الإرسال…',
    emailOk: 'إن كان لهذا البريد حساب، فسيصلك رابط إعادة التعيين.',
    errUsername: 'اكتب اسم المستخدم.',
    errCode: 'اكتب رمز الاستعادة.',
    errPass: 'كلمة المرور تحتاج 8 أحرف على الأقل، مع حرف ورقم.',
    errPass2: 'كلمتا المرور غير متطابقتين.',
    errEmail: 'اكتب بريداً إلكترونياً صحيحاً.',
    invalid: 'اسم المستخدم أو رمز الاستعادة غير صالح.',
    used: 'تم استخدام هذا الرمز مسبقاً. جرّب رمزاً آخر.',
    rate: 'محاولات كثيرة. انتظر ثم حاول مرة أخرى.',
    offline: 'تعذّر الوصول إلى خادم دفتر المحلي.',
    hint: 'لا تملك رموزاً؟ يسجّل أحد مالكي الشركة دخولاً ثم يصدر لك رموزاً جديدة من صفحة الحساب.',
  },
  en: {
    back: 'Back',
    title: 'Recover the password',
    sub: 'No email server and no internet',
    codeTab: 'Recovery code',
    emailTab: 'Email link',
    codeDesc: 'Use one of the recovery codes you were given at registration. Each code works once.',
    username: 'Username',
    usernamePh: 'e.g. nour',
    code: 'Recovery code',
    codePh: 'XXXX-XXXX-XXXX',
    verify: 'Check the code',
    verifying: 'Checking…',
    newPass: 'New password',
    passPh: 'At least 8 characters, with a letter and a number',
    pass2: 'Confirm the password',
    save: 'Save the password',
    saving: 'Saving…',
    doneTitle: 'Password changed',
    doneBody: 'You can sign in now with the new password.',
    left: 'Recovery codes left:',
    signin: 'Sign in',
    emailDesc: 'For older accounts that have an email address. This option needs a mail server.',
    emailLabel: 'Email address',
    send: 'Send the link',
    sending: 'Sending…',
    emailOk: 'If that address has an account, a reset link is on its way.',
    errUsername: 'Type your username.',
    errCode: 'Type the recovery code.',
    errPass: 'The password needs 8 characters or more, with a letter and a number.',
    errPass2: 'The two passwords do not match.',
    errEmail: 'Enter a valid email address.',
    invalid: 'That username or recovery code is not valid.',
    used: 'That code was already used. Try another one.',
    rate: 'Too many attempts. Wait and try again.',
    offline: 'Cannot reach the local Daftar server.',
    hint: 'No codes left? A company owner signs in and issues new ones from the account screen.',
  },
};

const strongEnough = (v) => (v || '').length >= 8 && /[A-Za-z\u0600-\u06FF]/.test(v) && /[0-9]/.test(v);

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

  const [mode, setMode] = useState('code');
  const [username, setUsername] = useState('');
  const [code, setCode] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [passwordConfirm, setPasswordConfirm] = useState('');
  const [ticket, setTicket] = useState(null); // { token, remainingCodes, user }
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [emailSent, setEmailSent] = useState(false);

  const fail = (err) => {
    if (err.code === 'recovery_invalid') setError(c.invalid);
    else if (err.code === 'recovery_used') setError(c.used);
    else if (err.code === 'rate_limited' || err.status === 429) setError(c.rate);
    else if (err.code === 'offline' || err.code === 'timeout') setError(c.offline);
    else setError(err.text ? err.text(lang) : (err.message || c.offline));
  };

  async function verifyCode(e) {
    e.preventDefault();
    if (!String(username).trim()) { setError(c.errUsername); return; }
    if (!String(code).trim()) { setError(c.errCode); return; }
    setBusy(true);
    setError('');
    try {
      const res = await api.recover({ username: String(username).trim().toLowerCase(), code: String(code).trim() });
      setTicket(res);
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  async function savePassword(e) {
    e.preventDefault();
    if (!strongEnough(password)) { setError(c.errPass); return; }
    if (password !== passwordConfirm) { setError(c.errPass2); return; }
    setBusy(true);
    setError('');
    try {
      await api.reset({ token: ticket.token, password });
      setDone(true);
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  async function sendEmail(e) {
    e.preventDefault();
    if (!/^\S+@\S+\.\S+$/.test(String(email).trim())) { setError(c.errEmail); return; }
    setBusy(true);
    setError('');
    try {
      await api.forgot(String(email).trim(), lang);
      setEmailSent(true);
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-page" dir={rtl ? 'rtl' : 'ltr'} lang={lang}>
      <main className="auth-main" role="main" aria-label={c.title}>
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
                </div>

                <div className="reg-lang" role="group" aria-label="language">
                  <button type="button" className={`reg-lang-btn${lang === 'ar' ? ' is-on' : ''}`}
                    onClick={() => { setLang('ar'); document.documentElement.lang = 'ar'; document.documentElement.dir = 'rtl'; }}>العربية</button>
                  <button type="button" className={`reg-lang-btn${lang === 'en' ? ' is-on' : ''}`}
                    onClick={() => { setLang('en'); document.documentElement.lang = 'en'; document.documentElement.dir = 'ltr'; }}>English</button>
                </div>

                {!!error && <p className="err-line" role="alert">{error}</p>}

                {done ? (
                  <div className="signin-form">
                    <h2 className="reg-h2">{c.doneTitle}</h2>
                    <p className="reg-hint">{c.doneBody}</p>
                    <button type="button" className="signin-submit" onClick={() => navigate('/login')}>{c.signin}</button>
                  </div>
                ) : ticket ? (
                  <form className="signin-form" onSubmit={savePassword} noValidate>
                    <h2 className="reg-h2">{c.newPass}</h2>
                    <p className="reg-hint">{c.left} {ticket.remainingCodes}</p>

                    <div className="signin-field">
                      <label htmlFor="rec-pass">{c.newPass}<span className="req">*</span></label>
                      <input id="rec-pass" className="signin-input" type="password" autoComplete="new-password"
                        placeholder={c.passPh} value={password} onChange={(e) => { setPassword(e.target.value); setError(''); }} autoFocus />
                    </div>
                    <div className="signin-field signin-field--last">
                      <label htmlFor="rec-pass2">{c.pass2}<span className="req">*</span></label>
                      <input id="rec-pass2" className="signin-input" type="password" autoComplete="new-password"
                        placeholder={c.pass2} value={passwordConfirm} onChange={(e) => { setPasswordConfirm(e.target.value); setError(''); }} />
                    </div>

                    <button type="submit" className="signin-submit" disabled={busy}>{busy ? c.saving : c.save}</button>
                  </form>
                ) : (
                  <>
                    <div className="reg-tabs" role="tablist">
                      <button type="button" role="tab" aria-selected={mode === 'code'}
                        className={`reg-tab${mode === 'code' ? ' is-on' : ''}`} onClick={() => { setMode('code'); setError(''); }}>
                        {c.codeTab}
                      </button>
                      <button type="button" role="tab" aria-selected={mode === 'email'}
                        className={`reg-tab${mode === 'email' ? ' is-on' : ''}`} onClick={() => { setMode('email'); setError(''); }}>
                        {c.emailTab}
                      </button>
                    </div>

                    {mode === 'code' && (
                      <form className="signin-form" onSubmit={verifyCode} noValidate>
                        <p className="reg-hint">{c.codeDesc}</p>

                        <div className="signin-field">
                          <label htmlFor="rec-user">{c.username}<span className="req">*</span></label>
                          <input id="rec-user" className="signin-input" type="text" autoComplete="username" dir="ltr"
                            placeholder={c.usernamePh} value={username} onChange={(e) => { setUsername(e.target.value.replace(/\s+/g, '')); setError(''); }} autoFocus />
                        </div>

                        <div className="signin-field signin-field--last">
                          <label htmlFor="rec-code">{c.code}<span className="req">*</span></label>
                          <input id="rec-code" className="signin-input" type="text" dir="ltr" spellCheck="false" autoComplete="off"
                            placeholder={c.codePh} value={code} onChange={(e) => { setCode(e.target.value.toUpperCase()); setError(''); }} />
                        </div>

                        <button type="submit" className="signin-submit" disabled={busy}>{busy ? c.verifying : c.verify}</button>
                        <p className="reg-hint">{c.hint}</p>
                      </form>
                    )}

                    {mode === 'email' && (
                      emailSent ? (
                        <div className="signin-form">
                          <p className="reg-hint reg-hint--ok">{c.emailOk}</p>
                          <button type="button" className="signin-submit" onClick={() => navigate('/login')}>{c.signin}</button>
                        </div>
                      ) : (
                        <form className="signin-form" onSubmit={sendEmail} noValidate>
                          <p className="reg-hint">{c.emailDesc}</p>
                          <div className="signin-field signin-field--last">
                            <label htmlFor="rec-email">{c.emailLabel}<span className="req">*</span></label>
                            <input id="rec-email" className="signin-input" type="email" autoComplete="email" dir="ltr"
                              placeholder="name@company.com" value={email} onChange={(e) => { setEmail(e.target.value); setError(''); }} />
                          </div>
                          <button type="submit" className="signin-submit" disabled={busy}>{busy ? c.sending : c.send}</button>
                        </form>
                      )
                    )}
                  </>
                )}
              </div>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
