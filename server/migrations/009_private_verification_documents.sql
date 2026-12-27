-- Lets verification_documents point at files in the private Supabase Storage
-- bucket "therapist-verification-documents", and queues those files for removal
-- when their records are deleted. For a database already created from
-- fresh_supabase_schema.sql; new databases do not need this file.
--
-- Run as the postgres role, after migrations 007 and 008 and before deploying
-- the matching backend. Safe to re-run. No existing row is changed or removed:
-- documents submitted as links keep their document_url.

BEGIN;

-- Fail quickly instead of queueing behind long-running queries.
SET LOCAL lock_timeout = '10s';

ALTER TABLE public.verification_documents
  ADD COLUMN IF NOT EXISTS storage_path TEXT,
  ADD COLUMN IF NOT EXISTS original_filename VARCHAR(255),
  ADD COLUMN IF NOT EXISTS mime_type VARCHAR(100),
  ADD COLUMN IF NOT EXISTS size_bytes INTEGER,
  ALTER COLUMN document_url DROP NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_verification_documents_storage_path
  ON public.verification_documents(storage_path);

-- Every document is either an external link or a complete stored file.
DO $constraint$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'verification_document_source_check'
      AND conrelid = 'public.verification_documents'::regclass
  ) THEN
    ALTER TABLE public.verification_documents
      ADD CONSTRAINT verification_document_source_check CHECK (
        (document_url IS NOT NULL AND storage_path IS NULL)
        OR
        (document_url IS NULL AND storage_path IS NOT NULL
          AND user_id IS NOT NULL
          AND original_filename IS NOT NULL
          AND mime_type IS NOT NULL
          AND mime_type IN ('application/pdf', 'image/jpeg', 'image/png')
          AND size_bytes IS NOT NULL
          AND size_bytes BETWEEN 1 AND 10485760)
      );
  END IF;
END;
$constraint$;

-- Files waiting to be removed from storage. The backend removes a file once
-- delete_after has passed, and keeps the row until removal succeeds.
CREATE TABLE IF NOT EXISTS public.document_file_cleanup (
  storage_path TEXT PRIMARY KEY,
  delete_after TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_document_file_cleanup_delete_after
  ON public.document_file_cleanup(delete_after);

ALTER TABLE public.document_file_cleanup ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.document_file_cleanup FROM anon, authenticated;
GRANT ALL PRIVILEGES ON TABLE public.document_file_cleanup TO postgres;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.document_file_cleanup TO asha_backend;

DO $policy$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'document_file_cleanup'
      AND policyname = 'asha_backend_all_document_file_cleanup'
  ) THEN
    CREATE POLICY asha_backend_all_document_file_cleanup
      ON public.document_file_cleanup FOR ALL TO asha_backend
      USING (true) WITH CHECK (true);
  END IF;
END;
$policy$;

-- Runs for every deleted document, including when its user is deleted. The
-- backend sets asha.file_retention_days when files must be kept for a while.
CREATE OR REPLACE FUNCTION public.queue_document_file_cleanup()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $function$
BEGIN
  INSERT INTO public.document_file_cleanup (storage_path, delete_after)
  VALUES (
    OLD.storage_path,
    NOW() + make_interval(days =>
      COALESCE(NULLIF(current_setting('asha.file_retention_days', true), ''), '0')::integer)
  )
  ON CONFLICT (storage_path) DO NOTHING;
  RETURN OLD;
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.queue_document_file_cleanup() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE TRIGGER verification_documents_queue_file_cleanup
  AFTER DELETE ON public.verification_documents
  FOR EACH ROW
  WHEN (OLD.storage_path IS NOT NULL)
  EXECUTE FUNCTION public.queue_document_file_cleanup();

COMMIT;
