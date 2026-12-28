const pool = require('../db');

// Document types an admin can request and a therapist can submit.
const DOCUMENT_TYPES = ['license', 'certificate', 'degree', 'registration', 'other'];

// Describes the open document request for a therapist_profiles row, or returns
// null if there is none. Safe to show to the therapist: it contains no admin
// notes or audit details. A document counts as submitted only if it was sent
// after the request and has not been rejected.
async function getDocumentRequest(profile) {
  if (profile?.verification_status !== 'pending_documents' || !profile.requested_documents?.length) {
    return null;
  }

  const { rows } = await pool.query(
    `SELECT vd.document_type, MAX(vd.created_at) AS submitted_at
     FROM verification_documents vd
     JOIN therapist_profiles tp ON tp.user_id = vd.user_id
     WHERE vd.user_id = $1 AND vd.status <> 'rejected'
       AND vd.created_at >= tp.documents_requested_at
     GROUP BY vd.document_type`,
    [profile.user_id]
  );
  const submittedAt = new Map(rows.map((row) => [row.document_type, row.submitted_at]));

  const documents = profile.requested_documents.map((type) => ({
    document_type: type,
    submitted: submittedAt.has(type),
    submitted_at: submittedAt.get(type) || null
  }));

  return {
    message: profile.document_request_message,
    requested_at: profile.documents_requested_at,
    documents,
    all_submitted: documents.every((document) => document.submitted)
  };
}

module.exports = { DOCUMENT_TYPES, getDocumentRequest };
