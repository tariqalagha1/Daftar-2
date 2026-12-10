import { useCallback, useEffect, useState } from 'react';
import { toast, refresh } from '../store.js';
import { api } from '../api.js';
import Icon from '../icons.jsx';

/* Data protection tab (M01-03).

   The snapshot engine is the one certified with the desktop build: it copies a
   whole SQLite file, so a snapshot always covers every business on the
   installation, not only the one shown here. The UI says that out loud, because
   an owner who restores a snapshot must know it rewinds everybody. */

const fmtBytes = (n) => {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / (1024 * 1024)).toFixed(2)} MB`;
};

const fmtWhen = (iso, isAr) => {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(isAr ? 'ar-SA' : 'en-GB', {
    year: 'numeric', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit',
  });
};

export default function BackupTab({ companyId, isAr, onRestored }) {
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [note, setNote] = useState('');
  const [restoreFor, setRestoreFor] = useState(null);
  const [restorePw, setRestorePw] = useState('');
  const [confirmText, setConfirmText] = useState('');
  const [sched, setSched] = useState({ enabled: 0, interval_hours: 24, keep: 5 });

  const load = useCallback(async () => {
    if (!companyId) return;
    setErr('');
    try {
      const res = await api.backups(companyId);
      setData(res);
      if (res.schedule) {
        setSched({
          enabled: res.schedule.enabled ? 1 : 0,
          interval_hours: res.schedule.interval_hours ?? 24,
          keep: res.schedule.keep ?? 5,
        });
      }
    } catch (e) {
      setErr(e.text ? e.text(isAr ? 'ar' : 'en') : String(e.message || e));
    }
  }, [companyId, isAr]);

  useEffect(() => { load(); }, [load]);

  const perms = data?.permissions || { create: false, restore: false, delete: false };

  async function act(kind, fn, doneMsg) {
    setBusy(kind);
    setErr('');
    setNote('');
    try {
      const res = await fn();
      setNote(typeof doneMsg === 'function' ? doneMsg(res) : doneMsg);
      await load();
      return res;
    } catch (e) {
      setErr(e.text ? e.text(isAr ? 'ar' : 'en') : String(e.message || e));
      return null;
    } finally {
      setBusy('');
    }
  }

  const create = () => act('create', () => api.createBackup(companyId),
    isAr ? 'تم إنشاء نسخة احتياطية جديدة.' : 'A new snapshot was created.');

  const verify = (name) => act(`verify:${name}`, () => api.verifyBackup(companyId, name), (res) =>
    (res.ok
      ? (isAr ? 'النسخة سليمة وقابلة للاستعادة.' : 'The snapshot is intact and restorable.')
      : (isAr ? `النسخة تالفة: ${(res.problems || []).join('، ')}` : `The snapshot is damaged: ${(res.problems || []).join('; ')}`)));

  const remove = (name) => {
    const ok = window.confirm(isAr
      ? `حذف النسخة ${name}؟ لا يمكن التراجع.`
      : `Delete the snapshot ${name}? This cannot be undone.`);
    if (!ok) return;
    return act(`del:${name}`, () => api.deleteBackup(companyId, name),
      isAr ? 'تم حذف النسخة.' : 'The snapshot was deleted.');
  };

  const download = (name) => act(`dl:${name}`, () => api.downloadBackup(companyId, name),
    isAr ? 'تم تنزيل النسخة.' : 'The snapshot was downloaded.');

  const saveSchedule = () => act('sched', () => api.saveBackupSchedule(companyId, {
    enabled: Boolean(sched.enabled),
    interval_hours: Number(sched.interval_hours),
    keep: Number(sched.keep),
  }), isAr ? 'تم حفظ جدولة النسخ.' : 'The backup schedule was saved.');

  async function doRestore() {
    if (!restoreFor) return;
    if (confirmText !== 'RESTORE') {
      setErr(isAr ? 'اكتب RESTORE للتأكيد.' : 'Type RESTORE to confirm.');
      return;
    }
    const res = await act('restore', () => api.restoreBackup(companyId, { name: restoreFor, password: restorePw }),
      (r) => (isAr
        ? `تمت الاستعادة من ${r.restoredFrom}. نسخة أمان: ${r.safetySnapshot}.`
        : `Restored from ${r.restoredFrom}. Safety snapshot: ${r.safetySnapshot}.`));
    if (res) {
      setRestoreFor(null);
      setRestorePw('');
      setConfirmText('');
      toast(isAr ? 'تمت الاستعادة' : 'Restore complete');
      try { await refresh(); } catch { /* the session may have been rewound */ }
      if (onRestored) onRestored(res);
    }
  }

  if (!companyId) return <p className="hint">{isAr ? 'اختر منشأة أولاً.' : 'Select a business first.'}</p>;
  if (!data && !err) return <p className="hint">{isAr ? 'جارٍ التحميل…' : 'Loading…'}</p>;

  return (
    <div>
      <div className="row-actions" style={{ marginBottom: 12, justifyContent: 'space-between' }}>
        <div>
          <h3 style={{ margin: 0 }}>{isAr ? 'النسخ الاحتياطي والاستعادة' : 'Backup and restore'}</h3>
          <div className="hint">
            {isAr
              ? 'كل نسخة تغطي قاعدة بيانات التثبيت بالكامل (جميع المنشآت)، لا هذه المنشأة وحدها.'
              : 'Each snapshot covers the whole installation database (every business), not just this one.'}
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn btn-ghost" onClick={load} disabled={!!busy}>
            <Icon name="refresh" size={16} /> {isAr ? 'تحديث' : 'Refresh'}
          </button>
          <button className="btn btn-brand" onClick={create} disabled={!!busy || !perms.create}>
            <Icon name="plus" size={16} /> {busy === 'create' ? (isAr ? 'جارٍ الإنشاء…' : 'Creating…') : (isAr ? 'نسخة الآن' : 'Snapshot now')}
          </button>
        </div>
      </div>

      <div className="hint" dir="ltr" style={{ marginBottom: 12, fontSize: 12 }}>
        {data?.directory || ''}
        {data?.live?.bytes != null ? ` · live ${fmtBytes(data.live.bytes)}` : ''}
        {data?.engine ? ` · ${data.engine}` : ''}
      </div>

      {err && <p className="err-line" role="alert">{err}</p>}
      {note && <p className="hint" role="status">{note}</p>}

      <table className="table">
        <thead>
          <tr>
            <th>{isAr ? 'النسخة' : 'Snapshot'}</th>
            <th>{isAr ? 'التاريخ' : 'Created'}</th>
            <th>{isAr ? 'الحجم' : 'Size'}</th>
            <th>{isAr ? 'الحالة' : 'State'}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {(data?.backups || []).length === 0 && (
            <tr><td colSpan={5} className="hint">{isAr ? 'لا توجد نسخ بعد.' : 'No snapshots yet.'}</td></tr>
          )}
          {(data?.backups || []).map((b) => (
            <tr key={b.name}>
              <td dir="ltr" style={{ fontSize: 12 }}><bdi>{b.name}</bdi></td>
              <td><bdi>{fmtWhen(b.createdAt, isAr)}</bdi></td>
              <td dir="ltr">{fmtBytes(b.bytes)}</td>
              <td>
                {b.error
                  ? <span className="pill" style={{ color: '#b91c1c' }}>{isAr ? 'تالفة' : 'Damaged'}</span>
                  : <span className="pill" style={{ color: '#15803d' }}>{isAr ? 'سليمة' : 'Intact'}</span>}
                {b.reason ? <span className="hint" style={{ marginInlineStart: 6 }}> {b.reason}</span> : null}
              </td>
              <td style={{ whiteSpace: 'nowrap', textAlign: 'end' }}>
                <button className="btn btn-ghost btn-sm" onClick={() => verify(b.name)} disabled={!!busy}>
                  {busy === `verify:${b.name}` ? '…' : (isAr ? 'تحقق' : 'Verify')}
                </button>
                <button className="btn btn-ghost btn-sm" onClick={() => download(b.name)} disabled={!!busy}>
                  {isAr ? 'تنزيل' : 'Download'}
                </button>
                <button
                  className="btn btn-ghost btn-sm"
                  onClick={() => { setRestoreFor(b.name); setConfirmText(''); setRestorePw(''); setNote(''); setErr(''); }}
                  disabled={!!busy || !perms.restore || Boolean(b.error)}
                >
                  {isAr ? 'استعادة' : 'Restore'}
                </button>
                <button className="btn btn-ghost btn-sm" onClick={() => remove(b.name)} disabled={!!busy || !perms.delete}>
                  {isAr ? 'حذف' : 'Delete'}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      {restoreFor && (
        <div className="card-pad" style={{ border: '1px solid var(--border)', borderRadius: 10, marginTop: 16 }}>
          <h4 style={{ marginTop: 0 }}>{isAr ? 'تأكيد الاستعادة' : 'Confirm the restore'}</h4>
          <p className="hint">
            {isAr
              ? `سيتم استبدال قاعدة البيانات الحالية بالنسخة ${restoreFor}. تُؤخذ نسخة أمان تلقائياً قبل الاستبدال، وستحتاج إلى تسجيل الدخول من جديد.`
              : `The live database will be replaced by ${restoreFor}. A safety snapshot is taken first, and you will need to sign in again.`}
          </p>
          <div className="form-grid">
            <div className="field">
              <label htmlFor="bk-pw">{isAr ? 'كلمة مرورك' : 'Your password'}</label>
              <input
                id="bk-pw"
                className="control"
                type="password"
                autoComplete="current-password"
                value={restorePw}
                onChange={(e) => setRestorePw(e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="bk-confirm">{isAr ? 'اكتب RESTORE' : 'Type RESTORE'}</label>
              <input
                id="bk-confirm"
                className="control"
                dir="ltr"
                value={confirmText}
                onChange={(e) => setConfirmText(e.target.value)}
              />
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
            <button
              className="btn btn-danger"
              onClick={doRestore}
              disabled={busy === 'restore' || confirmText !== 'RESTORE' || !restorePw}
            >
              {busy === 'restore' ? (isAr ? 'جارٍ الاستعادة…' : 'Restoring…') : (isAr ? 'استعادة الآن' : 'Restore now')}
            </button>
            <button className="btn btn-ghost" onClick={() => setRestoreFor(null)} disabled={busy === 'restore'}>
              {isAr ? 'إلغاء' : 'Cancel'}
            </button>
          </div>
        </div>
      )}

      <div style={{ marginTop: 24 }}>
        <h4 style={{ marginBottom: 4 }}>{isAr ? 'الجدولة التلقائية' : 'Automatic schedule'}</h4>
        <div className="hint" style={{ marginBottom: 8 }}>
          {isAr
            ? 'تعمل على مستوى التثبيت: نسخة واحدة كل المدة المحددة، سواء كان التطبيق مفتوحاً لعدة منشآت. التغيير متاح للمالك فقط.'
            : 'Installation-wide: one snapshot per interval regardless of how many businesses are open. Only the owner can change this.'}
        </div>
        <div className="form-grid">
          <div className="field">
            <label htmlFor="bk-on">{isAr ? 'مُفعّلة' : 'Enabled'}</label>
            <select
              id="bk-on"
              className="control"
              value={String(sched.enabled)}
              onChange={(e) => setSched({ ...sched, enabled: Number(e.target.value) })}
              disabled={!perms.restore}
            >
              <option value="0">{isAr ? 'لا' : 'No'}</option>
              <option value="1">{isAr ? 'نعم' : 'Yes'}</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="bk-hours">{isAr ? 'كل (ساعة)' : 'Every (hours)'}</label>
            <input
              id="bk-hours"
              className="control"
              type="number"
              min="1"
              max="720"
              dir="ltr"
              value={sched.interval_hours}
              onChange={(e) => setSched({ ...sched, interval_hours: e.target.value })}
              disabled={!perms.restore}
            />
          </div>
          <div className="field">
            <label htmlFor="bk-keep">{isAr ? 'الاحتفاظ بعدد' : 'Keep'}</label>
            <input
              id="bk-keep"
              className="control"
              type="number"
              min="1"
              max="90"
              dir="ltr"
              value={sched.keep}
              onChange={(e) => setSched({ ...sched, keep: e.target.value })}
              disabled={!perms.restore}
            />
            <div className="hint">{isAr ? 'النسخ الأقدم من ذلك تُحذف تلقائياً.' : 'Older snapshots are pruned automatically.'}</div>
          </div>
          <div className="field">
            <label>{isAr ? 'آخر تشغيل' : 'Last run'}</label>
            <input
              className="control"
              readOnly
              value={data?.schedule?.last_run ? fmtWhen(data.schedule.last_run, isAr) : (isAr ? 'لم تُشغّل بعد' : 'Never')}
            />
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn btn-brand" onClick={saveSchedule} disabled={!!busy || !perms.restore}>
            <Icon name="check" size={16} /> {busy === 'sched' ? (isAr ? 'جارٍ الحفظ…' : 'Saving…') : (isAr ? 'حفظ الجدولة' : 'Save the schedule')}
          </button>
          <button
            className="btn btn-ghost"
            onClick={() => act('run', () => api.runBackupSchedule(companyId), isAr ? 'تم تنفيذ نسخة مجدولة الآن.' : 'A scheduled snapshot was taken now.')}
            disabled={!!busy || !perms.create}
          >
            <Icon name="refresh" size={16} /> {isAr ? 'تشغيل الآن' : 'Run now'}
          </button>
        </div>
        {!perms.restore && (
          <p className="hint" style={{ marginTop: 8 }}>
            {isAr ? 'الاستعادة وحذف النسخ والجدولة متاحة لمالك المنشأة فقط.' : 'Restore, delete and scheduling are owner-only.'}
          </p>
        )}
      </div>
    </div>
  );
}
