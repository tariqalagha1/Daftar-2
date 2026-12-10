import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { toast } from '../store.js';
import Icon from '../icons.jsx';

/* ------------------------------------------------------------------ *
 * M01-02 administration + settings widgets.
 * Every panel talks to the real backend routers (routes/admin.js,
 * routes/settings.js). Nothing here is simulated.
 * ------------------------------------------------------------------ */

const errText = (e, isAr) => (e && e.text ? e.text(isAr ? 'ar' : 'en') : String((e && e.message) || e || ''));

function Loading({ isAr }) {
  return <p className="muted">{isAr ? 'جارٍ التحميل…' : 'Loading…'}</p>;
}

function Err({ msg }) {
  return msg ? <p className="err-line" role="alert">{msg}</p> : null;
}

const ROLE_NAMES = { owner: ['مالك', 'Owner'], admin: ['مدير', 'Admin'], accountant: ['محاسب', 'Accountant'], cashier: ['كاشير', 'Cashier'], viewer: ['مطّلع', 'Viewer'] };
const roleName = (role, isAr) => (ROLE_NAMES[role] ? ROLE_NAMES[role][isAr ? 0 : 1] : role || '—');

const PREF_DEFAULTS = { locale: 'ar', theme: 'system', density: 'comfortable', notification_email: true, notification_bell: true };

function SubTabs({ tabs, value, onChange }) {
  return (
    <div className="tabs">
      {tabs.map(([k, label]) => (
        <button key={k} className={value === k ? 'on' : ''} onClick={() => onChange(k)}>{label}</button>
      ))}
    </div>
  );
}

// Backend overview rows sometimes carry {code,label} objects; React refuses
// those as children, so every stat value is flattened to a primitive here.
const statText = (v) => {
  if (v == null) return '—';
  if (typeof v === 'object') return v.label || v.name || v.code || v.role || v.value || '—';
  return String(v);
};

export function Stat({ label, value, hint }) {
  return (
    <div className="stat" style={{ border: '1px solid var(--border)', borderRadius: 12, padding: '12px 14px', minWidth: 140 }}>
      <div className="muted" style={{ fontSize: 12 }}>{label}</div>
      <div style={{ fontSize: 22, fontWeight: 700 }}>{statText(value)}</div>
      {hint ? <div className="muted" style={{ fontSize: 11 }}>{hint}</div> : null}
    </div>
  );
}

/* ----------------------------- administration ----------------------------- */

export function AdminPanel({ companyId, isAr }) {
  const [tab, setTab] = useState('overview');
  const L = (ar, en) => (isAr ? ar : en);
  if (!companyId) return <p className="muted">{L('اختر منشأة أولاً.', 'Select a company first.')}</p>;
  return (
    <div>
      <SubTabs
        value={tab}
        onChange={setTab}
        tabs={[
          ['overview', L('نظرة عامة', 'Overview')],
          ['members', L('الأعضاء', 'Members')],
          ['invites', L('الدعوات', 'Invitations')],
          ['sessions', L('الجلسات', 'Sessions')],
          ['audit', L('سجل التدقيق', 'Audit log')],
        ]}
      />
      <div style={{ paddingTop: 14 }}>
        {tab === 'overview' && <OverviewTab companyId={companyId} isAr={isAr} />}
        {tab === 'members' && <MembersTab companyId={companyId} isAr={isAr} />}
        {tab === 'invites' && <InvitesTab companyId={companyId} isAr={isAr} />}
        {tab === 'sessions' && <AdminSessionsTab companyId={companyId} isAr={isAr} />}
        {tab === 'audit' && <AuditTab companyId={companyId} isAr={isAr} />}
      </div>
    </div>
  );
}

function OverviewTab({ companyId, isAr }) {
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const L = (ar, en) => (isAr ? ar : en);
  useEffect(() => {
    let live = true;
    api.adminOverview(companyId)
      .then((r) => { if (live) setData(r); })
      .catch((e) => { if (live) setErr(errText(e, isAr)); });
    return () => { live = false; };
  }, [companyId, isAr]);
  if (err) return <Err msg={err} />;
  if (!data) return <Loading isAr={isAr} />;
  const c = data.counts || {};
  const byRole = c.byRole || {};
  const mail = c.mailQueue || {};
  const queued = typeof mail === 'object'
    ? Object.values(mail).reduce((a, n) => a + Number(n || 0), 0)
    : Number(mail || 0);
  const roleLabel = (data.roleLabels && data.roleLabels[data.role] && data.roleLabels[data.role][isAr ? 'ar' : 'en']) || data.role;
  return (
    <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
      <Stat label={L('الأعضاء', 'Members')} value={c.members} />
      <Stat label={L('المالكون', 'Owners')} value={byRole.owner || 0} />
      <Stat label={L('المديرون', 'Admins')} value={byRole.admin || 0} />
      <Stat label={L('دعوات معلّقة', 'Pending invitations')} value={c.pendingInvitations} />
      <Stat label={L('جلسات نشطة', 'Active sessions')} value={c.activeSessions} />
      <Stat label={L('أحداث ٢٤ ساعة', 'Events (24h)')} value={c.auditLast24h} />
      <Stat label={L('بريد في الانتظار', 'Mail queued')} value={queued} />
      <Stat label={L('دورك', 'Your role')} value={roleLabel} />
    </div>
  );
}

function MembersTab({ companyId, isAr }) {
  const [rows, setRows] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');
  const L = (ar, en) => (isAr ? ar : en);
  const load = () => {
    setErr('');
    api.adminMembers(companyId).then((r) => setRows(r.members || r.rows || [])).catch((e) => setErr(errText(e, isAr)));
  };
  useEffect(() => { load(); }, [companyId]);
  const act = async (fn, key) => {
    setBusy(key); setErr('');
    try { await fn(); toast(L('تم التحديث', 'Updated')); load(); }
    catch (e) { setErr(errText(e, isAr)); }
    finally { setBusy(''); }
  };
  if (err && !rows) return <Err msg={err} />;
  if (!rows) return <Loading isAr={isAr} />;
  return (
    <div>
      <Err msg={err} />
      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
        <thead>
          <tr className="muted" style={{ textAlign: isAr ? 'right' : 'left', fontSize: 12 }}>
            <th style={{ padding: 8 }}>{L('الاسم', 'Name')}</th>
            <th style={{ padding: 8 }}>{L('البريد', 'Email')}</th>
            <th style={{ padding: 8 }}>{L('الدور', 'Role')}</th>
            <th style={{ padding: 8 }}>{L('الحالة', 'Status')}</th>
            <th style={{ padding: 8 }}>{L('إجراءات', 'Actions')}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((m) => {
            const id = m.userId || m.id;
            const status = m.membershipStatus || m.status || 'active';
            const active = status === 'active';
            return (
              <tr key={id} style={{ borderTop: '1px solid var(--border)' }}>
                <td style={{ padding: 8 }}>{m.fullName || m.name || '—'}<div className="muted" style={{ fontSize: 11 }}>{m.activeSessions ? `${m.activeSessions} ${L('جلسة', 'sessions')}` : ''}</div></td>
                <td style={{ padding: 8, direction: 'ltr' }}>{m.email}{m.deactivated ? <div className="muted" style={{ fontSize: 11 }}>{L('حساب معطّل', 'account deactivated')}</div> : null}</td>
                <td style={{ padding: 8 }}>
                  {m.canChangeRole === false ? (m.roleLabel || m.role) : (
                    <select className="control" value={m.role} disabled={busy === id}
                      onChange={(e) => act(() => api.adminSetRole(companyId, id, e.target.value), id)}>
                      <option value="owner">{L('مالك', 'Owner')}</option>
                      <option value="admin">{L('مدير', 'Admin')}</option>
                      <option value="accountant">{L('محاسب', 'Accountant')}</option>
                      <option value="viewer">{L('مطّلع', 'Viewer')}</option>
                    </select>
                  )}
                </td>
                <td style={{ padding: 8 }}>{m.statusLabel || (active ? L('نشط', 'Active') : L('موقوف', 'Suspended'))}</td>
                <td style={{ padding: 8 }}>
                  {active ? (
                    <button className="btn" disabled={busy === id || m.canSuspend === false}
                      onClick={() => act(() => api.adminSuspend(companyId, id), id)}>
                      {L('إيقاف', 'Suspend')}
                    </button>
                  ) : (
                    <button className="btn" disabled={busy === id}
                      onClick={() => act(() => api.adminReactivate(companyId, id), id)}>
                      {L('إعادة تنشيط', 'Reactivate')}
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function InvitesTab({ companyId, isAr }) {
  const [rows, setRows] = useState(null);
  const [err, setErr] = useState('');
  const [mail, setMail] = useState('');
  const [role, setRole] = useState('accountant');
  const [busy, setBusy] = useState(false);
  const L = (ar, en) => (isAr ? ar : en);
  const load = () => api.adminInvitations(companyId).then((r) => setRows(r.invitations || r.rows || [])).catch((e) => setErr(errText(e, isAr)));
  useEffect(() => { load(); }, [companyId]);
  const send = async () => {
    setBusy(true); setErr('');
    try { await api.inviteMember(companyId, { email: mail.trim(), role }); setMail(''); toast(L('تم إرسال الدعوة', 'Invitation sent')); load(); }
    catch (e) { setErr(errText(e, isAr)); }
    finally { setBusy(false); }
  };
  return (
    <div>
      <Err msg={err} />
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}>
        <input className="control" style={{ flex: '1 1 220px' }} dir="ltr" placeholder={L('بريد المدعو', 'Invitee email')} value={mail} onChange={(e) => setMail(e.target.value)} />
        <select className="control" value={role} onChange={(e) => setRole(e.target.value)}>
          <option value="admin">{L('مدير', 'Admin')}</option>
          <option value="accountant">{L('محاسب', 'Accountant')}</option>
          <option value="viewer">{L('مطّلع', 'Viewer')}</option>
        </select>
        <button className="btn btn-brand" onClick={send} disabled={busy || !mail.trim()}>
          <Icon name="plus" size={16} /> {L('دعوة', 'Invite')}
        </button>
      </div>
      {!rows ? <Loading isAr={isAr} /> : rows.length === 0 ? <p className="muted">{L('لا توجد دعوات معلّقة.', 'No pending invitations.')}</p> : (
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr className="muted" style={{ textAlign: isAr ? 'right' : 'left', fontSize: 12 }}>
              <th style={{ padding: 8 }}>{L('البريد', 'Email')}</th>
              <th style={{ padding: 8 }}>{L('الدور', 'Role')}</th>
              <th style={{ padding: 8 }}>{L('أُرسلت', 'Sent')}</th>
              <th style={{ padding: 8 }}>{L('الحالة', 'Status')}</th>
              <th style={{ padding: 8 }}>{L('إجراءات', 'Actions')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const st = r.state || (r.accepted_at ? 'accepted' : r.revoked_at ? 'revoked' : ((r.expires_at && new Date(r.expires_at) < new Date()) ? 'expired' : 'pending'));
              const stLabel = { pending: L('معلّقة', 'pending'), accepted: L('مقبولة', 'accepted'), revoked: L('ملغاة', 'revoked'), expired: L('منتهية', 'expired') }[st] || st;
              return (
              <tr key={r.id} style={{ borderTop: '1px solid var(--border)', opacity: st === 'pending' ? 1 : 0.62 }}>
                <td style={{ padding: 8, direction: 'ltr' }}>{r.email || r.inviteeEmail}</td>
                <td style={{ padding: 8 }}>{r.roleLabel ? (r.roleLabel[isAr ? 'ar' : 'en'] || r.roleLabel) : roleName(r.role, isAr)}</td>
                <td style={{ padding: 8 }}>{(r.createdAt || r.created_at) ? new Date(r.createdAt || r.created_at).toLocaleDateString() : '—'}</td>
                <td style={{ padding: 8 }}>{stLabel}</td>
                <td style={{ padding: 8, display: 'flex', gap: 6 }}>
                  {st === 'pending' ? (<>
                    <button className="btn" onClick={() => api.adminResendInvitation(companyId, r.id).then(load).catch((e) => setErr(errText(e, isAr)))}>{L('إعادة إرسال', 'Resend')}</button>
                    <button className="btn" onClick={() => api.adminRevokeInvitation(companyId, r.id).then(load).catch((e) => setErr(errText(e, isAr)))}>{L('إلغاء', 'Revoke')}</button>
                  </>) : null}
                </td>
              </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}

function AdminSessionsTab({ companyId, isAr }) {
  const [rows, setRows] = useState(null);
  const [err, setErr] = useState('');
  const L = (ar, en) => (isAr ? ar : en);
  const load = () => api.adminSessions(companyId).then((r) => setRows(r.sessions || [])).catch((e) => setErr(errText(e, isAr)));
  useEffect(() => { load(); }, [companyId]);
  if (!rows) return err ? <Err msg={err} /> : <Loading isAr={isAr} />;
  return (
    <div>
      <Err msg={err} />
      {rows.length === 0 ? <p className="muted">{L('لا توجد جلسات نشطة.', 'No active sessions.')}</p> : (
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr className="muted" style={{ textAlign: isAr ? 'right' : 'left', fontSize: 12 }}>
              <th style={{ padding: 8 }}>{L('المستخدم', 'User')}</th>
              <th style={{ padding: 8 }}>{L('الجهاز', 'Device')}</th>
              <th style={{ padding: 8 }}>{L('آخر نشاط', 'Last seen')}</th>
              <th style={{ padding: 8 }}>{L('إجراء', 'Action')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => (
              <tr key={s.id} style={{ borderTop: '1px solid var(--border)' }}>
                <td style={{ padding: 8 }}>{s.fullName || s.email}<div className="muted" style={{ fontSize: 11, direction: 'ltr' }}>{s.email}</div></td>
                <td style={{ padding: 8 }}>{s.label || s.device || '—'}<div className="muted" style={{ fontSize: 11, direction: 'ltr' }}>{s.ip || ''}</div></td>
                <td style={{ padding: 8 }}>{s.lastSeenAt ? new Date(s.lastSeenAt).toLocaleString() : '—'}</td>
                <td style={{ padding: 8 }}>
                  <button className="btn" disabled={!s.revocable}
                    onClick={() => api.adminRevokeSession(companyId, s.id).then(load).catch((e) => setErr(errText(e, isAr)))}>
                    {L('إنهاء', 'Revoke')}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function AuditTab({ companyId, isAr }) {
  const [rows, setRows] = useState(null);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [err, setErr] = useState('');
  const LIMIT = 40;
  const L = (ar, en) => (isAr ? ar : en);
  useEffect(() => {
    api.adminAudit(companyId, { limit: LIMIT, offset })
      .then((r) => { setRows(r.audit || r.rows || []); setTotal(r.total || 0); })
      .catch((e) => setErr(errText(e, isAr)));
  }, [companyId, offset]);
  if (!rows) return err ? <Err msg={err} /> : <Loading isAr={isAr} />;
  return (
    <div>
      <Err msg={err} />
      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
        <tbody>
          {rows.map((a) => (
            <tr key={a.id} style={{ borderTop: '1px solid var(--border)' }}>
              <td style={{ padding: 8, fontFamily: 'monospace', fontSize: 12 }}>{a.action}</td>
              <td style={{ padding: 8 }}>{a.actorName || a.actorEmail || '—'}</td>
              <td style={{ padding: 8, direction: 'ltr', fontSize: 12 }}>{a.at ? new Date(a.at).toLocaleString() : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 12 }}>
        <button className="btn" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - LIMIT))}>{L('السابق', 'Previous')}</button>
        <span className="muted">{offset + 1}–{Math.min(offset + LIMIT, total)} / {total}</span>
        <button className="btn" disabled={offset + LIMIT >= total} onClick={() => setOffset(offset + LIMIT)}>{L('التالي', 'Next')}</button>
      </div>
    </div>
  );
}

/* ------------------------------ mail settings ----------------------------- */

export function MailTab({ companyId, isAr }) {
  const [cfg, setCfg] = useState(null);
  const [err, setErr] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState('');
  const [testTo, setTestTo] = useState('');
  const L = (ar, en) => (isAr ? ar : en);
  useEffect(() => {
    api.mail(companyId).then((r) => setCfg(r.mail || r.settings || r)).catch((e) => setErr(errText(e, isAr)));
  }, [companyId]);
  const set = (k, v) => setCfg((c) => ({ ...(c || {}), [k]: v }));
  if (!cfg) return err ? <Err msg={err} /> : <Loading isAr={isAr} />;
  const save = async () => {
    setBusy('save'); setErr(''); setNote('');
    try {
      const body = { ...cfg };
      if (body.password === '********' || body.password === '') delete body.password;
      delete body.passwordSet; delete body.updatedAt;
      const r = await api.saveMail(companyId, body);
      setCfg(r.mail || r.settings || r);
      setNote(L('تم حفظ إعدادات البريد.', 'Mail settings saved.'));
    } catch (e) { setErr(errText(e, isAr)); } finally { setBusy(''); }
  };
  const verify = async () => {
    setBusy('test'); setErr(''); setNote('');
    try {
      const r = await api.testMail(companyId);
      setNote(L('نجح الاتصال بخادم البريد.', 'SMTP connection succeeded.') + (r.detail ? ` — ${r.detail}` : ''));
    } catch (e) { setErr(errText(e, isAr)); } finally { setBusy(''); }
  };
  const sendTest = async () => {
    setBusy('send'); setErr(''); setNote('');
    try { await api.sendTestMail(companyId, testTo.trim()); setNote(L('أُرسلت رسالة اختبار.', 'Test message queued/sent.')); }
    catch (e) { setErr(errText(e, isAr)); } finally { setBusy(''); }
  };
  const F = ({ k, label, type = 'text', ltr = true }) => (
    <div className="field">
      <label>{label}</label>
      <input className="control" dir={ltr ? 'ltr' : undefined} type={type} value={cfg[k] ?? ''} onChange={(e) => set(k, e.target.value)} />
    </div>
  );
  return (
    <div>
      <Err msg={err} />
      {note && <p className="muted">{note}</p>}
      <div className="form-grid">
        <F k="host" label={L('المضيف', 'SMTP host')} />
        <F k="port" label={L('المنفذ', 'Port')} type="number" />
        <F k="user" label={L('المستخدم', 'Username')} />
        <F k="password" label={L('كلمة المرور', 'Password')} type="password" />
        <F k="fromName" label={L('اسم المرسل', 'From name')} />
        <F k="fromEmail" label={L('بريد المرسل', 'From email')} />
        <div className="field">
          <label>{L('التشفير', 'Encryption')}</label>
          <select className="control" value={cfg.secure ? 'tls' : 'none'} onChange={(e) => set('secure', e.target.value === 'tls')}>
            <option value="tls">TLS/SSL</option>
            <option value="none">{L('بدون', 'None')}</option>
          </select>
        </div>
      </div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 14 }}>
        <button className="btn btn-brand" onClick={save} disabled={busy === 'save'}>
          <Icon name="check" size={16} /> {L('حفظ', 'Save')}
        </button>
        <button className="btn" onClick={verify} disabled={busy === 'test'}>
          {busy === 'test' ? L('جارٍ الفحص…', 'Testing…') : L('فحص الاتصال', 'Test connection')}
        </button>
      </div>
      <div style={{ display: 'flex', gap: 8, marginTop: 14, flexWrap: 'wrap' }}>
        <input className="control" dir="ltr" style={{ flex: '1 1 220px' }} placeholder={L('بريد الاختبار', 'Send test to…')} value={testTo} onChange={(e) => setTestTo(e.target.value)} />
        <button className="btn" onClick={sendTest} disabled={busy === 'send' || !testTo.trim()}>{L('إرسال تجربة', 'Send test message')}</button>
      </div>
      {cfg.passwordSet ? <p className="muted" style={{ marginTop: 10 }}>{L('كلمة مرور البريد محفوظة بأمان.', 'A mail password is stored securely.')}</p> : null}
    </div>
  );
}

/* ------------------------------- preferences ------------------------------ */

export function PrefsTab({ isAr }) {
  const [prefs, setPrefs] = useState(null);
  const [err, setErr] = useState('');
  const [saved, setSaved] = useState(false);
  const L = (ar, en) => (isAr ? ar : en);
  useEffect(() => {
    api.preferences()
      .then((r) => setPrefs({ ...PREF_DEFAULTS, ...((r && r.preferences) || r || {}) }))
      .catch((e) => setErr(errText(e, isAr)));
  }, []);
  if (!prefs) return err ? <Err msg={err} /> : <Loading isAr={isAr} />;
  const set = (k, v) => { setSaved(false); setPrefs((p) => ({ ...p, [k]: v })); };
  return (
    <div>
      <Err msg={err} />
      <div className="grid2" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(220px,1fr))', gap: 12 }}>
        <label style={{ display: 'block' }}>
          <span className="muted">{L('اللغة', 'Language')}</span>
          <select className="input" value={prefs.locale || 'ar'} onChange={(e) => set('locale', e.target.value)}>
            <option value="ar">{L('العربية', 'Arabic')}</option>
            <option value="en">{L('الإنجليزية', 'English')}</option>
          </select>
        </label>
        <label style={{ display: 'block' }}>
          <span className="muted">{L('المظهر', 'Theme')}</span>
          <select className="input" value={prefs.theme || 'system'} onChange={(e) => set('theme', e.target.value)}>
            <option value="system">{L('حسب النظام', 'System')}</option>
            <option value="light">{L('فاتح', 'Light')}</option>
            <option value="dark">{L('داكن', 'Dark')}</option>
          </select>
        </label>
        <label style={{ display: 'block' }}>
          <span className="muted">{L('كثافة العرض', 'Density')}</span>
          <select className="input" value={prefs.density || 'comfortable'} onChange={(e) => set('density', e.target.value)}>
            <option value="comfortable">{L('مريحة', 'Comfortable')}</option>
            <option value="compact">{L('مضغوطة', 'Compact')}</option>
          </select>
        </label>
      </div>
      {[['notification_email', L('إشعارات بالبريد الإلكتروني', 'Email notifications')],
        ['notification_bell', L('تنبيهات داخل التطبيق', 'In-app bell notifications')]].map(([k, label]) => (
        <label key={k} style={{ display: 'flex', gap: 10, alignItems: 'center', padding: '10px 0' }}>
          <input type="checkbox" checked={!!prefs[k]} onChange={() => set(k, !prefs[k])} />
          <span>{label}</span>
        </label>
      ))}
      <button className="btn btn-brand" style={{ marginTop: 12 }} onClick={() => {
        api.savePreferences(prefs).then((r) => {
          setSaved(true);
          if (r && r.preferences) setPrefs({ ...PREF_DEFAULTS, ...r.preferences });
          toast(L('تم الحفظ', 'Saved'));
        }).catch((e) => setErr(errText(e, isAr)));
      }}>
        <Icon name="check" size={16} /> {saved ? L('محفوظ', 'Saved') : L('حفظ', 'Save')}
      </button>
    </div>
  );
}

/* ------------------------------ own sessions ------------------------------ */

export function MySessionsTab({ isAr }) {
  const [rows, setRows] = useState(null);
  const [err, setErr] = useState('');
  const L = (ar, en) => (isAr ? ar : en);
  const load = () => api.mySessions().then((r) => setRows(r.sessions || [])).catch((e) => setErr(errText(e, isAr)));
  useEffect(() => { load(); }, []);
  if (!rows) return err ? <Err msg={err} /> : <Loading isAr={isAr} />;
  return (
    <div>
      <Err msg={err} />
      {rows.map((s) => (
        <div key={s.id} style={{ display: 'flex', justifyContent: 'space-between', gap: 10, padding: '8px 0', borderTop: '1px solid var(--border)' }}>
          <div>
            <div>{s.label || s.device || '—'}{s.current ? ' · ' + L('هذه الجلسة', 'this session') : ''}</div>
            <div className="muted" style={{ fontSize: 11, direction: 'ltr' }}>{s.ip || ''} · {s.lastSeenAt ? new Date(s.lastSeenAt).toLocaleString() : ''}</div>
          </div>
          {!s.current && <button className="btn" onClick={() => api.revokeMySession(s.id).then(load).catch((e) => setErr(errText(e, isAr)))}>{L('إنهاء', 'Revoke')}</button>}
        </div>
      ))}
      <button className="btn" style={{ marginTop: 12 }} onClick={() => api.revokeOtherSessions().then(load).catch((e) => setErr(errText(e, isAr)))}>
        {L('إنهاء كل الجلسات الأخرى', 'Revoke all other sessions')}
      </button>
    </div>
  );
}

/* --------------------------- account deactivation -------------------------- */

export function DangerTab({ isAr, onDeactivated }) {
  const [pw, setPw] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const L = (ar, en) => (isAr ? ar : en);
  const deactivate = async () => {
    setBusy(true); setErr('');
    try {
      await api.deactivateAccount(pw);
      toast(L('تم إيقاف الحساب.', 'Account deactivated.'));
      if (onDeactivated) onDeactivated();
    } catch (e) { setErr(errText(e, isAr)); } finally { setBusy(false); }
  };
  return (
    <div>
      <Err msg={err} />
      <p className="muted" style={{ marginBottom: 12 }}>
        {L('إيقاف الحساب يمنع تسجيل الدخول ويحفظ كل السجلات المالية والتدقيق. يمكن للمدير إعادة تنشيطه.',
          'Deactivation blocks sign-in and preserves all financial and audit history. An administrator can reactivate the account.')}
      </p>
      <div className="field" style={{ maxWidth: 320 }}>
        <label>{L('كلمة المرور للتأكيد', 'Confirm with your password')}</label>
        <input className="control" type="password" dir="ltr" value={pw} onChange={(e) => setPw(e.target.value)} />
      </div>
      <label style={{ display: 'flex', gap: 8, alignItems: 'center', margin: '10px 0' }}>
        <input type="checkbox" checked={confirm} onChange={() => setConfirm(!confirm)} />
        <span>{L('أفهم أن حسابي سيُوقَف.', 'I understand my account will be deactivated.')}</span>
      </label>
      <button className="btn" style={{ borderColor: 'var(--danger, #b42318)', color: 'var(--danger, #b42318)' }}
        disabled={busy || !confirm || !pw} onClick={deactivate}>
        {busy ? L('جارٍ الإيقاف…', 'Deactivating…') : L('إيقاف الحساب', 'Deactivate account')}
      </button>
    </div>
  );
}
