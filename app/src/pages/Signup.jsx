import { useCallback, useEffect, useRef, useState } from 'react';
import { navigate } from '../router.jsx';
import { api, saveSession } from '../api.js';
import { setCompany, refresh } from '../store.js';

/* Smart Registration Assistant — DAFTAR2-AUTH-002.

   A guided, fully offline onboarding that ends with the account and its first
   company created atomically and already active: no SMTP server, no
   verification email, no network beyond this machine's own Daftar server.

   The assistant is real, not decorative: the username availability check, the
   activity / region pickers and the settings plan all come from the server
   rules endpoint, and the plan shown on step 3 is exactly the plan the server
   will persist on submit. */

const COPY = {
  ar: {
    back: 'العودة',
    title: 'مساعد التسجيل الذكي',
    sub: 'حسابك وشركتك جاهزان في أربع خطوات',
    desc: 'يعمل بالكامل على هذا الجهاز: لا يحتاج بريداً ولا اتصالاً بالإنترنت.',
    steps: ['الهوية', 'الشركة', 'الإعدادات المقترحة', 'كلمة المرور'],
    next: 'التالي',
    prev: 'السابق',
    submit: 'إنشاء الحساب وتفعيله',
    working: 'جارٍ الإنشاء…',
    have: 'لديك حساب بالفعل؟',
    signin: 'تسجيل الدخول',
    // step 1
    s1title: 'من أنت؟',
    s1hint: 'هذه بيانات صاحب الشركة الأولى.',
    name: 'الاسم الكامل',
    namePh: 'مثال: نور بن سعيد',
    username: 'اسم المستخدم',
    usernamePh: 'مثال: nour',
    usernameHint: 'من 3 إلى 32 حرفاً: يبدأ بحرف، ثم حروف أو أرقام أو . - _',
    checking: 'جارٍ التحقق…',
    available: 'اسم المستخدم متاح',
    // step 2
    s2title: 'ما اسم شركتك؟',
    s2hint: 'يمكنك إنشاء شركات أخرى لاحقاً من الإعدادات.',
    company: 'اسم الشركة',
    companyPh: 'مثال: مؤسسة النور للتجارة',
    activity: 'النشاط',
    activityPh: 'اختر النشاط الأقرب',
    region: 'الدولة / المنطقة',
    // step 3
    s3title: 'الإعدادات المقترحة',
    s3hint: 'اقترحها المساعد من نشاطك وبلدك، والخطة نفسها ستُحفظ مع الشركة.',
    currency: 'العملة',
    timeZone: 'المنطقة الزمنية',
    vat: 'ضريبة القيمة المضافة',
    invoice: 'ترقيم الفواتير',
    chart: 'دليل الحسابات',
    locale: 'لغة الشركة',
    recompute: 'إعادة الاقتراح',
    // step 4
    s4title: 'كلمة المرور',
    s4hint: 'تُحفظ بصيغة scrypt على هذا الجهاز فقط.',
    pass: 'كلمة المرور',
    passPh: '8 أحرف على الأقل، مع حرف ورقم',
    pass2: 'تأكيد كلمة المرور',
    pass2Ph: 'أعد كتابة كلمة المرور',
    emailOpt: 'البريد الإلكتروني (اختياري)',
    emailPh: 'name@company.com',
    emailHint: 'اختياري تماماً — يُستخدم للتواصل فقط ولا يلزم للتفعيل.',
    terms: 'أوافق على الشروط وسياسة الخصوصية',
    // done
    doneTitle: 'حسابك جاهز',
    doneBody: 'أنشأنا حسابك وشركتك وفعّلناهما فوراً، وسجّلنا دخولك.',
    codesTitle: 'رموز الاستعادة — تُعرض مرة واحدة',
    codesHint: 'احفظها الآن في مكان آمن. كل رمز يُستخدم مرة واحدة لاستعادة كلمة المرور دون بريد أو إنترنت.',
    copy: 'نسخ الرموز',
    copied: 'تم النسخ',
    download: 'تنزيل ملف',
    enter: 'الدخول إلى لوحة التحكم',
    codesAck: 'حفظت الرموز في مكان آمن',
    companyField: 'الشركة',
    owner: 'الدور: مالك',
    // errors
    errName: 'اكتب اسمك (حرفان على الأقل).',
    errUsername: 'اسم المستخدم غير صالح: ابدأ بحرف، 3–32 حرفاً.',
    errCompany: 'اكتب اسم الشركة (حرفان على الأقل).',
    errPass: 'كلمة المرور تحتاج 8 أحرف على الأقل، مع حرف ورقم.',
    errPass2: 'كلمتا المرور غير متطابقتين.',
    errTerms: 'وافق على الشروط للمتابعة.',
    errEmail: 'البريد الإلكتروني غير صحيح.',
    taken: 'اسم المستخدم مستخدم بالفعل. اختر اسماً آخر.',
    rate: 'محاولات كثيرة. انتظر قليلاً ثم حاول مرة أخرى.',
    offline: 'تعذّر الوصول إلى خادم دفتر المحلي.',
  },
  en: {
    back: 'Back',
    title: 'Smart Registration Assistant',
    sub: 'Your account and company, ready in four steps',
    desc: 'Runs entirely on this machine: no email, no internet connection.',
    steps: ['Identity', 'Company', 'Suggested setup', 'Password'],
    next: 'Next',
    prev: 'Back',
    submit: 'Create and activate the account',
    working: 'Creating…',
    have: 'Already have an account?',
    signin: 'Sign in',
    s1title: 'Who are you?',
    s1hint: 'These details belong to the first owner of the company.',
    name: 'Full name',
    namePh: 'e.g. Nour bin Saeed',
    username: 'Username',
    usernamePh: 'e.g. nour',
    usernameHint: '3–32 characters: start with a letter, then letters, digits, . - _',
    checking: 'Checking…',
    available: 'That username is available',
    s2title: 'What is the company called?',
    s2hint: 'You can add more companies later in Settings.',
    company: 'Company name',
    companyPh: 'e.g. Al Noor Trading Est.',
    activity: 'Business activity',
    activityPh: 'Pick the closest activity',
    region: 'Country / region',
    s3title: 'Suggested setup',
    s3hint: 'The assistant derived these from your activity and country; the same plan is saved with the company.',
    currency: 'Currency',
    timeZone: 'Time zone',
    vat: 'VAT',
    invoice: 'Invoice numbering',
    chart: 'Chart of accounts',
    locale: 'Company language',
    recompute: 'Suggest again',
    s4title: 'Password',
    s4hint: 'Hashed with scrypt on this machine only.',
    pass: 'Password',
    passPh: 'At least 8 characters, with a letter and a number',
    pass2: 'Confirm the password',
    pass2Ph: 'Type the password again',
    emailOpt: 'Email address (optional)',
    emailPh: 'name@company.com',
    emailHint: 'Entirely optional — used for contact only, never for activation.',
    terms: 'I agree to the terms and the privacy policy',
    doneTitle: 'Your account is ready',
    doneBody: 'The account and its company were created and activated immediately, and you are signed in.',
    codesTitle: 'Recovery codes — shown once',
    codesHint: 'Save them somewhere safe now. Each code resets the password once, with no email and no internet.',
    copy: 'Copy the codes',
    copied: 'Copied',
    download: 'Download a file',
    enter: 'Enter the dashboard',
    codesAck: 'I saved the codes somewhere safe',
    companyField: 'Company',
    owner: 'Role: owner',
    errName: 'Type your name (2 characters or more).',
    errUsername: 'Invalid username: start with a letter, 3–32 characters.',
    errCompany: 'Type the company name (2 characters or more).',
    errPass: 'The password needs 8 characters or more, with a letter and a number.',
    errPass2: 'The two passwords do not match.',
    errTerms: 'Accept the terms to continue.',
    errEmail: 'That email address is not valid.',
    taken: 'That username is already taken. Choose another.',
    rate: 'Too many attempts. Wait a moment and try again.',
    offline: 'Cannot reach the local Daftar server.',
  },
};

const USERNAME_RE = /^[a-z][a-z0-9._-]{2,31}$/;
const strongEnough = (v) => (v || '').length >= 8 && /[A-Za-z\u0600-\u06FF]/.test(v) && /[0-9]/.test(v);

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

  const [step, setStep] = useState(0);
  const [fullName, setFullName] = useState('');
  const [username, setUsername] = useState('');
  const [companyName, setCompanyName] = useState('');
  const [activity, setActivity] = useState('');
  const [region, setRegion] = useState('');
  const [currency, setCurrency] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [passwordConfirm, setPasswordConfirm] = useState('');
  const [showPass, setShowPass] = useState(false);
  const [terms, setTerms] = useState(false);
  const [options, setOptions] = useState({ activities: [], regions: [] });
  const [plan, setPlan] = useState(null);
  const [planBusy, setPlanBusy] = useState(false);
  const [uname, setUname] = useState({ state: 'idle', message: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);
  const [codesSaved, setCodesSaved] = useState(false);
  const [copied, setCopied] = useState(false);

  const unameSeq = useRef(0);

  // Pickers come from the server so the assistant can never offer an activity
  // the rules engine does not know about.
  useEffect(() => {
    let alive = true;
    api.localOptions(lang)
      .then((res) => {
        if (!alive) return;
        const list = res.activities || [];
        setOptions({ activities: list, regions: res.regions || [] });
        setActivity((cur) => cur || (list[0] ? (list[0].key ?? list[0].id ?? '') : ''));
      })
      .catch(() => { /* the wizard still works: the server defaults apply */ });
    return () => { alive = false; };
  }, [lang]);

  // Live availability, debounced, and guarded against out-of-order answers.
  useEffect(() => {
    const raw = String(username || '').trim().toLowerCase();
    if (!raw) { setUname({ state: 'idle', message: '' }); return undefined; }
    if (!USERNAME_RE.test(raw)) { setUname({ state: 'bad', message: c.errUsername }); return undefined; }
    setUname({ state: 'checking', message: c.checking });
    const seq = ++unameSeq.current;
    const timer = setTimeout(() => {
      api.usernameAvailable(raw)
        .then((res) => {
          if (seq !== unameSeq.current) return;
          if (res.available) setUname({ state: 'ok', message: c.available });
          else setUname({ state: 'bad', message: res.reason === 'username_taken' ? c.taken : c.errUsername });
        })
        .catch(() => {
          if (seq === unameSeq.current) setUname({ state: 'idle', message: '' });
        });
    }, 350);
    return () => clearTimeout(timer);
  }, [username, c.errUsername, c.taken, c.checking, c.available]);

  const loadPlan = useCallback(async (payload) => {
    setPlanBusy(true);
    try {
      const res = await api.localPlan(payload);
      setPlan(res.plan || null);
    } catch (e) {
      setPlan(null);
    } finally {
      setPlanBusy(false);
    }
  }, []);

  // The plan follows the language, the activity and the region the user picked.
  useEffect(() => {
    if (step < 1) return undefined;
    if (String(companyName || '').trim().length < 2) return undefined;
    const timer = setTimeout(() => {
      loadPlan({ companyName, activity, region, currency, lang });
    }, 300);
    return () => clearTimeout(timer);
  }, [step, companyName, activity, region, currency, lang, loadPlan]);

  function goStep(next) {
    setError('');
    setStep(Math.max(0, Math.min(4, next)));
  }

  function nextFromIdentity() {
    if (String(fullName || '').trim().length < 2) { setError(c.errName); return; }
    if (!USERNAME_RE.test(String(username || '').trim().toLowerCase())) { setError(c.errUsername); return; }
    if (uname.state === 'bad') { setError(uname.message || c.errUsername); return; }
    goStep(1);
  }

  function nextFromCompany() {
    if (String(companyName || '').trim().length < 2) { setError(c.errCompany); return; }
    goStep(2);
  }

  async function submit(e) {
    e.preventDefault();
    if (!strongEnough(password)) { setError(c.errPass); return; }
    if (password !== passwordConfirm) { setError(c.errPass2); return; }
    if (String(email || '').trim() && !/^\S+@\S+\.\S+$/.test(String(email).trim())) { setError(c.errEmail); return; }
    if (!terms) { setError(c.errTerms); return; }

    setBusy(true);
    setError('');
    try {
      const res = await api.localRegister({
        fullName: String(fullName).trim(),
        username: String(username).trim().toLowerCase(),
        companyName: String(companyName).trim(),
        activity,
        region: region || undefined,
        currency: currency || undefined,
        email: String(email || '').trim() || undefined,
        password,
        passwordConfirm,
        lang,
      });
      saveSession(res.token, res.user);
      try {
        localStorage.setItem('daftar:lastEmail', res.user?.username || '');
        localStorage.setItem('fatoorah-rebuild:lang', lang);
      } catch (err) { /* storage may be blocked */ }
      setResult(res);
      setStep(4);
    } catch (err) {
      if (err.code === 'username_taken') setError(c.taken);
      else if (err.code === 'rate_limited' || err.status === 429) setError(c.rate);
      else if (err.code === 'offline' || err.code === 'timeout') setError(c.offline);
      else setError(err.text ? err.text(lang) : (err.message || c.offline));
    } finally {
      setBusy(false);
    }
  }

  async function enterDashboard() {
    setCompany(result?.activeCompanyId || null);
    try {
      await refresh();
    } catch (e) {
      /* the dashboard paints from cache and shows the sync state */
    }
    navigate('/Dashboard');
  }

  async function copyCodes() {
    const text = (result?.recoveryCodes || []).join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (e) {
      setError(lang === 'ar' ? 'تعذّر النسخ — انسخها يدوياً.' : 'Could not copy — select the codes manually.');
    }
  }

  function downloadCodes() {
    try {
      const body = [
        'Daftar — recovery codes',
        `username: ${result?.user?.username || ''}`,
        `company: ${result?.company?.name || ''}`,
        '',
        ...(result?.recoveryCodes || []),
        '',
        'Each code resets the password once. Keep this file offline.',
      ].join('\n');
      const url = URL.createObjectURL(new Blob([body], { type: 'text/plain;charset=utf-8' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `daftar-recovery-${result?.user?.username || 'codes'}.txt`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) { /* the copy button remains */ }
  }

  function switchLang(next) {
    setLang(next);
    try { localStorage.setItem('fatoorah-rebuild:lang', next); } catch (e) { /* ignore */ }
    document.documentElement.lang = next;
    document.documentElement.dir = next === 'ar' ? 'rtl' : 'ltr';
  }

  const activityLabel = (key) => {
    const found = (options.activities || []).find((a) => (a.key ?? a.id) === key);
    return found ? (found.label?.[lang] || found[lang] || found.label || key) : (key || '—');
  };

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
                  <p className="auth-desc">{c.desc}</p>
                </div>

                <div className="reg-lang" role="group" aria-label="language">
                  <button type="button" className={`reg-lang-btn${lang === 'ar' ? ' is-on' : ''}`} onClick={() => switchLang('ar')}>العربية</button>
                  <button type="button" className={`reg-lang-btn${lang === 'en' ? ' is-on' : ''}`} onClick={() => switchLang('en')}>English</button>
                </div>

                {step < 4 && (
                  <ol className="reg-steps" aria-label={c.title}>
                    {c.steps.map((label, i) => (
                      <li key={label} className={`reg-step${i === step ? ' is-on' : ''}${i < step ? ' is-done' : ''}`}>
                        <span className="reg-step-num">{i < step ? '✓' : i + 1}</span>
                        <span className="reg-step-label">{label}</span>
                      </li>
                    ))}
                  </ol>
                )}

                {!!error && <p className="err-line" role="alert">{error}</p>}

                {step === 0 && (
                  <div className="signin-form">
                    <h2 className="reg-h2">{c.s1title}</h2>
                    <p className="reg-hint">{c.s1hint}</p>

                    <div className="signin-field">
                      <label htmlFor="reg-name">{c.name}<span className="req">*</span></label>
                      <input id="reg-name" className="signin-input" type="text" autoComplete="name" placeholder={c.namePh}
                        value={fullName} onChange={(e) => { setFullName(e.target.value); setError(''); }} autoFocus />
                    </div>

                    <div className="signin-field signin-field--last">
                      <label htmlFor="reg-username">{c.username}<span className="req">*</span></label>
                      <input id="reg-username" className="signin-input" type="text" autoComplete="username" dir="ltr"
                        placeholder={c.usernamePh} value={username}
                        onChange={(e) => { setUsername(e.target.value.replace(/\s+/g, '')); setError(''); }} />
                      <p className={`reg-hint reg-hint--${uname.state}`}>
                        {uname.state === 'idle' ? c.usernameHint : uname.message}
                      </p>
                    </div>

                    <button type="button" className="signin-submit" onClick={nextFromIdentity}>{c.next}</button>
                    <p className="auth-alt">{c.have} <a className="signup-link" href="/login" onClick={(e) => { e.preventDefault(); navigate('/login'); }}>{c.signin}</a></p>
                  </div>
                )}

                {step === 1 && (
                  <div className="signin-form">
                    <h2 className="reg-h2">{c.s2title}</h2>
                    <p className="reg-hint">{c.s2hint}</p>

                    <div className="signin-field">
                      <label htmlFor="reg-company">{c.company}<span className="req">*</span></label>
                      <input id="reg-company" className="signin-input" type="text" autoComplete="organization" placeholder={c.companyPh}
                        value={companyName} onChange={(e) => { setCompanyName(e.target.value); setError(''); }} autoFocus />
                    </div>

                    <div className="signin-field">
                      <label htmlFor="reg-activity">{c.activity}</label>
                      <select id="reg-activity" className="signin-select" value={activity} onChange={(e) => setActivity(e.target.value)}>
                        {(options.activities || []).map((a) => {
                          const key = a.key ?? a.id;
                          return <option key={key} value={key}>{a.label?.[lang] || a[lang] || a.label || key}</option>;
                        })}
                      </select>
                    </div>

                    <div className="signin-field signin-field--last">
                      <label htmlFor="reg-region">{c.region}</label>
                      <select id="reg-region" className="signin-select" value={region} onChange={(e) => setRegion(e.target.value)}>
                        <option value="">{lang === 'ar' ? 'تلقائي حسب اللغة' : 'Automatic from the language'}</option>
                        {(options.regions || []).map((r) => {
                          const key = r.key ?? r.id ?? r.code;
                          return <option key={key} value={key}>{r.label?.[lang] || r[lang] || r.label || key}</option>;
                        })}
                      </select>
                    </div>

                    <div className="reg-actions">
                      <button type="button" className="reg-ghost" onClick={() => goStep(0)}>{c.prev}</button>
                      <button type="button" className="signin-submit" onClick={nextFromCompany}>{c.next}</button>
                    </div>
                  </div>
                )}

                {step === 2 && (
                  <div className="signin-form">
                    <h2 className="reg-h2">{c.s3title}</h2>
                    <p className="reg-hint">{c.s3hint}</p>

                    <dl className="reg-plan">
                      <div className="reg-plan-row"><dt>{c.companyField}</dt><dd>{companyName || '—'}</dd></div>
                      <div className="reg-plan-row"><dt>{c.activity}</dt><dd>{plan?.activity?.label || activityLabel(activity)}</dd></div>
                      <div className="reg-plan-row"><dt>{c.region}</dt><dd>{plan?.region || region || '—'}</dd></div>
                      <div className="reg-plan-row"><dt>{c.currency}</dt><dd>{plan?.currency || '—'}{plan?.currencyName ? ` — ${plan.currencyName}` : ''}</dd></div>
                      <div className="reg-plan-row"><dt>{c.timeZone}</dt><dd dir="ltr">{plan?.timeZone || '—'}</dd></div>
                      <div className="reg-plan-row"><dt>{c.vat}</dt><dd>{plan ? (plan.tax?.vatEnabled ? `${plan.tax.vatRate}%` : (lang === 'ar' ? 'لا يوجد' : 'None')) : '—'}</dd></div>
                      <div className="reg-plan-row"><dt>{c.invoice}</dt><dd dir="ltr">{plan?.invoice ? `${plan.invoice.prefix} · ${plan.invoice.defaultDueDays}d` : '—'}</dd></div>
                      <div className="reg-plan-row"><dt>{c.chart}</dt><dd dir="ltr">{plan?.accounting?.chartTemplate || '—'}</dd></div>
                      <div className="reg-plan-row"><dt>{c.locale}</dt><dd dir="ltr">{plan?.locale || '—'}</dd></div>
                    </dl>

                    {(plan?.notes || []).length > 0 && (
                      <ul className="reg-notes">
                        {plan.notes.map((n) => <li key={n}>{n}</li>)}
                      </ul>
                    )}

                    <div className="reg-actions">
                      <button type="button" className="reg-ghost" onClick={() => goStep(1)}>{c.prev}</button>
                      <button type="button" className="reg-ghost" onClick={() => loadPlan({ companyName, activity, region, currency, lang })} disabled={planBusy}>
                        {planBusy ? c.checking : c.recompute}
                      </button>
                      <button type="button" className="signin-submit" onClick={() => goStep(3)}>{c.next}</button>
                    </div>
                  </div>
                )}

                {step === 3 && (
                  <form className="signin-form" onSubmit={submit} noValidate>
                    <h2 className="reg-h2">{c.s4title}</h2>
                    <p className="reg-hint">{c.s4hint}</p>

                    <div className="signin-field">
                      <label htmlFor="reg-pass">{c.pass}<span className="req">*</span></label>
                      <div className="signin-pass">
                        <input id="reg-pass" className="signin-input" type={showPass ? 'text' : 'password'} autoComplete="new-password"
                          placeholder={c.passPh} value={password} onChange={(e) => { setPassword(e.target.value); setError(''); }} autoFocus />
                        <button type="button" className="signin-reveal" onClick={() => setShowPass((v) => !v)} aria-label="show password">
                          {showPass ? '🙈' : '👁'}
                        </button>
                      </div>
                    </div>

                    <div className="signin-field">
                      <label htmlFor="reg-pass2">{c.pass2}<span className="req">*</span></label>
                      <input id="reg-pass2" className="signin-input" type={showPass ? 'text' : 'password'} autoComplete="new-password"
                        placeholder={c.pass2Ph} value={passwordConfirm} onChange={(e) => { setPasswordConfirm(e.target.value); setError(''); }} />
                    </div>

                    <div className="signin-field">
                      <label htmlFor="reg-email">{c.emailOpt}</label>
                      <input id="reg-email" className="signin-input" type="email" autoComplete="email" dir="ltr"
                        placeholder={c.emailPh} value={email} onChange={(e) => { setEmail(e.target.value); setError(''); }} />
                      <p className="reg-hint">{c.emailHint}</p>
                    </div>

                    <label className="signin-remember reg-terms">
                      <input type="checkbox" checked={terms} onChange={(e) => { setTerms(e.target.checked); setError(''); }} />
                      <span>{c.terms}</span>
                    </label>

                    <div className="reg-actions">
                      <button type="button" className="reg-ghost" onClick={() => goStep(2)}>{c.prev}</button>
                      <button type="submit" className="signin-submit" disabled={busy}>{busy ? c.working : c.submit}</button>
                    </div>
                  </form>
                )}

                {step === 4 && result && (
                  <div className="signin-form">
                    <h2 className="reg-h2">{c.doneTitle}</h2>
                    <p className="reg-hint">{c.doneBody}</p>

                    <dl className="reg-plan">
                      <div className="reg-plan-row"><dt>{c.companyField}</dt><dd>{result.company?.name || companyName}</dd></div>
                      <div className="reg-plan-row"><dt>{c.username}</dt><dd dir="ltr">{result.user?.username || username}</dd></div>
                      <div className="reg-plan-row"><dt>{c.owner}</dt><dd>{result.user?.full_name || fullName}</dd></div>
                    </dl>

                    <h3 className="reg-h3">{c.codesTitle}</h3>
                    <p className="reg-hint reg-hint--bad">{c.codesHint}</p>
                    <ol className="reg-codes">
                      {(result.recoveryCodes || []).map((code) => <li key={code} className="reg-code" dir="ltr">{code}</li>)}
                    </ol>

                    <div className="reg-actions">
                      <button type="button" className="reg-ghost" onClick={copyCodes}>{copied ? c.copied : c.copy}</button>
                      <button type="button" className="reg-ghost" onClick={downloadCodes}>{c.download}</button>
                    </div>

                    <label className="signin-remember reg-terms">
                      <input type="checkbox" checked={codesSaved} onChange={(e) => setCodesSaved(e.target.checked)} />
                      <span>{c.codesAck}</span>
                    </label>

                    <button type="button" className="signin-submit" disabled={!codesSaved} onClick={enterDashboard}>{c.enter}</button>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
