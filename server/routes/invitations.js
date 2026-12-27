const router = require('../lib/router')();
const pool = require('../db');
const { authRequired } = require('../middleware/auth');

// The address Supabase has confirmed for this login. The copy in users.email is
// not used, because it does not prove who is logged in.
function confirmedEmail(req) {
  const login = req.supabaseUser;
  return login?.email && login.email_confirmed_at ? login.email.toLowerCase() : null;
}

// GET /api/invitations - Invitations for the person logged in
router.get('/', authRequired, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT i.id, i.position, i.created_at, o.name AS organization_name, o.type AS organization_type,
            o.location AS organization_location
     FROM organization_invitations i JOIN organizations o ON o.id = i.organization_id
     WHERE i.email = $1 ORDER BY i.created_at DESC`,
    [confirmedEmail(req)]
  );
  res.json({ invitations: rows });
});

// POST /api/invitations/:id/accept - Join the organization as a therapist
router.post('/:id/accept', authRequired, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: users } = await client.query('SELECT role FROM users WHERE id = $1 FOR UPDATE', [req.user.id]);
    const { rows: invitations } = await client.query(
      `DELETE FROM organization_invitations WHERE id = $1 AND email = $2
       RETURNING organization_id, position`,
      [req.params.id, confirmedEmail(req)]
    );
    const invitation = invitations[0];
    if (!invitation) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Invitation not found' });
    }
    if (!['parent', 'therapist'].includes(users[0]?.role)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Administrator accounts cannot join an organization as staff' });
    }

    // A therapist belongs to one organization at a time.
    await client.query(
      'DELETE FROM organization_members WHERE user_id = $1 AND organization_id <> $2',
      [req.user.id, invitation.organization_id]
    );
    await client.query(
      `UPDATE users SET role = 'therapist', role_selected = TRUE, organization_id = $1 WHERE id = $2`,
      [invitation.organization_id, req.user.id]
    );
    await client.query(
      `INSERT INTO organization_members (organization_id, user_id, position) VALUES ($1, $2, $3)
       ON CONFLICT (organization_id, user_id) DO UPDATE SET position = EXCLUDED.position`,
      [invitation.organization_id, req.user.id, invitation.position]
    );
    await client.query('COMMIT');
    return res.json({ message: 'You have joined the organization' });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
});

// POST /api/invitations/:id/decline
router.post('/:id/decline', authRequired, async (req, res) => {
  const { rowCount } = await pool.query(
    'DELETE FROM organization_invitations WHERE id = $1 AND email = $2',
    [req.params.id, confirmedEmail(req)]
  );
  if (!rowCount) return res.status(404).json({ error: 'Invitation not found' });
  return res.json({ message: 'Invitation declined' });
});

module.exports = router;
