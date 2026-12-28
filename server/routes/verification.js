const router = require('../lib/router')();
const multer = require('multer');
const pool = require('../db');
const { authRequired } = require('../middleware/auth');
const { DOCUMENT_TYPES, getDocumentRequest } = require('../lib/documentRequests');
const {
  MAX_FILE_BYTES,
  MAX_FILES_PER_THERAPIST,
  StorageUnavailableError,
  cleanFilename,
  createDocumentLink,
  detectFileType,
  newStoragePath,
  removeDueFilesQuietly,
  uploadFile
} = require('../lib/documentStorage');

// Columns the document owner may see. Storage paths, links, admin notes and the
// reviewer are private.
const OWNER_COLUMNS = `d.id, d.user_id, d.document_type, d.status, d.created_at, d.reviewed_at,
  d.original_filename, d.mime_type, d.size_bytes, d.document_url IS NOT NULL AS is_external`;

// Documents are locked while the therapist is approved, and stay locked if they
// were part of an earlier approval. Needs a LEFT JOIN to therapist_profiles tp.
const CAN_DELETE = `(tp.user_id IS NULL OR (
  tp.is_verified = FALSE AND tp.verification_status <> 'approved'
  AND (tp.verified_at IS NULL OR d.created_at > tp.verified_at)))`;

const TOO_MANY_FILES = `You can store up to ${MAX_FILES_PER_THERAPIST} documents. Delete one you no longer need first.`;

const isId = (value) => /^\d{1,9}$/.test(value);

// Files are held in memory so that they can be checked before being stored.
const receiveFile = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_BYTES, files: 1, fields: 5, fieldSize: 1024 },
  defParamCharset: 'utf8'
}).single('file');

function parseUpload(req, res, next) {
  receiveFile(req, res, (error) => {
    if (!error) return next();
    if (error.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: 'The file is too large. The limit is 10 MB.' });
    }
    return res.status(400).json({ error: 'The upload could not be read. Please choose one file and try again.' });
  });
}

async function countStoredFiles(db, userId) {
  const { rows } = await db.query(
    'SELECT COUNT(*)::int AS count FROM verification_documents WHERE user_id = $1 AND storage_path IS NOT NULL',
    [userId]
  );
  return rows[0].count;
}

// Checked before the file is read, so refused uploads cost little.
async function requireTherapistUploader(req, res, next) {
  try {
    const { rows } = await pool.query('SELECT role, banned FROM users WHERE id = $1', [req.user.id]);
    if (rows[0]?.role !== 'therapist' || rows[0].banned) {
      return res.status(403).json({ error: 'Only therapists can upload verification documents' });
    }
    if ((await countStoredFiles(pool, req.user.id)) >= MAX_FILES_PER_THERAPIST) {
      return res.status(409).json({ error: TOO_MANY_FILES });
    }
    return next();
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Failed to upload document' });
  }
}

function sendStorageError(res, err, fallback) {
  console.error(err instanceof StorageUnavailableError ? `Document storage: ${err.message}` : err);
  if (err instanceof StorageUnavailableError) {
    return res.status(503).json({ error: 'Document storage is not available right now. Please try again later.' });
  }
  return res.status(500).json({ error: fallback });
}

// Records a stored file, or returns null if the therapist is at the limit.
async function saveDocument({ userId, documentType, storagePath, filename, mime, size }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Locking the user makes simultaneous uploads respect the limit.
    await client.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [userId]);
    if ((await countStoredFiles(client, userId)) >= MAX_FILES_PER_THERAPIST) {
      await client.query('ROLLBACK');
      return null;
    }
    const { rowCount } = await client.query('DELETE FROM document_file_cleanup WHERE storage_path = $1', [storagePath]);
    if (!rowCount) throw new Error('The stored file was cleaned up before it was recorded');
    const { rows } = await client.query(
      `INSERT INTO verification_documents AS d
         (user_id, document_type, storage_path, original_filename, mime_type, size_bytes, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'pending')
       RETURNING ${OWNER_COLUMNS}`,
      [userId, documentType, storagePath, filename, mime, size]
    );
    await client.query('COMMIT');
    return rows[0];
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// POST /api/verification/upload - Upload a verification document (multipart: document_type, file)
router.post('/upload', authRequired, requireTherapistUploader, parseUpload, async (req, res) => {
  const documentType = req.body?.document_type;
  if (!DOCUMENT_TYPES.includes(documentType)) {
    return res.status(400).json({ error: 'Invalid document type' });
  }
  if (!req.file?.size) {
    return res.status(400).json({ error: 'Please choose a file to upload' });
  }
  const fileType = detectFileType(req.file.buffer, req.file.originalname);
  if (!fileType) {
    return res.status(400).json({ error: 'Only genuine PDF, JPG, JPEG and PNG files can be uploaded' });
  }

  // The owner always comes from the verified login, never from the request.
  const userId = req.user.id;
  const storagePath = newStoragePath(userId, fileType);
  let queued = false;
  try {
    // Queued for removal first, so a crash part-way cannot leave a lost file.
    await pool.query(
      `INSERT INTO document_file_cleanup (storage_path, delete_after) VALUES ($1, NOW() + INTERVAL '1 hour')`,
      [storagePath]
    );
    queued = true;
    await uploadFile(storagePath, req.file.buffer, fileType.mime);
    const document = await saveDocument({
      userId,
      documentType,
      storagePath,
      filename: cleanFilename(req.file.originalname),
      mime: fileType.mime,
      size: req.file.size
    });
    if (document) return res.status(201).json({ document });
    await discardFile(storagePath);
    return res.status(409).json({ error: TOO_MANY_FILES });
  } catch (err) {
    if (queued) await discardFile(storagePath);
    return sendStorageError(res, err, 'Failed to upload document');
  }
});

// Removes a file whose upload did not complete. If this fails too, the queue
// still removes it later.
async function discardFile(storagePath) {
  try {
    await pool.query('UPDATE document_file_cleanup SET delete_after = NOW() WHERE storage_path = $1', [storagePath]);
  } catch (err) {
    console.error('Could not discard an incomplete upload yet:', err.message);
    return;
  }
  await removeDueFilesQuietly();
}

// GET /api/verification/my-documents - Get user's verification documents
router.get('/my-documents', authRequired, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT ${OWNER_COLUMNS}, ${CAN_DELETE} AS can_delete
       FROM verification_documents d
       LEFT JOIN therapist_profiles tp ON tp.user_id = d.user_id
       WHERE d.user_id = $1 ORDER BY d.created_at DESC`,
      [req.user.id]
    );
    res.json({ documents: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch documents' });
  }
});

// GET /api/verification/documents/:id/link - Short-lived link to the user's own document
router.get('/documents/:id/link', authRequired, async (req, res) => {
  try {
    const { rows } = isId(req.params.id)
      ? await pool.query(
          `SELECT d.storage_path, d.original_filename, d.document_url
           FROM verification_documents d JOIN users u ON u.id = d.user_id
           WHERE d.id = $1 AND d.user_id = $2 AND u.banned = FALSE`,
          [req.params.id, req.user.id]
        )
      : { rows: [] };
    if (!rows.length) return res.status(404).json({ error: 'Document not found' });

    const link = await createDocumentLink(rows[0], { download: req.query.download === '1' });
    res.set('Cache-Control', 'no-store').json(link);
  } catch (err) {
    sendStorageError(res, err, 'Failed to open document');
  }
});

// GET /api/verification/status - Get verification status
router.get('/status', authRequired, async (req, res) => {
  try {
    const { rows: profileRows } = await pool.query(
      `SELECT user_id, is_verified, verification_status,
              requested_documents, document_request_message, documents_requested_at
       FROM therapist_profiles WHERE user_id = $1`,
      [req.user.id]
    );
    const profile = profileRows[0];

    const { rows: docRows } = await pool.query(
      `SELECT COUNT(*) as total,
              SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) as pending,
              SUM(CASE WHEN status = 'verified' THEN 1 ELSE 0 END) as verified,
              SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) as rejected
       FROM verification_documents WHERE user_id = $1`,
      [req.user.id]
    );

    res.json({
      profile_status: profile
        ? { is_verified: profile.is_verified, verification_status: profile.verification_status }
        : { is_verified: false, verification_status: 'not_started' },
      document_request: await getDocumentRequest(profile),
      documents_summary: docRows[0] || { total: 0, pending: 0, verified: 0, rejected: 0 }
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch status' });
  }
});

// Returns 'deleted', 'locked' or 'missing'.
async function deleteOwnDocument(documentId, userId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Locking the profile stops an approval from landing between check and delete.
    await client.query('SELECT 1 FROM therapist_profiles WHERE user_id = $1 FOR UPDATE', [userId]);
    const { rows } = await client.query(
      `SELECT ${CAN_DELETE} AS can_delete
       FROM verification_documents d
       LEFT JOIN therapist_profiles tp ON tp.user_id = d.user_id
       WHERE d.id = $1 AND d.user_id = $2`,
      [documentId, userId]
    );
    if (rows[0]?.can_delete) {
      await client.query('DELETE FROM verification_documents WHERE id = $1 AND user_id = $2', [documentId, userId]);
    }
    await client.query('COMMIT');
    if (!rows.length) return 'missing';
    return rows[0].can_delete ? 'deleted' : 'locked';
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// DELETE /api/verification/document/:id - Delete uploaded document
router.delete('/document/:id', authRequired, async (req, res) => {
  try {
    const result = isId(req.params.id) ? await deleteOwnDocument(req.params.id, req.user.id) : 'missing';
    if (result === 'missing') return res.status(404).json({ error: 'Document not found' });
    if (result === 'locked') {
      return res.status(403).json({ error: 'Documents used for an approval cannot be deleted' });
    }

    await removeDueFilesQuietly();
    res.json({ message: 'Document deleted' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete document' });
  }
});

module.exports = router;
