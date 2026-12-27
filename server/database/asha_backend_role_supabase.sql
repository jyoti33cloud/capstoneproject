-- Supabase SQL Editor compatible: create or update the Asha backend role.
-- Replace the placeholder in PASSWORD before running.
-- Do not save or commit the populated password value.
-- Run as the postgres administrative role.

DO $role_setup$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'asha_backend') THEN
    EXECUTE $create_role$CREATE ROLE asha_backend
      LOGIN
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOBYPASSRLS
      PASSWORD 'REPLACE_WITH_A_STRONG_UNIQUE_PASSWORD'$create_role$;
  ELSE
    EXECUTE $update_role$ALTER ROLE asha_backend
      LOGIN
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOBYPASSRLS$update_role$;
  END IF;
END;
$role_setup$;

GRANT USAGE ON SCHEMA public TO asha_backend;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO asha_backend;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO asha_backend;

-- OPTIONAL: Do not run this unless backend authorization has been independently approved.
-- ALTER ROLE asha_backend BYPASSRLS;
