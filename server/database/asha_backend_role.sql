-- Run this file with psql against a fresh Supabase database as a privileged administrator.
-- It creates or updates asha_backend without SUPERUSER, CREATEDB, CREATEROLE, or BYPASSRLS.
--
-- Example:
-- psql "$DATABASE_URL" -v ASHA_BACKEND_PASSWORD="$ASHA_BACKEND_PASSWORD" -f server/database/asha_backend_role.sql
--
-- Do not put the password in this file or in source control.

\if :{?ASHA_BACKEND_PASSWORD}
\else
\echo 'ASHA_BACKEND_PASSWORD is required. Run psql with -v ASHA_BACKEND_PASSWORD=...'
\quit
\endif

SELECT format(
  'CREATE ROLE asha_backend LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD %L',
  :'ASHA_BACKEND_PASSWORD'
)
WHERE NOT EXISTS (
  SELECT 1 FROM pg_roles WHERE rolname = 'asha_backend'
)
\gexec

SELECT format(
  'ALTER ROLE asha_backend LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD %L',
  :'ASHA_BACKEND_PASSWORD'
)
WHERE EXISTS (
  SELECT 1 FROM pg_roles WHERE rolname = 'asha_backend'
)
\gexec

GRANT USAGE ON SCHEMA public TO asha_backend;

-- Optional future object privileges are applied after the role exists.
-- Tables and views created by postgres receive appropriate read/write privileges.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO asha_backend;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO asha_backend;

-- OPTIONAL: BYPASSRLS is intentionally not enabled.
-- It should only be considered if the backend architecture later needs to access
-- private tables outside Express authorization and that access is independently reviewed.
-- Do not enable it for normal operation.
-- ALTER ROLE asha_backend BYPASSRLS;
