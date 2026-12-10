import { useLang } from '../i18n.jsx';
import { useStoreVersion } from '../ui.jsx';
import { currentCompany } from '../store.js';
import { AdminPanel } from './AdminTeam.jsx';
import Icon from '../icons.jsx';

export default function Admin() {
  useStoreVersion();
  const { t, isAr } = useLang();
  const companyId = currentCompany();
  const L = (ar, en) => (isAr ? ar : en);
  return (
    <div>
      <div className="page-head">
        <div>
          <div className="crumbs">
            <a href="/Dashboard">{t('dashboard')}</a> / <b>{L('الإدارة', 'Administration')}</b>
          </div>
          <h1>{L('إدارة المنشأة', 'Company administration')}</h1>
          <p>{L('الأعضاء والدعوات والجلسات وسجل التدقيق — بصلاحيات المنشأة فقط.', 'Members, invitations, sessions and the audit log — scoped to this company only.')}</p>
        </div>
        <div className="page-actions">
          <a className="btn" href="/settings"><Icon name="settings" size={16} /> {t('openSettings')}</a>
        </div>
      </div>
      <div className="card">
        <div className="card-pad">
          <AdminPanel companyId={companyId} isAr={isAr} />
        </div>
      </div>
    </div>
  );
}
