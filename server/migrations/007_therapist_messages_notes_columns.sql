-- Adds the columns used by the therapist verification, messaging and session
-- note routes to a database already created from fresh_supabase_schema.sql.
-- New databases do not need this file: fresh_supabase_schema.sql includes them.
--
-- Run as the postgres role. Additive and safe to re-run: nothing is dropped and
-- no existing column is changed. All changes apply together or not at all.

BEGIN;

-- Fail quickly instead of queueing behind long-running queries.
SET LOCAL lock_timeout = '10s';

ALTER TABLE public.therapist_profiles
  ADD COLUMN IF NOT EXISTS admin_notes TEXT,
  ADD COLUMN IF NOT EXISTS revocation_reason TEXT,
  ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;

ALTER TABLE public.messages
  ADD COLUMN IF NOT EXISTS message_type VARCHAR(50) NOT NULL DEFAULT 'general',
  ADD COLUMN IF NOT EXISTS subject VARCHAR(255),
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;

ALTER TABLE public.progress_notes
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;

-- Existing rows take their creation time, so they do not look recently edited.
UPDATE public.messages SET updated_at = created_at WHERE updated_at IS NULL;
UPDATE public.progress_notes SET updated_at = created_at WHERE updated_at IS NULL;

ALTER TABLE public.messages
  ALTER COLUMN updated_at SET DEFAULT NOW(),
  ALTER COLUMN updated_at SET NOT NULL;

ALTER TABLE public.progress_notes
  ALTER COLUMN updated_at SET DEFAULT NOW(),
  ALTER COLUMN updated_at SET NOT NULL;

COMMIT;
