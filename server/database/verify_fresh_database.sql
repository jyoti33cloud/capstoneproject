-- Read-only verification for a fresh Supabase PostgreSQL database.
-- This file contains no INSERT, UPDATE, DELETE, ALTER, GRANT, CREATE, or DROP statements.

SELECT
  current_user AS current_database_user,
  current_database() AS current_database,
  inet_server_addr() IS NOT NULL AS backend_connection_seen,
  version() AS postgres_version;

SELECT
  pid,
  ssl,
  version,
  cipher,
  bits
FROM pg_stat_ssl
WHERE pid = pg_backend_pid();

SELECT
  tablename AS required_table,
  to_regclass(format('public.%I', tablename)) IS NOT NULL AS exists
FROM (
  VALUES
    ('organizations'), ('users'), ('organization_members'), ('specialists'),
    ('appointments'), ('posts'), ('post_likes'), ('replies'), ('routine_logs'),
    ('disability_checklist'), ('therapist_profiles'), ('therapist_qualifications'),
    ('therapist_availability'), ('therapist_blocked_dates'), ('organization_services'),
    ('organization_details'), ('appointment_slots'), ('progress_notes'), ('messages'),
    ('verification_documents'), ('community_reports'), ('resources'), ('audit_logs'),
    ('events'), ('event_registrations'), ('admin_users'), ('deleted_content'),
    ('admin_activity'), ('document_file_cleanup'), ('organization_invitations'), ('platform_settings')
) AS required(tablename);

-- Always returns one row; expected: exists = true, is_view = true, security_invoker = true.
SELECT
  'comments' AS object_name,
  c.oid IS NOT NULL AS exists,
  COALESCE(c.relkind = 'v', false) AS is_view,
  COALESCE('security_invoker=true' = ANY (c.reloptions), false) AS security_invoker
FROM (SELECT to_regclass('public.comments') AS oid) AS target
LEFT JOIN pg_class AS c ON c.oid = target.oid;

-- Expected: one row, rolbypassrls = false and the other attributes false, rolcanlogin = true.
SELECT
  rolname,
  rolcanlogin,
  rolbypassrls,
  rolsuper,
  rolcreatedb,
  rolcreaterole,
  (NOT rolbypassrls AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND rolcanlogin)
    AS role_attributes_ok
FROM pg_roles
WHERE rolname = 'asha_backend';

-- Expected: violation_count = 0 for anon and authenticated.
-- Covers the 31 application tables and the comments view.
SELECT
  r.role_name,
  COUNT(*) FILTER (
    WHERE has_table_privilege(r.role_name, format('public.%I', o.object_name),
      'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
  ) AS violation_count,
  COALESCE(string_agg(o.object_name, ', ' ORDER BY o.object_name) FILTER (
    WHERE has_table_privilege(r.role_name, format('public.%I', o.object_name),
      'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
  ), '') AS objects_with_privileges
FROM (VALUES ('anon'), ('authenticated')) AS r(role_name)
CROSS JOIN (
  VALUES
    ('organizations'), ('users'), ('organization_members'), ('specialists'),
    ('appointments'), ('posts'), ('post_likes'), ('replies'), ('routine_logs'),
    ('disability_checklist'), ('therapist_profiles'), ('therapist_qualifications'),
    ('therapist_availability'), ('therapist_blocked_dates'), ('organization_services'),
    ('organization_details'), ('appointment_slots'), ('progress_notes'), ('messages'),
    ('verification_documents'), ('community_reports'), ('resources'), ('audit_logs'),
    ('events'), ('event_registrations'), ('admin_users'), ('deleted_content'),
    ('admin_activity'), ('document_file_cleanup'), ('organization_invitations'), ('platform_settings'), ('comments')
) AS o(object_name)
WHERE to_regclass(format('public.%I', o.object_name)) IS NOT NULL
GROUP BY r.role_name
ORDER BY r.role_name;

-- Required SERIAL sequences for the 29 tables that have one
-- (document_file_cleanup and platform_settings have a text key).
-- Expected per row: sequence_exists, backend_usage, backend_select and backend_update = true;
-- anon_any and authenticated_any = false.
SELECT
  t.tablename AS table_name,
  s.sequence_name,
  s.sequence_name IS NOT NULL AS sequence_exists,
  has_sequence_privilege('asha_backend', s.sequence_name, 'USAGE') AS backend_usage,
  has_sequence_privilege('asha_backend', s.sequence_name, 'SELECT') AS backend_select,
  has_sequence_privilege('asha_backend', s.sequence_name, 'UPDATE') AS backend_update,
  has_sequence_privilege('anon', s.sequence_name, 'USAGE, SELECT, UPDATE') AS anon_any,
  has_sequence_privilege('authenticated', s.sequence_name, 'USAGE, SELECT, UPDATE') AS authenticated_any
FROM (
  VALUES
    ('organizations'), ('users'), ('organization_members'), ('specialists'),
    ('appointments'), ('posts'), ('post_likes'), ('replies'), ('routine_logs'),
    ('disability_checklist'), ('therapist_profiles'), ('therapist_qualifications'),
    ('therapist_availability'), ('therapist_blocked_dates'), ('organization_services'),
    ('organization_details'), ('appointment_slots'), ('progress_notes'), ('messages'),
    ('verification_documents'), ('community_reports'), ('resources'), ('audit_logs'),
    ('events'), ('event_registrations'), ('admin_users'), ('deleted_content'),
    ('admin_activity'), ('organization_invitations')
) AS t(tablename)
LEFT JOIN LATERAL (
  SELECT pg_get_serial_sequence(format('public.%I', t.tablename), 'id') AS sequence_name
  WHERE to_regclass(format('public.%I', t.tablename)) IS NOT NULL
) AS s ON true
ORDER BY t.tablename;

-- Default privileges for future objects created by postgres in public.
-- Expected: no rows for grantee anon or authenticated; asha_backend rows for
-- tables (arwd) and sequences (rwU).
SELECT
  CASE d.defaclobjtype
    WHEN 'r' THEN 'tables'
    WHEN 'S' THEN 'sequences'
    WHEN 'f' THEN 'functions'
    WHEN 'T' THEN 'types'
    ELSE d.defaclobjtype::text
  END AS object_type,
  CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee,
  string_agg(a.privilege_type, ', ' ORDER BY a.privilege_type) AS privileges
FROM pg_default_acl AS d
CROSS JOIN LATERAL aclexplode(d.defaclacl) AS a
WHERE d.defaclrole = 'postgres'::regrole
  AND d.defaclnamespace = 'public'::regnamespace
GROUP BY 1, 2
ORDER BY 1, 2;

SELECT
  relname AS rls_table,
  relrowsecurity AS rls_enabled,
  relforcerowsecurity AS rls_forced
FROM pg_class
WHERE relkind = 'r'
  AND relnamespace = 'public'::regnamespace
  AND relname IN (
    'organizations', 'users', 'organization_members', 'specialists',
    'appointments', 'posts', 'post_likes', 'replies', 'routine_logs',
    'disability_checklist', 'therapist_profiles', 'therapist_qualifications',
    'therapist_availability', 'therapist_blocked_dates', 'organization_services',
    'organization_details', 'appointment_slots', 'progress_notes', 'messages',
    'verification_documents', 'community_reports', 'resources', 'audit_logs',
    'events', 'event_registrations', 'admin_users', 'deleted_content', 'admin_activity',
    'document_file_cleanup', 'organization_invitations', 'platform_settings'
  )
ORDER BY relname;

SELECT
  schemaname,
  tablename,
  policyname,
  roles,
  cmd,
  permissive
FROM pg_policies
WHERE schemaname = 'public'
ORDER BY tablename, policyname;

SELECT
  table_name,
  has_table_privilege('asha_backend', table_name, 'SELECT') AS can_select,
  has_table_privilege('asha_backend', table_name, 'INSERT') AS can_insert,
  has_table_privilege('asha_backend', table_name, 'UPDATE') AS can_update,
  has_table_privilege('asha_backend', table_name, 'DELETE') AS can_delete
FROM (
  SELECT format('public.%I', tablename) AS table_name
  FROM (
    VALUES
      ('organizations'), ('users'), ('organization_members'), ('specialists'),
      ('appointments'), ('posts'), ('post_likes'), ('replies'), ('routine_logs'),
      ('disability_checklist'), ('therapist_profiles'), ('therapist_qualifications'),
      ('therapist_availability'), ('therapist_blocked_dates'), ('organization_services'),
      ('organization_details'), ('appointment_slots'), ('progress_notes'), ('messages'),
      ('verification_documents'), ('community_reports'), ('resources'), ('audit_logs'),
      ('events'), ('event_registrations'), ('admin_users'), ('deleted_content'),
      ('admin_activity'), ('document_file_cleanup'), ('organization_invitations'), ('platform_settings')
  ) AS required(tablename)
) AS required_objects
ORDER BY table_name;

SELECT
  sequence_name,
  has_sequence_privilege('asha_backend', sequence_name, 'USAGE') AS can_use,
  has_sequence_privilege('asha_backend', sequence_name, 'SELECT') AS can_select,
  has_sequence_privilege('asha_backend', sequence_name, 'UPDATE') AS can_update
FROM (
  SELECT sequence_schema || '.' || sequence_name AS sequence_name
  FROM information_schema.sequences
  WHERE sequence_schema = 'public'
) AS sequences
ORDER BY sequence_name;

SELECT
  has_schema_privilege('asha_backend', 'public', 'USAGE') AS schema_usage,
  has_table_privilege('asha_backend', 'public.comments', 'SELECT') AS comments_view_select;

SELECT
  conrelid::regclass AS table_name,
  conname AS constraint_name,
  pg_get_constraintdef(oid) AS constraint_definition
FROM pg_constraint
WHERE connamespace = 'public'::regnamespace
  AND contype = 'f'
ORDER BY conrelid::regclass::text, conname;

SELECT
  table_name,
  column_name,
  data_type
FROM information_schema.columns
WHERE table_schema = 'public'
  AND ((table_name = 'users' AND column_name IN ('supabase_uid', 'role_selected'))
    OR (table_name = 'messages' AND column_name = 'read_at'))
ORDER BY table_name, column_name;

-- Columns added or changed by migrations 007 to 011.
-- Expected: 18 rows, all with column_ok = true.
SELECT
  e.table_name,
  e.column_name,
  c.data_type,
  c.character_maximum_length AS max_length,
  c.is_nullable,
  c.column_default,
  COALESCE(
    c.data_type = e.data_type
      AND c.character_maximum_length IS NOT DISTINCT FROM e.max_length
      AND c.is_nullable = e.is_nullable
      AND COALESCE(c.column_default, '') LIKE e.default_pattern,
    false
  ) AS column_ok
FROM (
  VALUES
    ('therapist_profiles', 'admin_notes', 'text', NULL::integer, 'YES', ''),
    ('users', 'deactivated_at', 'timestamp with time zone', NULL, 'YES', ''),
    ('therapist_profiles', 'revocation_reason', 'text', NULL, 'YES', ''),
    ('therapist_profiles', 'revoked_at', 'timestamp with time zone', NULL, 'YES', ''),
    ('therapist_profiles', 'requested_documents', 'ARRAY', NULL, 'YES', ''),
    ('therapist_profiles', 'document_request_message', 'text', NULL, 'YES', ''),
    ('therapist_profiles', 'documents_requested_at', 'timestamp with time zone', NULL, 'YES', ''),
    ('verification_documents', 'document_url', 'text', NULL, 'YES', ''),
    ('verification_documents', 'storage_path', 'text', NULL, 'YES', ''),
    ('verification_documents', 'original_filename', 'character varying', 255, 'YES', ''),
    ('verification_documents', 'mime_type', 'character varying', 100, 'YES', ''),
    ('verification_documents', 'size_bytes', 'integer', NULL, 'YES', ''),
    ('appointment_slots', 'organization_id', 'integer', NULL, 'YES', ''),
    ('appointment_slots', 'organization_review', 'character varying', 30, 'YES', ''),
    ('progress_notes', 'updated_at', 'timestamp with time zone', NULL, 'NO', 'now()'),
    ('messages', 'message_type', 'character varying', 50, 'NO', '''general''%'),
    ('messages', 'subject', 'character varying', 255, 'YES', ''),
    ('messages', 'updated_at', 'timestamp with time zone', NULL, 'NO', 'now()')
) AS e(table_name, column_name, data_type, max_length, is_nullable, default_pattern)
LEFT JOIN information_schema.columns AS c
  ON c.table_schema = 'public'
  AND c.table_name = e.table_name
  AND c.column_name = e.column_name
ORDER BY e.table_name, e.column_name;

-- Private document storage (migration 009). Expected: every column = true.
SELECT
  EXISTS (SELECT 1 FROM pg_trigger
          WHERE tgname = 'verification_documents_queue_file_cleanup'
            AND tgrelid = 'public.verification_documents'::regclass
            AND tgenabled = 'O') AS cleanup_trigger_enabled,
  EXISTS (SELECT 1 FROM pg_constraint
          WHERE conname = 'verification_document_source_check'
            AND conrelid = 'public.verification_documents'::regclass
            AND convalidated) AS source_check_valid,
  to_regclass('public.idx_verification_documents_storage_path') IS NOT NULL AS storage_path_unique,
  NOT has_function_privilege('anon', 'public.queue_document_file_cleanup()', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.queue_document_file_cleanup()', 'EXECUTE')
    AS cleanup_function_private;

-- Organization of each appointment (migration 011). Expected: every column = true.
SELECT
  EXISTS (SELECT 1 FROM pg_trigger
          WHERE tgname = 'appointment_slots_set_organization'
            AND tgrelid = 'public.appointment_slots'::regclass
            AND tgenabled = 'O') AS organization_trigger_enabled,
  EXISTS (SELECT 1 FROM pg_constraint
          WHERE conrelid = 'public.appointment_slots'::regclass
            AND contype = 'f' AND confrelid = 'public.organizations'::regclass
            AND confdeltype = 'n' AND convalidated) AS organization_foreign_key_valid,
  EXISTS (SELECT 1 FROM pg_constraint
          WHERE conname = 'appointment_slots_organization_review_check'
            AND conrelid = 'public.appointment_slots'::regclass
            AND convalidated) AS review_check_valid,
  to_regclass('public.idx_appointment_slots_organization_date') IS NOT NULL AS organization_index_exists,
  NOT has_function_privilege('anon', 'public.set_appointment_organization()', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.set_appointment_organization()', 'EXECUTE')
    AS organization_function_private;
