const pool = require('../db');

// An organization can only invite people. Nobody's account, role or organization
// changes until they accept while logged in with the invited email address.
async function inviteToOrganization({ organizationId, email, position, invitedBy }) {
  const address = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address) || address.length > 160) {
    return { status: 400, body: { error: 'A valid email address is required' } };
  }
  if (position != null && (typeof position !== 'string' || position.length > 100)) {
    return { status: 400, body: { error: 'Position must be text of up to 100 characters' } };
  }
  if (!organizationId) {
    return { status: 400, body: { error: 'User not associated with an organization' } };
  }

  const member = await pool.query(
    `SELECT 1 FROM organization_members om JOIN users u ON u.id = om.user_id
     WHERE om.organization_id = $1 AND LOWER(u.email) = $2`,
    [organizationId, address]
  );
  if (member.rowCount) {
    return { status: 409, body: { error: 'This person is already in your organization' } };
  }

  const { rows } = await pool.query(
    `INSERT INTO organization_invitations (organization_id, email, position, invited_by)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (organization_id, email) DO UPDATE
       SET position = EXCLUDED.position, invited_by = EXCLUDED.invited_by, created_at = NOW()
     RETURNING id, email, position, created_at`,
    [organizationId, address, position?.trim() || null, invitedBy]
  );
  // The same reply whether or not the address has an account.
  return {
    status: 201,
    body: {
      invitation: rows[0],
      message: `Invitation saved. Ask ${address} to log in to Asha, or register, with this email address to accept it.`
    }
  };
}

module.exports = { inviteToOrganization };
