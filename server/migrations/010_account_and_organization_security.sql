-- Adds what the backend needs to enforce deactivated accounts and to let people
-- accept or decline joining an organization. For a database already created from
-- fresh_supabase_schema.sql; new databases do not need this file.
--
-- Run as the postgres role, after migration 009 and BEFORE deploying the matching
-- backend: without deactivated_at, every login is refused. Safe to re-run. No
-- existing row is changed or removed.

BEGIN;

-- Fail quickly instead of queueing behind long-running queries.
SET LOCAL lock_timeout = '10s';

-- NULL means active. Set by Deactivate, Suspend and Soft Delete; cleared by Activate.
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS deactivated_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS public.organization_invitations (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  email VARCHAR(160) NOT NULL CHECK (email = LOWER(email)),
  position VARCHAR(100),
  invited_by INTEGER REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, email)
);

CREATE INDEX IF NOT EXISTS idx_organization_invitations_email
  ON public.organization_invitations(email);

ALTER TABLE public.organization_invitations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.organization_invitations FROM anon, authenticated;
REVOKE ALL ON SEQUENCE public.organization_invitations_id_seq FROM anon, authenticated;
GRANT ALL PRIVILEGES ON TABLE public.organization_invitations TO postgres;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.organization_invitations TO asha_backend;
GRANT USAGE, SELECT, UPDATE ON SEQUENCE public.organization_invitations_id_seq TO asha_backend;

DO $policy$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'organization_invitations'
      AND policyname = 'asha_backend_all_organization_invitations'
  ) THEN
    CREATE POLICY asha_backend_all_organization_invitations
      ON public.organization_invitations FOR ALL TO asha_backend
      USING (true) WITH CHECK (true);
  END IF;
END;
$policy$;

COMMIT;
