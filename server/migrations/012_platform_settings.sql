-- Adds the settings that main administrators change in the admin panel. For a database
-- already created from fresh_supabase_schema.sql; new databases do not need this file.
--
-- Run as the postgres role, after migration 011. Until then the backend uses default
-- settings and refuses to save new ones. Safe to re-run. No existing row is changed.

BEGIN;

SET LOCAL lock_timeout = '10s';

CREATE TABLE IF NOT EXISTS public.platform_settings (
  key VARCHAR(50) PRIMARY KEY,
  value JSONB NOT NULL,
  updated_by INTEGER REFERENCES public.users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.platform_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.platform_settings FROM anon, authenticated;
GRANT ALL PRIVILEGES ON TABLE public.platform_settings TO postgres;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.platform_settings TO asha_backend;

DO $policy$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'platform_settings'
      AND policyname = 'asha_backend_all_platform_settings'
  ) THEN
    CREATE POLICY asha_backend_all_platform_settings
      ON public.platform_settings FOR ALL TO asha_backend
      USING (true) WITH CHECK (true);
  END IF;
END;
$policy$;

COMMIT;
