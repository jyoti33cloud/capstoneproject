const router = require('../lib/router')();
const pool = require('../db');
const { authRequired, isAuthorizedAdmin: isAdmin } = require('../middleware/auth');
const {
  auditColumns,
  pageOf,
  protectAdministrators,
  refuseSelf,
  requireDocumentAdmin,
  requireTherapistVerifier,
  requireUserManager
} = require('../middleware/adminPermissions');

// ============ USER MANAGEMENT ============

// GET /api/admin/users - List all users with filters
router.get('/users', authRequired, isAdmin, requireUserManager, async (req, res) => {
  const { role } = req.query;
  const { limit, offset } = pageOf(req.query);
  try {
    let query = 'SELECT id, name, email, role, created_at FROM users';
    let params = [];

    if (role) {
      query += ' WHERE role = $1';
      params.push(role);
      query += ` LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
      params.push(limit, offset);
    } else {
      query += ` LIMIT $1 OFFSET $2`;
      params = [limit, offset];
    }

    const { rows } = await pool.query(query, params);
    const countResult = await pool.query('SELECT COUNT(*) as total FROM users');

    res.json({ users: rows, total: countResult.rows[0].total });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch users' });
  }
});

// PUT /api/admin/users/:id/suspend - Suspend user account
router.put('/users/:id/suspend', authRequired, isAdmin, requireUserManager, refuseSelf, protectAdministrators(), async (req, res) => {
  const { reason } = req.body;
  try {
    const { rowCount } = await pool.query(
      'UPDATE users SET deactivated_at = COALESCE(deactivated_at, NOW()) WHERE id = $1',
      [req.params.id]
    );
    if (!rowCount) return res.status(404).json({ error: 'User not found' });

    await pool.query(
      `INSERT INTO audit_logs (admin_id, action, entity_type, entity_id, changes)
       VALUES ($1, $2, $3, $4, $5)`,
      [req.user.id, 'SUSPEND_USER', 'users', req.params.id, JSON.stringify({ reason })]
    );

    res.json({ message: 'User suspended', user_id: req.params.id });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to suspend user' });
  }
});

// PUT /api/admin/users/:id/ban - Ban user permanently
router.put('/users/:id/ban', authRequired, isAdmin, requireUserManager, refuseSelf, protectAdministrators(), async (req, res) => {
  const { reason } = req.body;
  try {
    const { rowCount } = await pool.query(
      'UPDATE users SET banned = TRUE, ban_reason = $1, banned_by = $2, banned_at = NOW() WHERE id = $3',
      [reason || 'Admin ban', req.user.id, req.params.id]
    );
    if (!rowCount) return res.status(404).json({ error: 'User not found' });

    await pool.query(
      `INSERT INTO audit_logs (admin_id, action, entity_type, entity_id, changes)
       VALUES ($1, $2, $3, $4, $5)`,
      [req.user.id, 'BAN_USER', 'users', req.params.id, JSON.stringify({ reason })]
    );

    res.json({ message: 'User banned', user_id: req.params.id });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to ban user' });
  }
});

// ============ THERAPIST VERIFICATION ============

// GET /api/admin/therapist-verification - List pending therapist verifications
router.get('/therapist-verification', authRequired, isAdmin, requireTherapistVerifier, async (req, res) => {
  const { status = 'pending', limit = 20, offset = 0 } = req.query;
  try {
    const { rows } = await pool.query(
      `SELECT tp.*, u.name, u.email, u.avatar_url
       FROM therapist_profiles tp
       JOIN users u ON tp.user_id = u.id
       WHERE tp.verification_status = $1
       ORDER BY tp.created_at ASC
       LIMIT $2 OFFSET $3`,
      [status, limit, offset]
    );
    res.json({ therapists: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch therapists' });
  }
});

// GET /api/admin/therapists/:id/documents - Get therapist documents
router.get('/therapists/:id/documents', authRequired, isAdmin, requireDocumentAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, user_id, document_type, status, admin_notes, created_at, reviewed_at, reviewed_by,
              original_filename, mime_type, size_bytes, document_url IS NOT NULL AS is_external
       FROM verification_documents WHERE user_id = $1 ORDER BY created_at DESC`,
      [req.params.id]
    );
    res.json({ documents: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch documents' });
  }
});

// PUT /api/admin/therapist-verification/:id/approve
router.put('/therapist-verification/:id/approve', authRequired, isAdmin, requireTherapistVerifier, async (req, res) => {
  const approvalNotes = req.body?.approval_notes || null;
  // What the administrator was looking at, so that nothing added meanwhile is approved unseen.
  const { qualification_id: seenId, specializations, years_experience: years } = req.body?.seen || {};
  try {
    // A therapist who has not saved "My Profile" has no profile row yet.
    await pool.query(
      `INSERT INTO therapist_profiles (user_id) SELECT id FROM users WHERE id = $1 AND role = 'therapist'
       ON CONFLICT (user_id) DO NOTHING`, [req.params.id]);
    // Clear any earlier rejection or revocation; audit_logs keeps that history.
    const { rows } = await pool.query(
      `UPDATE therapist_profiles
       SET verification_status = $1, is_verified = TRUE,
           approval_notes = $2, verified_at = NOW(),
           rejection_reason = NULL, rejected_at = NULL,
           revocation_reason = NULL, revoked_at = NULL,
           updated_at = NOW()
       WHERE user_id = $3 AND ($4::boolean IS NOT TRUE OR (
         COALESCE(specializations, '') = COALESCE($5, '') AND years_experience IS NOT DISTINCT FROM $6
         AND NOT EXISTS (SELECT 1 FROM therapist_qualifications q WHERE q.user_id = $3 AND q.id > $7)))
       RETURNING *`,
      ['approved', approvalNotes, req.params.id, Boolean(req.body?.seen), specializations ?? null, Number(years) || 0, Number(seenId) || 0]
    );

    if (!rows.length) {
      const { rowCount } = await pool.query('SELECT 1 FROM therapist_profiles WHERE user_id = $1', [req.params.id]);
      if (rowCount) return res.status(409).json({ error: 'The therapist has just changed their profile. Please look at it again.' });
      return res.status(404).json({ error: 'Therapist profile not found' });
    }

    await pool.query(
      `INSERT INTO audit_logs (admin_id, action, entity_type, entity_id, changes)
       VALUES ($1, $2, $3, $4, $5)`,
      [req.user.id, 'APPROVE_THERAPIST', 'therapist_profiles', req.params.id, JSON.stringify({ approval_notes: approvalNotes })]
    );

    res.json({ therapist: rows[0], message: 'Therapist approved' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to approve therapist' });
  }
});

// PUT /api/admin/therapist-verification/:id/reject
router.put('/therapist-verification/:id/reject', authRequired, isAdmin, requireTherapistVerifier, async (req, res) => {
  // The admin screens send either `rejection_reason` or `reason`.
  const reason = req.body?.rejection_reason || req.body?.reason || null;
  try {
    const { rows } = await pool.query(
      `UPDATE therapist_profiles
       SET verification_status = $1, is_verified = FALSE,
           rejection_reason = $2, rejected_at = NOW(), updated_at = NOW()
       WHERE user_id = $3
       RETURNING *`,
      ['rejected', reason, req.params.id]
    );

    if (!rows.length) {
      return res.status(404).json({ error: 'Therapist profile not found' });
    }

    await pool.query(
      `INSERT INTO audit_logs (admin_id, action, entity_type, entity_id, changes)
       VALUES ($1, $2, $3, $4, $5)`,
      [req.user.id, 'REJECT_THERAPIST', 'therapist_profiles', req.params.id, JSON.stringify({ reason })]
    );

    res.json({ therapist: rows[0], message: 'Therapist rejected' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to reject therapist' });
  }
});

// ============ ORGANIZATION VERIFICATION ============

// GET /api/admin/org-verification - List pending organization verifications
router.get('/org-verification', authRequired, isAdmin, async (req, res) => {
  const { status = 'pending', limit = 20, offset = 0 } = req.query;
  try {
    const { rows } = await pool.query(
      `SELECT od.*, o.name, o.type
       FROM organization_details od
       JOIN organizations o ON od.organization_id = o.id
       WHERE od.verification_status = $1
       ORDER BY od.created_at ASC
       LIMIT $2 OFFSET $3`,
      [status, limit, offset]
    );
    res.json({ organizations: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch organizations' });
  }
});

// PUT /api/admin/org-verification/:id/approve
router.put('/org-verification/:id/approve', authRequired, isAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `UPDATE organization_details SET verification_status = $1, is_verified = true, updated_at = NOW()
       WHERE organization_id = $2
       RETURNING *`,
      ['approved', req.params.id]
    );

    if (rows.length) {
      await pool.query(
        `INSERT INTO audit_logs (admin_id, action, entity_type, entity_id)
         VALUES ($1, $2, $3, $4)`,
        [req.user.id, 'APPROVE_ORG', 'organization_details', req.params.id]
      );
    }

    res.json({ organization: rows[0], message: 'Organization approved' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to approve organization' });
  }
});

// ============ CONTENT MODERATION ============

// GET /api/admin/reported-content - List reported posts/comments
router.get('/reported-content', authRequired, isAdmin, async (req, res) => {
  const { status = 'pending', limit = 20, offset = 0 } = req.query;
  try {
    const { rows } = await pool.query(
      `SELECT cr.*, u.name as reporter_name
       FROM community_reports cr
       JOIN users u ON cr.reported_by = u.id
       WHERE cr.status = $1
       ORDER BY cr.created_at DESC
       LIMIT $2 OFFSET $3`,
      [status, limit, offset]
    );
    res.json({ reports: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch reports' });
  }
});

// DELETE /api/admin/posts/:id - Delete post
router.delete('/posts/:id', authRequired, isAdmin, async (req, res) => {
  const { reason } = req.body;
  try {
    const { rows } = await pool.query(
      `DELETE FROM posts WHERE id = $1 RETURNING id`,
      [req.params.id]
    );

    if (rows.length) {
      await pool.query(
        `INSERT INTO audit_logs (admin_id, action, entity_type, entity_id, changes)
         VALUES ($1, $2, $3, $4, $5)`,
        [req.user.id, 'DELETE_POST', 'posts', req.params.id, JSON.stringify({ reason })]
      );
    }

    res.json({ message: 'Post deleted' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete post' });
  }
});

// ============ DASHBOARD ============

// GET /api/admin/dashboard - Admin dashboard statistics
router.get('/dashboard', authRequired, isAdmin, async (req, res) => {
  try {
    const stats = await Promise.all([
      pool.query('SELECT COUNT(*) as count FROM users'),
      pool.query('SELECT COUNT(*) as count FROM users WHERE role = $1', ['therapist']),
      pool.query('SELECT COUNT(*) as count FROM organizations'),
      pool.query('SELECT COUNT(*) as count FROM appointment_slots'),
      pool.query('SELECT COUNT(*) as count FROM posts WHERE created_at >= NOW() - INTERVAL \'30 days\'')
    ]);

    res.json({
      dashboard: {
        total_users: stats[0].rows[0].count,
        total_therapists: stats[1].rows[0].count,
        total_organizations: stats[2].rows[0].count,
        total_appointments: stats[3].rows[0].count,
        recent_posts: stats[4].rows[0].count
      }
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch dashboard' });
  }
});

// ============ AUDIT LOGS ============

// GET /api/admin/audit-logs
router.get('/audit-logs', authRequired, isAdmin, async (req, res) => {
  const { limit, offset } = pageOf(req.query, 50);
  try {
    const { rows } = await pool.query(
      `SELECT ${await auditColumns(req.user)}, u.name as admin_name
       FROM audit_logs al
       LEFT JOIN users u ON al.admin_id = u.id
       ORDER BY al.created_at DESC
       LIMIT $1 OFFSET $2`,
      [limit, offset]
    );
    res.json({ logs: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch audit logs' });
  }
});

module.exports = router;
