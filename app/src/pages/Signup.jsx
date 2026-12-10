import { useState } from 'react';
import { navigate } from '../router.jsx';
import { api } from '../api.js';

/* Registration — full name, email, password. Mobile is optional and lives on
   the profile afterwards. The account exists for real only after the owner
   opens the link we email them; nothing is written to this browser. */

const COPY = {
  ar: {
    back: 'العودة',
    title: 'إنشاء حساب جديد',
    sub: 'مرحبا بك في دفتر',
    desc: 'أنشئ حسابك بالبريد الإلكتروني، وسنرسل رابط التفعيل إلى صندوق الوارد.',
    name: 'الاسم الكامل',
    namePh: 'أدخل اسمك الكامل...',
    email: 'البريد الإلكتروني',
    emailPh: 'name@company.com',
    mobile: 'رقم الجوال (اختياري)',
    mobilePh: '05xxxxxxxx',
    pass: 'كلمة المرور',
    passPh: '8 أحرف على الأقل، مع حرف ورقم...',
    pass2: 'تأكيد كلمة المرور',
    pass2Ph: 'أعد كتابة كلمة المرور...',
    strength: ['ضعيفة', 'مقبولة', 'جيدة', 'قوية'],
    terms: 'أوافق على الشروط وسياسة الخصوصية',
    submit: 'إنشاء الحساب',
    working: 'جارٍ الإنشاء…',
    have: 'لديك حساب بالفعل ؟',
    signin: 'تسجيل الدخول',
    errName: 'اكتب اسمك (حرفان على الأقل).',
    errEmail: 'اكتب بريداً إلكترونياً صحيحاً.',
    errMobile: 'رقم الجوال غير صحيح.',
    errPass: 'كلمة المرور تحتاج 8 أحرف على الأقل، مع حرف ورقم.',
    errPass2: 'كلمتا المرور غير متطابقتين.',
    errTerms: 'وافق على الشروط للمتابعة.',
    taken: 'هذا البريد مسجّل مسبقاً. جرّب تسجيل الدخول أو استعادة كلمة المرور.',
    rate: 'محاولات كثيرة. انتظر دقيقة ثم حاول مرة أخرى.',
    offline: 'تعذّر الوصول إلى الخادم. تحقق من اتصالك.',
    sentTitle: 'تحقق من بريدك',
    sentBody: 'أرسلنا رابط تفعيل إلى',
    sentHint: 'اضغط الرابط لتنشيط حسابك، ثم عد وسجّل الدخول. الرابط صالح لمدة 24 ساعة.',
    resend: 'لم يصلك؟ أعد الإرسال',
    resent: 'أعدنا الإرسال. تحقق من صندوق الوارد والمهملات.',
    changeEmail: 'تغيير البريد',
  },
  en: {
    back: 'Back',
    title: 'Create a new account',
    sub: 'Welcome to Daftar',
    desc: 'Sign up with your email and we will send you an activation link.',
    name: 'Full name',
    namePh: 'Enter your full name...',
    email: 'Email address',
    emailPh: 'name@company.com',
    mobile: 'Mobile number (optional)',
    mobilePh: '05xxxxxxxx',
    pass: 'Password',
    passPh: 'At least 8 characters, with a letter and a number...',
    pass2: 'Confirm the password',
    pass2Ph: 'Type the password again...',
    strength: ['Weak', 'Fair', 'Good', 'Strong'],
    terms: 'I agree to the terms and the privacy policy',
    submit: 'Create the account',
    working: 'Creating…',
    have: 'Already have an account?',
    signin: 'Sign in',
    errName: 'Type your name (2 characters or more).',
    errEmail: 'Enter a valid email address.',
    errMobile: 'That mobile number is not valid.',
    errPass: 'The password needs 8 characters or more, with a letter and a number.',
    errPass2: 'The two passwords do not match.',
    errTerms: 'Accept the terms to continue.',
    taken: 'That email is already registered. Try signing in or recovering the password.',
    rate: 'Too many attempts. Wait a minute and try again.',
    offline: 'Cannot reach the server. Check your connection.',
    sentTitle: 'Check your inbox',
    sentBody: 'We sent an activation link to',
    sentHint: 'Open the link to activate the account, then come back and sign in. The link lasts 24 hours.',
    resend: "Didn't arrive? Send it again",
    resent: 'Sent again. Check your inbox and spam folder.',
    changeEmail: 'Change the email',
  },
};

const isEmail = (v) => /^\S+@\S+\.\S+$/.test(v || '');
const digits = (v) => String(v || '').replace(/\D+/g, '');

function score(pass) {
  let n = 0;
  if (pass.length >= 8) n += 1;
  if (/[A-Za-z\u0600-\u06FF]/.test(pass) && /\d/.test(pass)) n += 1;
  if (pass.length >= 12 || (/[^A-Za-z0-9\u0600-\u06FF]/.test(pass) && pass.length >= 10)) n += 1;
  return Math.min(3, n);
}

export default function Signup() {
  const [lang, setLang] = useState(() => {
    try {
      return localStorage.getItem('fatoorah-rebuild:lang') === 'en' ? 'en' : 'ar';
    } catch (e) {
      return 'ar';
    }
  });
  const c = COPY[lang];
  const rtl = lang === 'ar';

  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [mobile, setMobile] = useState('');
  const [password, setPassword] = useState('');
  const [password2, setPassword2] = useState('');
  const [showPass, setShowPass] = useState(false);
  const [terms, setTerms] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sent, setSent] = useState(false);
  const [notice, setNotice] = useState('');

  const filled = fullName.trim().length >= 2 && isEmail(email) && password.length >= 8 && terms;
  const strength = score(password);

  async function submit(e) {
    e.preventDefault();
    if (fullName.trim().length < 2) return setError(c.errName);
    if (!isEmail(email)) return setError(c.errEmail);
    if (mobile && digits(mobile).length < 9) return setError(c.errMobile);
    if (password.length < 8 || !/[A-Za-z\u0600-\u06FF]/.test(password) || !/\d/.test(password)) return setError(c.errPass);
    if (password !== password2) return setError(c.errPass2);
    if (!terms) return setError(c.errTerms);

    setBusy(true);
    setError('');
    try {
      await api.register({
        fullName: fullName.trim(),
        email: email.trim(),
        password,
        mobile: digits(mobile) || null,
        locale: lang,
        acceptedTerms: true,
      });
      setSent(true);
    } catch (err) {
      if (err.code === 'email_taken') setError(c.taken);
      else if (err.status === 429) setError(c.rate);
      else if (err.code === 'offline' || err.code === 'timeout') setError(c.offline);
      else setError(err.text ? err.text(lang) : String(err.message || err));
    } finally {
      setBusy(false);
    }
  }

  async function resend() {
    try {
      await api.resendVerification(email.trim());
      setNotice(c.resent);
    } catch (err) {
      if (err.status === 429) setNotice(c.rate);
      else setNotice(err.text ? err.text(lang) : String(err.message || err));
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
                <a
                  className="auth-back"
                  href="/Signup"
                  onClick={(e) => { e.preventDefault(); navigate(sent ? '/login' : '/login'); }}
                >
                  <p>{c.back}</p>
                </a>

                <div className="auth-logo">
                  <img className="img-login" src="/img/logo.png" width="160" height="56" alt="" />
                </div>

                {sent ? (
                  <div className="auth-head" style={{ textAlign: 'center', paddingBottom: 20 }}>
                    <h1 className="auth-title">{c.sentTitle}</h1>
                    <p className="auth-desc" style={{ marginTop: 14 }}>
                      {c.sentBody} <strong dir="ltr">{email}</strong>
                    </p>
                    <p className="auth-desc" style={{ marginTop: 8 }}>{c.sentHint}</p>

                    {notice && <p className="mut" style={{ marginTop: 10, fontSize: 13 }}>{notice}</p>}

                    <button type="button" className="signin-submit" style={{ marginTop: 20 }} onClick={resend}>
                      {c.resend}
                    </button>
                    <p className="auth-signup" style={{ marginTop: 16 }}>
                      <span className="signup-link" role="link" tabIndex={0} onClick={() => setSent(false)}>
                        {c.changeEmail}
                      </span>
                    </p>
                  </div>
                ) : (
                  <>
                    <div className="auth-head">
                      <h1 className="auth-title">{c.title}</h1>
                      <p className="auth-sub">{c.sub}</p>
                      <p className="auth-desc">{c.desc}</p>
                    </div>

                    <form className="signin-form" onSubmit={submit} noValidate>
                      <div className="signin-field">
                        <label htmlFor="su-name">{c.name}<span className="req">*</span></label>
                        <input
                          id="su-name"
                          className="signin-input"
                          autoComplete="name"
                          placeholder={c.namePh}
                          value={fullName}
                          onChange={(e) => { setFullName(e.target.value); setError(''); }}
                          autoFocus
                        />
                      </div>

                      <div className="signin-field">
                        <label htmlFor="su-email">{c.email}<span className="req">*</span></label>
                        <input
                          id="su-email"
                          className="signin-input"
                          type="email"
                          dir="ltr"
                          autoComplete="email"
                          inputMode="email"
                          placeholder={c.emailPh}
                          value={email}
                          onChange={(e) => { setEmail(e.target.value); setError(''); }}
                        />
                      </div>

                      <div className="signin-field">
                        <label htmlFor="su-mobile">{c.mobile}</label>
                        <input
                          id="su-mobile"
                          className="signin-input"
                          type="tel"
                          dir="ltr"
                          autoComplete="tel"
                          inputMode="tel"
                          placeholder={c.mobilePh}
                          value={mobile}
                          onChange={(e) => { setMobile(e.target.value); setError(''); }}
                        />
                      </div>

                      <div className="signin-field">
                        <label htmlFor="su-pass">{c.pass}<span className="req">*</span></label>
                        <div className="signin-pass">
                          <input
                            id="su-pass"
                            className="signin-input"
                            type={showPass ? 'text' : 'password'}
                            autoComplete="new-password"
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
                        {password ? (
                          <div className={`pw-meter s${strength}`} aria-hidden="true">
                            <i /><i /><i />
                            <span>{c.strength[strength]}</span>
                          </div>
                        ) : null}
                      </div>

                      <div className="signin-field signin-field--last">
                        <label htmlFor="su-pass2">{c.pass2}<span className="req">*</span></label>
                        <input
                          id="su-pass2"
                          className="signin-input"
                          type={showPass ? 'text' : 'password'}
                          autoComplete="new-password"
                          placeholder={c.pass2Ph}
                          value={password2}
                          onChange={(e) => { setPassword2(e.target.value); setError(''); }}
                        />
                      </div>

                      <div className="signin-remember">
                        <label className="rm">
                          <input type="checkbox" checked={terms} onChange={(e) => { setTerms(e.target.checked); setError(''); }} />
                          <span>{c.terms}</span>
                        </label>
                      </div>

                      <button type="submit" className={filled ? 'signin-submit' : 'signin-submit is-empty'} disabled={busy}>
                        {busy ? c.working : c.submit}
                      </button>

                      {error && <p className="err-line" style={{ marginTop: 10 }} role="alert">{error}</p>}
                    </form>

                    <p className="auth-signup">
                      {c.have}{' '}
                      <span className="signup-link" role="link" tabIndex={0} onClick={() => navigate('/login')}>
                        {c.signin}
                      </span>
                    </p>
                  </>
                )}

                <p className="auth-spacer" />

                <p className="auth-lang">
                  <span className={rtl ? 'on' : 'off'} onClick={() => switchLang('ar')}>العربية</span>
                  <span className="sep" aria-hidden="true">|</span>
                  <span className={rtl ? 'off' : 'on'} onClick={() => switchLang('en')}>English</span>
                </p>
              </div>
            </div>
          </div>
        </div>
      </main>

      <footer className="auth-footer" />
    </div>
  );
}
