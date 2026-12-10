/**
 * Role → permission matrix. Enforced on the server for every mutation; the UI
 * only mirrors it so a user never sees a button that would be rejected.
 */
export const PERMISSIONS = [
  'company.read', 'company.update', 'company.delete',
  'member.read', 'member.invite', 'member.role.update', 'member.remove',
  'record.read', 'record.write', 'record.delete',
  'record.import', 'record.export',
  'report.read',
  'audit.read',
  'backup.read', 'backup.create', 'backup.restore', 'backup.delete',
];

export const ROLE_PERMISSIONS = {
  owner: new Set(PERMISSIONS),
  admin: new Set([
    'company.read', 'company.update',
    'member.read', 'member.invite', 'member.role.update', 'member.remove',
    'record.read', 'record.write', 'record.delete', 'record.import', 'record.export',
    'report.read', 'audit.read',
    'backup.read', 'backup.create',
  ]),
  accountant: new Set([
    'company.read', 'member.read',
    'record.read', 'record.write', 'record.delete', 'record.import', 'record.export',
    'report.read',
  ]),
  viewer: new Set(['company.read', 'member.read', 'record.read', 'report.read', 'record.export']),
};

export const can = (role, permission) => Boolean(role && ROLE_PERMISSIONS[role]?.has(permission));

export const ROLE_LABELS = {
  owner: { ar: 'مالك', en: 'Owner' },
  admin: { ar: 'مدير', en: 'Admin' },
  accountant: { ar: 'محاسب', en: 'Accountant' },
  viewer: { ar: 'مشاهد', en: 'Viewer' },
};

export function requirePermission(permission) {
  return (req, res, next) => {
    if (!can(req.auth?.role, permission)) {
      return res.status(403).json({
        error: { code: 'forbidden', message: 'You do not have permission for this action.', messageAr: 'لا تملك صلاحية لهذا الإجراء.' },
      });
    }
    next();
  };
}
