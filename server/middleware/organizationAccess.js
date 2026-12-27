const pool = require('../db');

const administers = (user, organizationId) =>
  user.role === 'organization_admin' && user.organization_id === Number(organizationId);

// Use after authRequired, on routes where :id is the organization.
function requireOwnOrganization(req, res, next) {
  if (administers(req.user, req.params.id)) return next();
  return res.status(403).json({ error: 'Only administrators of this organization can do this' });
}

async function requireOrganizationMember(req, res, next) {
  if (administers(req.user, req.params.id)) return next();
  const { rowCount } = await pool.query(
    `SELECT 1 FROM organization_members
     WHERE organization_id = $1 AND user_id = $2 AND disabled = FALSE`,
    [req.params.id, req.user.id]
  );
  if (rowCount) return next();
  return res.status(403).json({ error: 'Only members of this organization can see this' });
}

module.exports = { requireOrganizationMember, requireOwnOrganization };
