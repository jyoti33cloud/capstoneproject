const router = require('../lib/router')();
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

  if (organizationId && role === 'therapist') {
    return res.status(403).json({ error: 'You can only join an organization by accepting its invitation' });
  }

  // Chosen once. Repeating the same choice is harmless; a change needs an administrator.
  if (req.user.role_selected) {
    return req.user.role === role
      ? res.json({ user: req.user, message: `Role set to ${role}` })
      : res.status(403).json({ error: 'Your role is already set. Contact an Asha administrator to change it.' });
  }

  try {
    // Never keeps an earlier organization: the role would then grant access to it.
    const { rows } = await pool.query(
      `UPDATE users SET role = $1, role_selected = TRUE, organization_id = NULL
       WHERE id = $2 AND role_selected = FALSE AND role <> 'admin'
       RETURNING id, name, email, avatar_url, role, organization_id, role_selected`,
      [role, req.user.id]
    );

    if (!rows.length) {
      return res.status(403).json({ error: 'Your role is already set. Contact an Asha administrator to change it.' });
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
    res.status(500).json({ error: 'Failed to set role' });
  }
});

module.exports = router;
