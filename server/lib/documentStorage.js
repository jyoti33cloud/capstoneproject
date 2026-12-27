const crypto = require('crypto');
const path = require('path');
const pool = require('../db');
const { getSupabaseAdminClient } = require('./supabase');

// Private bucket, reachable only with the backend's secret key. The browser
// never receives storage paths or keys, only short-lived signed URLs.
const BUCKET = 'therapist-verification-documents';
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_FILES_PER_THERAPIST = 20;
const SIGNED_URL_SECONDS = 60;

const FILE_TYPES = [
  { mime: 'application/pdf', extension: 'pdf', names: ['.pdf'], signature: Buffer.from('%PDF-') },
  { mime: 'image/jpeg', extension: 'jpg', names: ['.jpg', '.jpeg'], signature: Buffer.from([0xff, 0xd8, 0xff]) },
  {
    mime: 'image/png',
    extension: 'png',
    names: ['.png'],
    signature: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  }
];

// Days to keep files after a listing or user is removed, for legal retention.
const RETENTION_DAYS = Number(process.env.DOCUMENT_RETENTION_DAYS || 0);
if (!Number.isInteger(RETENTION_DAYS) || RETENTION_DAYS < 0 || RETENTION_DAYS > 36500) {
  throw new Error('DOCUMENT_RETENTION_DAYS must be a whole number of days, 0 or more.');
}

class StorageUnavailableError extends Error {}

// Identifies a file from its contents. The name must match, so a downloaded
// file cannot carry a misleading extension. The browser's own type is ignored.
function detectFileType(buffer, filename) {
  const extension = path.extname(filename || '').toLowerCase();
  return (
    FILE_TYPES.find(
      (type) =>
        type.names.includes(extension) && buffer.subarray(0, type.signature.length).equals(type.signature)
    ) || null
  );
}

// Keeps the name readable but drops folders, control and text-direction characters.
function cleanFilename(filename) {
  const base = filename.split(/[\\/]/).pop();
  const extension = path.extname(base);
  const stem = path
    .basename(base, extension)
    .replace(/[\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069"]/gu, '')
    .trim();
  return `${Array.from(stem || 'document').slice(0, 150).join('')}${extension.toLowerCase()}`;
}

function newStoragePath(userId, fileType) {
  return `therapists/${userId}/${crypto.randomUUID()}.${fileType.extension}`;
}

function storage() {
  try {
    return getSupabaseAdminClient().storage;
  } catch (error) {
    throw new StorageUnavailableError(error.message);
  }
}

// Refuses to store anything if the bucket is missing or has been made public.
async function assertPrivateBucket() {
  const { data, error } = await storage().getBucket(BUCKET);
  if (error) throw new StorageUnavailableError(`Could not read bucket ${BUCKET}: ${error.message}`);
  if (data.public !== false) throw new StorageUnavailableError(`Bucket ${BUCKET} must be private`);
}

async function uploadFile(storagePath, buffer, mime) {
  await assertPrivateBucket();
  const { error } = await storage()
    .from(BUCKET)
    .upload(storagePath, buffer, { contentType: mime, cacheControl: '0', upsert: false });
  if (error) throw new StorageUnavailableError(`Upload failed: ${error.message}`);
}

// Returns a URL for one document. Callers must check permission first, and must
// not store or log the result.
async function createDocumentLink(document, { download = false } = {}) {
  if (!document.storage_path) return { url: document.document_url, external: true };

  const { data, error } = await storage()
    .from(BUCKET)
    .createSignedUrl(
      document.storage_path,
      SIGNED_URL_SECONDS,
      download ? { download: document.original_filename } : undefined
    );
  if (error) throw new StorageUnavailableError(`Could not create a link: ${error.message}`);
  return { url: data.signedUrl, external: false, expires_in: SIGNED_URL_SECONDS };
}

// Applies the retention period to documents deleted later in this transaction.
async function applyRetention(client) {
  await client.query("SELECT set_config('asha.file_retention_days', $1, true)", [String(RETENTION_DAYS)]);
}

// Removes queued files that are due. Failures stay queued and are retried.
async function removeDueFiles() {
  const { rows } = await pool.query(
    `SELECT storage_path FROM document_file_cleanup c
     WHERE delete_after <= NOW()
       AND NOT EXISTS (SELECT 1 FROM verification_documents d WHERE d.storage_path = c.storage_path)
     ORDER BY delete_after LIMIT 100`
  );
  if (!rows.length) return;
  const paths = rows.map((row) => row.storage_path);

  let failure;
  try {
    const { error } = await storage().from(BUCKET).remove(paths);
    failure = error?.message;
  } catch (error) {
    failure = error.message;
  }

  if (failure) {
    console.error(`Could not remove ${paths.length} stored document(s); will retry: ${failure}`);
    await pool.query(
      `UPDATE document_file_cleanup
       SET attempts = attempts + 1, last_error = $2, delete_after = NOW() + INTERVAL '30 minutes'
       WHERE storage_path = ANY($1)`,
      [paths, failure.slice(0, 500)]
    );
    return;
  }
  await pool.query('DELETE FROM document_file_cleanup WHERE storage_path = ANY($1)', [paths]);
}

// For use after a request has succeeded: a cleanup problem must not fail it.
async function removeDueFilesQuietly() {
  try {
    await removeDueFiles();
  } catch (error) {
    console.error('Document cleanup failed:', error.message);
  }
}

function startDocumentCleanup() {
  removeDueFilesQuietly();
  setInterval(removeDueFilesQuietly, 30 * 60 * 1000).unref();
}

module.exports = {
  BUCKET,
  MAX_FILE_BYTES,
  MAX_FILES_PER_THERAPIST,
  RETENTION_DAYS,
  StorageUnavailableError,
  applyRetention,
  cleanFilename,
  createDocumentLink,
  detectFileType,
  newStoragePath,
  removeDueFilesQuietly,
  startDocumentCleanup,
  uploadFile
};
