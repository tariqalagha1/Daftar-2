import { useEffect, useState } from 'react';
import { useLang } from '../i18n.jsx';
import { toast, rows, refresh, currentCompany, setCurrency } from '../store.js';
import { useStoreVersion } from '../ui.jsx';
import { entities } from '../schema.js';
import { api } from '../api.js';
import { clearSession } from '../api.js';
import { navigate } from '../router.jsx';
import { MailTab, PrefsTab, MySessionsTab, DangerTab } from './AdminTeam.jsx';
import BackupTab from './BackupTab.jsx';
import Icon from '../icons.jsx';

/* Everything on this screen reads from the signed-in account and the company
   the session is bound to. Nothing is pre-filled with sample text, and only
   fields the API actually accepts can be edited. */

export default function Settings() {
  useStoreVersion();
  const { t, isAr, lang, setLang } = useLang();
  const [tab, setTab] = useState('profile');
  const [me, setMe] = useState(null);
  const [loadErr, setLoadErr] = useState('');
  const [profile, setProfile] = useState({ fullName: '', mobile: '' });
  const [pw, setPw] = useState({ currentPassword: '', newPassword: '', confirm: '' });
  const [biz, setBiz] = useState({ name: '', currency: 'SAR' });
  const [saving, setSaving] = useState('');
  const [note, setNote] = useState('');

  useEffect(() => {
    let alive = true;
    api.me()
      .then((res) => {
        if (!alive) return;
        setMe(res);
        setProfile({ fullName: res.user?.fullName || '', mobile: res.user?.mobile || '' });
        const co = (res.companies || []).find((c) => c.id === res.activeCompanyId) || res.companies?.[0];
        setBiz({ name: co?.name || '', currency: co?.currency || 'SAR' });
      })
      .catch((err) => { if (alive) setLoadErr(err.text ? err.text(lang) : String(err.message || err)); });
    return () => { alive = false; };
  }, [lang]);

  const user = me?.user || {};
  const activeCompanyId = me?.activeCompanyId || currentCompany();
  const counts = entities.reduce((acc, e) => acc + rows(e.key).length, 0);

  async function saveProfile() {
    setSaving('profile');
    setNote('');
    try {
      const res = await api.updateProfile({
        fullName: profile.fullName.trim(),
        mobile: profile.mobile.trim() ? profile.mobile.trim() : null,
        locale: lang,
      });
      setMe((prev) => ({ ...prev, user: { ...prev.user, ...res.user } }));
      setProfile({ fullName: res.user.fullName || '', mobile: res.user.mobile || '' });
      toast(t('saved'));
    } catch (err) {
      setNote(err.text ? err.text(lang) : String(err.message || err));
    } finally {
      setSaving('');
    }
  }

  async function savePassword() {
    setNote('');
    if (pw.newPassword.length < 8 || !/[A-Za-z\u0600-\u06FF]/.test(pw.newPassword) || !/\d/.test(pw.newPassword)) {
      setNote(isAr ? 'كلمة المرور تحتاج 8 أحرف على الأقل، مع حرف ورقم.' : 'Use at least 8 characters with a letter and a number.');
      return;
    }
    if (pw.newPassword !== pw.confirm) {
      setNote(isAr ? 'كلمتا المرور غير متطابقتين.' : 'The passwords do not match.');
      return;
    }
    setSaving('password');
    try {
      await api.changePassword({ currentPassword: pw.currentPassword, newPassword: pw.newPassword });
      setPw({ currentPassword: '', newPassword: '', confirm: '' });
      toast(isAr ? 'تم تغيير كلمة المرور' : 'Password updated');
    } catch (err) {
      setNote(err.text ? err.text(lang) : String(err.message || err));
    } finally {
      setSaving('');
    }
  }

  async function saveBusiness() {
    if (!activeCompanyId) return;
    setSaving('business');
    setNote('');
    try {
      const res = await api.updateCompany(activeCompanyId, { name: biz.name.trim(), currency: biz.currency });
      setMe((prev) => ({
        ...prev,
        companies: (prev.companies || []).map((c) => (c.id === activeCompanyId ? { ...c, name: res.company.name, currency: res.company.currency } : c)),
      }));
      setCurrency(res.company.currency);
      await refresh();
      toast(t('saved'));
    } catch (err) {
      setNote(err.text ? err.text(lang) : String(err.message || err));
    } finally {
      setSaving('');
    }
  }

  async function reloadFromServer() {
    setSaving('data');
    try {
      await refresh();
      toast(isAr ? 'تم التحديث من الخادم' : 'Reloaded from the server');
    } catch (err) {
      setNote(err.text ? err.text(lang) : String(err.message || err));
    } finally {
      setSaving('');
    }
  }

  return (
    <div>
      <div className="page-head">
        <div>
          <div className="crumbs">
            <a href="/Dashboard">{t('dashboard')}</a> / <b>{t('openSettings')}</b>
          </div>
          <h1>{t('openSettings')}</h1>
          <p>{isAr ? 'بيانات حسابك والمنشأة وتفضيلات العرض.' : 'Your account, the business and display preferences.'}</p>
        </div>
      </div>

      <div className="card">
        <div className="tabs">
          {[
            ['profile', isAr ? 'المستخدم' : 'User'],
            ['security', isAr ? 'الأمان' : 'Security'],
            ['business', isAr ? 'المنشأة' : 'Business'],
            ['email', isAr ? 'البريد' : 'Email'],
            ['sessions', isAr ? 'الجلسات' : 'Sessions'],
            ['prefs', isAr ? 'التفضيلات' : 'Preferences'],
            ['appearance', isAr ? 'المظهر' : 'Appearance'],
            ['data', isAr ? 'البيانات' : 'Data'],
            ['danger', isAr ? 'إيقاف الحساب' : 'Deactivate'],
          ].map(([k, label]) => (
            <button key={k} className={tab === k ? 'on' : ''} onClick={() => { setTab(k); setNote(''); }}>
              {label}
            </button>
          ))}
        </div>

        <div className="card-pad">
          {loadErr && <p className="err-line" role="alert">{loadErr}</p>}

          {tab === 'profile' && (
            <div className="form-grid">
              <div className="field">
                <label htmlFor="s-name">{isAr ? 'الاسم الكامل' : 'Full name'}</label>
                <input
                  id="s-name"
                  className="control"
                  value={profile.fullName}
                  onChange={(e) => setProfile({ ...profile, fullName: e.target.value })}
                />
              </div>
              <div className="field">
                <label htmlFor="s-phone">{isAr ? 'رقم الجوال (اختياري)' : 'Mobile (optional)'}</label>
                <input
                  id="s-phone"
                  className="control"
                  dir="ltr"
                  placeholder="05xxxxxxxx"
                  value={profile.mobile}
                  onChange={(e) => setProfile({ ...profile, mobile: e.target.value })}
                />
              </div>
              <div className="field">
                <label htmlFor="s-email">{isAr ? 'البريد الإلكتروني' : 'Email address'}</label>
                <input id="s-email" className="control" dir="ltr" value={user.email || ''} readOnly />
                <div className="hint">
                  {isAr
                    ? 'البريد هو اسم الدخول ولا يمكن تغييره من هنا. تواصل مع الدعم لتغييره.'
                    : 'The email is your sign-in name and cannot be changed here. Contact support to change it.'}
                </div>
              </div>
              <div className="field">
                <label htmlFor="s-role">{isAr ? 'الدور في المنشأة' : 'Role in the business'}</label>
                <input id="s-role" className="control" value={me?.role || ''} readOnly />
              </div>
            </div>
          )}

          {tab === 'security' && (
            <div className="form-grid">
              <div className="field">
                <label htmlFor="s-cur-pw">{isAr ? 'كلمة المرور الحالية' : 'Current password'}</label>
                <input
                  id="s-cur-pw"
                  className="control"
                  type="password"
                  autoComplete="current-password"
                  value={pw.currentPassword}
                  onChange={(e) => setPw({ ...pw, currentPassword: e.target.value })}
                />
              </div>
              <div className="field">
                <label htmlFor="s-new-pw">{isAr ? 'كلمة المرور الجديدة' : 'New password'}</label>
                <input
                  id="s-new-pw"
                  className="control"
                  type="password"
                  autoComplete="new-password"
                  value={pw.newPassword}
                  onChange={(e) => setPw({ ...pw, newPassword: e.target.value })}
                />
              </div>
              <div className="field">
                <label htmlFor="s-new-pw2">{isAr ? 'تأكيد كلمة المرور' : 'Confirm the password'}</label>
                <input
                  id="s-new-pw2"
                  className="control"
                  type="password"
                  autoComplete="new-password"
                  value={pw.confirm}
                  onChange={(e) => setPw({ ...pw, confirm: e.target.value })}
                />
              </div>
              <div className="field">
                <label>{isAr ? 'الجلسة الحالية' : 'This session'}</label>
                <input
                  className="control"
                  dir="ltr"
                  readOnly
                  value={me?.session?.device || (isAr ? 'متصفح / تطبيق سطح المكتب' : 'Browser / desktop app')}
                />
                <div className="hint">
                  {isAr ? 'تغيير كلمة المرور يُنهي الجلسات الأخرى.' : 'Changing the password ends the other sessions.'}
                </div>
              </div>
            </div>
          )}

          {tab === 'business' && (
            <div className="form-grid">
              <div className="field">
                <label htmlFor="s-biz">{isAr ? 'اسم المنشأة' : 'Business name'}</label>
                <input id="s-biz" className="control" value={biz.name} onChange={(e) => setBiz({ ...biz, name: e.target.value })} />
              </div>
              <div className="field">
                <label htmlFor="s-cur">{isAr ? 'العملة' : 'Currency'}</label>
                <select id="s-cur" className="control" dir="ltr" value={biz.currency} onChange={(e) => setBiz({ ...biz, currency: e.target.value })}>
                  {['SAR', 'AED', 'KWD', 'QAR', 'BHD', 'OMR', 'EGP', 'USD', 'EUR'].map((c) => (
                    <option key={c} value={c}>{c}</option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="s-cid">{isAr ? 'معرّف المنشأة' : 'Business id'}</label>
                <input id="s-cid" className="control" dir="ltr" value={activeCompanyId || ''} readOnly />
                <div className="hint">
                  {isAr ? 'كل بيانات هذه المنشأة معزولة عن غيرها.' : 'All records for this business are isolated from any other.'}
                </div>
              </div>
              <div className="field">
                <label>{isAr ? 'عدد السجلات' : 'Records'}</label>
                <input className="control" readOnly value={String(counts)} />
              </div>
            </div>
          )}

          {tab === 'appearance' && (
            <div className="form-grid">
              <div className="field">
                <label>{isAr ? 'لغة الواجهة' : 'Interface language'}</label>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button className={`btn ${lang === 'ar' ? 'btn-brand' : 'btn-ghost'}`} onClick={() => setLang('ar')}>
                    العربية
                  </button>
                  <button className={`btn ${lang === 'en' ? 'btn-brand' : 'btn-ghost'}`} onClick={() => setLang('en')}>
                    English
                  </button>
                </div>
                <div className="hint">{isAr ? 'الواجهة تدعم الاتجاهين.' : 'The layout supports both directions.'}</div>
              </div>
            </div>
          )}

          {tab === 'data' && (
            <div>
              <p style={{ marginTop: 0 }}>
                {isAr
                  ? `${counts} سجلاً في هذه المنشأة موزعة على ${entities.length} شاشة، محفوظة على الخادم.`
                  : `${counts} records in this business across ${entities.length} screens, stored on the server.`}
              </p>
              <button className="btn btn-ghost" onClick={reloadFromServer} disabled={saving === 'data'} style={{ marginBottom: 16 }}>
                <Icon name="refresh" size={16} /> {isAr ? 'إعادة التحميل من الخادم' : 'Reload from the server'}
              </button>
              <BackupTab companyId={activeCompanyId} isAr={isAr} onRestored={() => refresh()} />
            </div>
          )}

          {tab === 'email' && <MailTab companyId={activeCompanyId} isAr={isAr} />}
          {tab === 'sessions' && <MySessionsTab isAr={isAr} />}
          {tab === 'prefs' && <PrefsTab isAr={isAr} />}
          {tab === 'danger' && (
            <DangerTab isAr={isAr} onDeactivated={() => { clearSession(); navigate('/login'); }} />
          )}

          {note && <p className="err-line" style={{ marginTop: 12 }} role="alert">{note}</p>}
        </div>

        <div className="form-actions">
          {tab === 'profile' && (
            <button className="btn btn-brand" onClick={saveProfile} disabled={saving === 'profile'}>
              <Icon name="check" size={16} /> {saving === 'profile' ? (isAr ? 'جارٍ الحفظ…' : 'Saving…') : t('save')}
            </button>
          )}
          {tab === 'security' && (
            <button className="btn btn-brand" onClick={savePassword} disabled={saving === 'password'}>
              <Icon name="check" size={16} /> {saving === 'password' ? (isAr ? 'جارٍ الحفظ…' : 'Saving…') : (isAr ? 'تحديث كلمة المرور' : 'Update the password')}
            </button>
          )}
          {tab === 'business' && (
            <button className="btn btn-brand" onClick={saveBusiness} disabled={saving === 'business' || !activeCompanyId}>
              <Icon name="check" size={16} /> {saving === 'business' ? (isAr ? 'جارٍ الحفظ…' : 'Saving…') : t('save')}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
