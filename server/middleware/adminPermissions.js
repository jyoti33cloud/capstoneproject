const pool = require('../db');

async function getAdminAccess(user) {
  const { rows } = await pool.query(
    `SELECT u.banned OR u.deactivated_at IS NOT NULL AS disabled, u.role = 'admin' OR COALESCE(a.role = 'super_admin', FALSE) AS is_main_admin,
            COALESCE(a.permissions->>'therapist_verify' = 'true', FALSE) AS can_verify_therapists,
            COALESCE(a.permissions->>'user_manage' = 'true', FALSE) AS can_manage_users,
            COALESCE(a.permissions->>'content_moderate' = 'true', FALSE) AS can_moderate
     FROM users u LEFT JOIN admin_users a ON a.user_id = u.id
     WHERE u.id = $1`,
    [user.id]
  );
  const access = rows[0];
  const isMainAdmin = Boolean(access && !access.disabled && access.is_main_admin);
  const allows = (permission) => isMainAdmin || Boolean(access && !access.disabled && access[permission]);
  return {
    isMainAdmin,
    canViewDocuments: allows('can_verify_therapists'),
    canManageUsers: allows('can_manage_users'),
    canModerate: allows('can_moderate')
  };
}

function requireAccess(check, message) {
  return async (req, res, next) => {
    try {
      if (check(await getAdminAccess(req.user))) return next();
      return res.status(403).json({ error: message });
    } catch (error) {
      console.error('Admin permission check failed:', error.message);
      return res.status(500).json({ error: 'Unable to verify admin access' });
    }
  };
}

// Use after authRequired. Both check the database on every request.
const requireMainAdmin = requireAccess((a) => a.isMainAdmin, 'Only a main administrator can do this');
const requireDocumentAdmin = requireAccess(
  (a) => a.canViewDocuments,
  'You do not have permission to view verification documents'
);

const requireTherapistVerifier = requireAccess(
  (a) => a.canViewDocuments,
  'You do not have permission to verify therapists'
);

// For routes that show users' email addresses or change their accounts.
const requireUserManager = requireAccess((a) => a.canManageUsers, 'You do not have permission to manage users');

// For lists of posts and comments with their authors' email addresses.
const requireContentModerator = requireAccess((a) => a.canModerate, 'You do not have permission to moderate content');

// For routes that change the account in :id. Accounts of administrators, including
// moderators, can only be changed by a main administrator.
function protectAdministrators({ allowSelf = false } = {}) {
  return async (req, res, next) => {
    if (allowSelf && Number(req.params.id) === req.user.id) return next();
    try {
      const { rowCount } = await pool.query(
        `SELECT 1 FROM users u LEFT JOIN admin_users a ON a.user_id = u.id
         WHERE u.id = $1 AND (u.role = 'admin' OR a.user_id IS NOT NULL)`,
        [req.params.id]
      );
      if (!rowCount || (await getAdminAccess(req.user)).isMainAdmin) return next();
      return res.status(403).json({ error: 'Only a main administrator can change an administrator account' });
    } catch (error) {
      console.error('Administrator protection check failed:', error.message);
      return res.status(500).json({ error: 'Unable to verify admin access' });
    }
  };
}

// Prevents administrators from locking themselves out.
function refuseSelf(req, res, next) {
  if (Number(req.params.id) !== req.user.id) return next();
  return res.status(400).json({ error: 'You cannot disable your own account' });
}

// Columns of audit_logs al. The details can include names and email addresses.
async function auditColumns(user) {
  return (await getAdminAccess(user)).isMainAdmin
    ? 'al.*'
    : 'al.id, al.admin_id, al.action, al.entity_type, al.entity_id, al.created_at';
}

// Lists of people come in pages, so that one request cannot copy them all.
function pageOf({ limit, offset }, defaultLimit = 20) {
  const whole = (value, fallback) => (/^\d{1,9}$/.test(value) ? Number(value) : fallback);
  return { limit: Math.min(whole(limit, defaultLimit), 100), offset: whole(offset, 0) };
}

module.exports = {
  auditColumns,
  getAdminAccess,
  pageOf,
  protectAdministrators,
  refuseSelf,
  requireContentModerator,
  requireDocumentAdmin,
  requireMainAdmin,
  requireTherapistVerifier,
  requireUserManager
};
