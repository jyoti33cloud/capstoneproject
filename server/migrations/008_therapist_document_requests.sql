-- Adds the columns that hold an admin's document request to a therapist, for a
-- database already created from fresh_supabase_schema.sql. New databases do not
-- need this file: fresh_supabase_schema.sql includes them.
--
-- Run as the postgres role, after migration 007. Additive and safe to re-run:
-- nothing is dropped and no existing column or row is changed.

BEGIN;

-- Fail quickly instead of queueing behind long-running queries.
SET LOCAL lock_timeout = '10s';

ALTER TABLE public.therapist_profiles
  ADD COLUMN IF NOT EXISTS requested_documents TEXT[],
  ADD COLUMN IF NOT EXISTS document_request_message TEXT,
  ADD COLUMN IF NOT EXISTS documents_requested_at TIMESTAMPTZ;

COMMIT;
