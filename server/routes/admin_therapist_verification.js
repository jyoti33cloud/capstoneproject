const router = require('../lib/router')();
const pool = require('../db');
const { authRequired, isAuthorizedAdmin: isAdmin } = require('../middleware/auth');
const { getAdminAccess, requireDocumentAdmin, requireTherapistVerifier } = require('../middleware/adminPermissions');
const { IS_REVIEWED } = require('../lib/qualifications');
const { DOCUMENT_TYPES, getDocumentRequest } = require('../lib/documentRequests');
const {
  RETENTION_DAYS,
  StorageUnavailableError,
  applyRetention,
  createDocumentLink,
  removeDueFilesQuietly
} = require('../lib/documentStorage');

// Storage paths and links are left out: files are opened through the link route,
// which checks permission and records each access.
const DOCUMENTS_QUERY = `
  SELECT id, user_id, document_type, status, admin_notes, created_at, reviewed_at, reviewed_by,
         original_filename, mime_type, size_bytes, document_url IS NOT NULL AS is_external
  FROM verification_documents WHERE user_id = $1 ORDER BY created_at DESC`;

// CREATE - Add therapist manually
router.post('/add-manually', authRequired, isAdmin, requireTherapistVerifier, async (req, res) => {
  const { name, email, phone, specializations, years_experience, consultation_fee, bio, city } = req.body;

  if (!name || !email || !specializations) {
    return res.status(400).json({ error: 'Name, email, and specializations required' });
  }

  try {
    // Check if therapist already exists
    const exists = await pool.query('SELECT 1 FROM users WHERE LOWER(email) = LOWER($1)', [email]);
    if (exists.rowCount) {
      return res.status(409).json({ error: 'Email already registered' });
    }

    // Create user account
    const userRes = await pool.query(
      `INSERT INTO users (name, email, role, role_selected, city, avatar_url, created_at)
       VALUES ($1, $2, $3, TRUE, $4, $5, NOW())
       RETURNING id`,
      [name, email, 'therapist', city || null, null]
    );

    const userId = userRes.rows[0].id;

    // Create therapist profile
    await pool.query(
      `INSERT INTO therapist_profiles (user_id, bio, years_experience, consultation_fee, verification_status, specializations, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW())`,
      [userId, bio || null, years_experience || 0, consultation_fee || 0, 'pending', specializations]
    );

    // Log action
    await pool.query(
      `INSERT INTO audit_logs (admin_id, action, entity_type, entity_id)
       VALUES ($1, $2, $3, $4)`,
      [req.user.id, 'ADD_THERAPIST_MANUALLY', 'therapists', userId]
    );

    res.status(201).json({
      therapist: { id: userId, name, email, specializations },
      message: 'Therapist added as pending. Send their login invitation from User Management.'
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to add therapist' });
  }
});

// READ - Get all therapist applications with filters
router.get('/applications', authRequired, isAdmin, requireTherapistVerifier, async (req, res) => {
  const { limit = 20, offset = 0, status = 'pending', search } = req.query;

  try {
    let query = `
      SELECT u.id, u.name, u.email, u.city, tp.years_experience, tp.consultation_fee,
             tp.verification_status, tp.bio, tp.specializations, tp.created_at,
             (SELECT COUNT(*) FROM verification_documents WHERE user_id = u.id) as document_count,
             (SELECT COUNT(*)::int FROM therapist_qualifications q
              WHERE q.user_id = u.id AND tp.is_verified AND NOT ${IS_REVIEWED}) as new_qualification_count,
             CASE WHEN tp.verification_status = 'pending_documents'
                  THEN COALESCE(cardinality(tp.requested_documents), 0) ELSE 0
             END AS requested_document_count,
             CASE WHEN tp.verification_status = 'pending_documents' THEN (
               SELECT COUNT(DISTINCT vd.document_type)::int FROM verification_documents vd
               WHERE vd.user_id = u.id AND vd.status <> 'rejected'
                 AND vd.created_at >= tp.documents_requested_at
                 AND vd.document_type = ANY(tp.requested_documents)
             ) ELSE 0 END AS submitted_document_count
      FROM users u
      LEFT JOIN therapist_profiles tp ON u.id = tp.user_id
      WHERE u.role = $1
    `;
    const params = ['therapist'];

    if (status !== 'all') {
      query += ` AND COALESCE(tp.verification_status, 'pending') = $${params.length + 1}`;
      params.push(status);
    }

    if (search) {
      query += ` AND (u.name ILIKE $${params.length + 1} OR u.email ILIKE $${params.length + 1})`;
      params.push(`%${search}%`);
    }

    query += ` ORDER BY tp.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
    params.push(limit, offset);

    const { rows } = await pool.query(query, params);

    // Get total count
    let countQuery = `
      SELECT COUNT(*) as count FROM users u
      LEFT JOIN therapist_profiles tp ON u.id = tp.user_id
      WHERE u.role = $1
    `;
    const countParams = ['therapist'];

    if (status !== 'all') {
      countQuery += ` AND COALESCE(tp.verification_status, 'pending') = $${countParams.length + 1}`;
      countParams.push(status);
    }

    if (search) {
      countQuery += ` AND (u.name ILIKE $${countParams.length + 1} OR u.email ILIKE $${countParams.length + 1})`;
      countParams.push(`%${search}%`);
    }

    const countResult = await pool.query(countQuery, countParams);

    // Number of therapists in each status, for the filter buttons
    const statusCounts = await pool.query(
      `SELECT COALESCE(tp.verification_status, 'pending') AS status, COUNT(*)::int AS count
       FROM users u
       LEFT JOIN therapist_profiles tp ON u.id = tp.user_id
       WHERE u.role = 'therapist' AND ($1::text IS NULL OR u.name ILIKE $1 OR u.email ILIKE $1)
       GROUP BY 1`,
      [search ? `%${search}%` : null]
    );

    res.json({
      applications: rows,
      total: parseInt(countResult.rows[0].count),
      status_counts: Object.fromEntries(statusCounts.rows.map((row) => [row.status, row.count])),
      limit: parseInt(limit),
      offset: parseInt(offset)
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch applications' });
  }
});

// READ - Get uploaded certificates/documents for a therapist
router.get('/:id/documents', authRequired, isAdmin, requireDocumentAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(DOCUMENTS_QUERY, [req.params.id]);

    res.json({ documents: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch documents' });
  }
});

// READ - Short-lived link to view or download one therapist document
router.get('/documents/:documentId/link', authRequired, isAdmin, requireDocumentAdmin, async (req, res) => {
  const download = req.query.download === '1';
  try {
    const { rows } = /^\d{1,9}$/.test(req.params.documentId)
      ? await pool.query(
          `SELECT id, user_id, document_type, storage_path, original_filename, document_url
           FROM verification_documents WHERE id = $1 AND user_id IS NOT NULL`,
          [req.params.documentId]
        )
      : { rows: [] };
    const document = rows[0];
    if (!document) return res.status(404).json({ error: 'Document not found' });

    const link = await createDocumentLink(document, { download });
    // Recorded before the link is sent. The link itself is never stored.
    await pool.query(
      `INSERT INTO audit_logs (admin_id, action, entity_type, entity_id, changes)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        req.user.id, download ? 'DOWNLOAD_DOCUMENT' : 'VIEW_DOCUMENT', 'verification_documents', document.id,
        JSON.stringify({ therapist_id: document.user_id, document_type: document.document_type })
      ]
    );
    res.set('Cache-Control', 'no-store').json(link);
  } catch (err) {
    console.error(err instanceof StorageUnavailableError ? `Document storage: ${err.message}` : err);
    res
      .status(err instanceof StorageUnavailableError ? 503 : 500)
      .json({ error: 'The document could not be opened. Please try again later.' });
  }
});

// READ - Get therapist qualifications
router.get('/:id/qualifications', authRequired, isAdmin, requireTherapistVerifier, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, user_id, title AS qualification_title, issuing_organization AS institution,
              issue_date AS completion_date, credential_url AS certificate_url
       FROM therapist_qualifications
       WHERE user_id = $1
       ORDER BY issue_date DESC NULLS LAST`,
      [req.params.id]
    );

    res.json({ qualifications: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch qualifications' });
  }
});

// READ - Get full therapist profile
router.get('/:id/profile', authRequired, isAdmin, requireTherapistVerifier, async (req, res) => {
  try {
    const { canViewDocuments } = await getAdminAccess(req.user);
    const [userRes, profileRes, docsRes, qualsRes] = await Promise.all([
      pool.query('SELECT id, name, email, city, created_at FROM users WHERE id = $1', [req.params.id]),
      pool.query('SELECT * FROM therapist_profiles WHERE user_id = $1', [req.params.id]),
      canViewDocuments ? pool.query(DOCUMENTS_QUERY, [req.params.id]) : { rows: [] },
      pool.query(
        `SELECT q.*, COALESCE(tp.is_verified AND ${IS_REVIEWED}, FALSE) AS reviewed
         FROM therapist_qualifications q LEFT JOIN therapist_profiles tp USING (user_id)
         WHERE q.user_id = $1 ORDER BY q.created_at DESC`, [req.params.id])
    ]);

    if (!userRes.rowCount) {
      return res.status(404).json({ error: 'Therapist not found' });
    }

    res.json({
      user: userRes.rows[0],
      profile: profileRes.rows[0] || null,
      document_request: await getDocumentRequest(profileRes.rows[0]),
      can_view_documents: canViewDocuments,
      documents: docsRes.rows,
      qualifications: qualsRes.rows
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch profile' });
  }
});

// Approve and reject are handled in admin_advanced.js.

// UPDATE - Request additional documents
router.put('/:id/request-documents', authRequired, isAdmin, requireTherapistVerifier, async (req, res) => {
  const { document_types, message } = req.body;

  if (!Array.isArray(document_types) || !document_types.length) {
    return res.status(400).json({ error: 'Document types array required' });
  }
  if (!document_types.every((type) => DOCUMENT_TYPES.includes(type))) {
    return res.status(400).json({ error: `Document types must be from: ${DOCUMENT_TYPES.join(', ')}` });
  }
  if (message != null && typeof message !== 'string') {
    return res.status(400).json({ error: 'Message must be text' });
  }
  const requestedDocuments = [...new Set(document_types)];
  const requestMessage = message?.trim() || null;

  try {
    const { rows } = await pool.query(
      `UPDATE therapist_profiles
       SET verification_status = $1, is_verified = FALSE, admin_notes = $2,
           requested_documents = $3, document_request_message = $4, documents_requested_at = NOW()
       WHERE user_id = $5
       RETURNING *`,
      [
        'pending_documents',
        requestMessage || `Requesting: ${requestedDocuments.join(', ')}`,
        requestedDocuments,
        requestMessage,
        req.params.id
      ]
    );

    if (!rows.length) {
      return res.status(404).json({ error: 'Therapist profile not found' });
    }

    // Log action
    await pool.query(
      `INSERT INTO audit_logs (admin_id, action, entity_type, entity_id, changes)
       VALUES ($1, $2, $3, $4, $5)`,
      [req.user.id, 'REQUEST_DOCUMENTS', 'therapists', req.params.id, JSON.stringify({ documents: requestedDocuments, message: requestMessage })]
    );

    res.json({ therapist: rows[0], message: 'Document request sent to therapist' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to request documents' });
  }
});

// UPDATE - Move a therapist back to a pending status.
// Approving, rejecting and revoking have their own routes.
router.put('/:id/status', authRequired, isAdmin, requireTherapistVerifier, async (req, res) => {
  const { status, notes } = req.body;
  const validStatuses = ['pending', 'pending_documents'];

  if (!validStatuses.includes(status)) {
    return res.status(400).json({ error: `Status must be one of: ${validStatuses.join(', ')}` });
  }

  try {
    const { rows } = await pool.query(
      `UPDATE therapist_profiles
       SET verification_status = $1, is_verified = FALSE, admin_notes = $2,
           requested_documents = NULL, document_request_message = NULL, documents_requested_at = NULL
       WHERE user_id = $3
       RETURNING *`,
      [status, notes || null, req.params.id]
    );

    if (!rows.length) {
      return res.status(404).json({ error: 'Therapist profile not found' });
    }

    // Log action
    await pool.query(
      `INSERT INTO audit_logs (admin_id, action, entity_type, entity_id, changes)
       VALUES ($1, $2, $3, $4, $5)`,
      [req.user.id, 'UPDATE_VERIFICATION_STATUS', 'therapists', req.params.id, JSON.stringify({ status })]
    );

    res.json({ therapist: rows[0], message: `Status updated to ${status}` });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update status' });
  }
});

// DELETE - Remove therapist listing
router.delete('/:id/remove-listing', authRequired, isAdmin, requireTherapistVerifier, async (req, res) => {
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    await applyRetention(client);

    // Delete therapist profile
    await client.query('DELETE FROM therapist_profiles WHERE user_id = $1', [req.params.id]);

    // Delete related documents; a trigger queues their stored files for removal
    const documents = await client.query('DELETE FROM verification_documents WHERE user_id = $1', [req.params.id]);

    // Delete qualifications
    await client.query('DELETE FROM therapist_qualifications WHERE user_id = $1', [req.params.id]);

    // Log action
    await client.query(
      `INSERT INTO audit_logs (admin_id, action, entity_type, entity_id, changes)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        req.user.id, 'REMOVE_THERAPIST_LISTING', 'therapists', req.params.id,
        JSON.stringify({ documents_deleted: documents.rowCount, file_retention_days: RETENTION_DAYS })
      ]
    );
    await client.query('COMMIT');
    await removeDueFilesQuietly();

    res.json({ message: 'Therapist listing removed' });
  } catch (err) {
    await client?.query('ROLLBACK').catch(() => {});
    console.error(err);
    res.status(500).json({ error: 'Failed to remove listing' });
  } finally {
    client?.release();
  }
});

// DELETE - Revoke verification
router.put('/:id/revoke-verification', authRequired, isAdmin, requireTherapistVerifier, async (req, res) => {
  const { revocation_reason } = req.body;

  try {
    const { rows } = await pool.query(
      `UPDATE therapist_profiles
       SET verification_status = $1, is_verified = FALSE,
           revocation_reason = $2, revoked_at = NOW()
       WHERE user_id = $3
       RETURNING *`,
      ['revoked', revocation_reason || null, req.params.id]
    );

    if (!rows.length) {
      return res.status(404).json({ error: 'Therapist profile not found' });
    }

    // Log action
    await pool.query(
      `INSERT INTO audit_logs (admin_id, action, entity_type, entity_id, changes)
       VALUES ($1, $2, $3, $4, $5)`,
      [req.user.id, 'REVOKE_VERIFICATION', 'therapists', req.params.id, JSON.stringify({ reason: revocation_reason })]
    );

    res.json({ therapist: rows[0], message: 'Verification revoked' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to revoke verification' });
  }
});

module.exports = router;
