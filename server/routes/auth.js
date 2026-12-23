const router = require('express').Router();
const pool = require('../db');
const { authRequired } = require('../middleware/auth');

// GET /api/auth/me
router.get('/me', authRequired, async (req, res) => {
  res.json({
    user: req.user,
    needsRoleSelection: req.user.role_selected !== true
  });
});

// POST /api/auth/select-role
router.post('/select-role', authRequired, async (req, res) => {
  const { role, organizationId } = req.body;

  // Administrator privileges cannot be assigned through self-service role selection.
  const validRoles = ['parent', 'therapist', 'organization_admin'];
  if (!role || !validRoles.includes(role)) {
    return res.status(400).json({ error: 'Invalid role selected' });
  }

  try {
    const uid = req.user.id;

    const updateQuery = role === 'therapist' && organizationId
      ? `UPDATE users SET role = $1, organization_id = $2, role_selected = TRUE
         WHERE id = $3
         RETURNING id, name, email, avatar_url, role, organization_id, role_selected`
      : `UPDATE users SET role = $1, role_selected = TRUE
         WHERE id = $2
         RETURNING id, name, email, avatar_url, role, organization_id, role_selected`;

    const params = role === 'therapist' && organizationId
      ? [role, organizationId, uid]
      : [role, uid];

    const { rows } = await pool.query(updateQuery, params);

    if (!rows.length) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.json({
      user: rows[0],
      message: `Role set to ${role}`
    });
  } catch (err) {
    if (err.code === '42703') {
      return res.status(409).json({
        error: 'Role-selection migration is required before this endpoint can be used'
      });
    }
    console.error('Role selection error:', err);
    res.status(500).json({ error: 'Failed to set role: ' + err.message });
  }
});

module.exports = router;
