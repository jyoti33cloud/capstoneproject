-- Asha Nepal fresh Supabase PostgreSQL schema
-- Consolidated read of the current application routes and migrations.
-- No seed data. No DROP statements. No data migration.
-- Run only in a newly created Supabase database after approval.

BEGIN;
SET LOCAL search_path TO public;

-- Supabase's default privileges grant anon and authenticated access to every
-- new table, sequence and function that postgres creates in public. Remove those
-- defaults first so that no application object is exposed to the Data API.
-- Note: EXECUTE on new functions is still granted to PUBLIC by PostgreSQL's
-- global default, which cannot be revoked per schema; any future function in
-- public must explicitly REVOKE EXECUTE ... FROM PUBLIC, anon, authenticated.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON TABLES FROM anon, authenticated;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON SEQUENCES FROM anon, authenticated;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON FUNCTIONS FROM anon, authenticated;

CREATE TABLE organizations (
  id SERIAL PRIMARY KEY,
  name VARCHAR(150) NOT NULL,
  type VARCHAR(50) NOT NULL,
  location VARCHAR(150),
  phone VARCHAR(20),
  email VARCHAR(160),
  description TEXT,
  avatar_url TEXT,
  city VARCHAR(120),
  state VARCHAR(120),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE users (
  id SERIAL PRIMARY KEY,
  name VARCHAR(120) NOT NULL,
  email VARCHAR(160) NOT NULL UNIQUE,
  supabase_uid UUID UNIQUE,
  role VARCHAR(30) NOT NULL DEFAULT 'parent',
  role_selected BOOLEAN NOT NULL DEFAULT FALSE,
  organization_id INTEGER REFERENCES organizations(id) ON DELETE SET NULL,
  city VARCHAR(80),
  avatar_url TEXT,
  banned BOOLEAN NOT NULL DEFAULT FALSE,
  ban_reason TEXT,
  banned_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  banned_at TIMESTAMPTZ,
  deactivated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE organization_members (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  position VARCHAR(100),
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  disabled BOOLEAN NOT NULL DEFAULT FALSE,
  UNIQUE (organization_id, user_id)
);

-- People an organization has asked to join. They join only by accepting.
CREATE TABLE organization_invitations (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  email VARCHAR(160) NOT NULL CHECK (email = LOWER(email)),
  position VARCHAR(100),
  invited_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, email)
);

CREATE TABLE specialists (
  id SERIAL PRIMARY KEY,
  name VARCHAR(150) NOT NULL,
  type VARCHAR(40) NOT NULL,
  specialty VARCHAR(150),
  location VARCHAR(80),
  email VARCHAR(160),
  contact_phone VARCHAR(30),
  rating NUMERIC(2,1) NOT NULL DEFAULT 4.5,
  image_url TEXT,
  verified BOOLEAN NOT NULL DEFAULT FALSE,
  verified_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  verified_at TIMESTAMPTZ,
  rejection_reason TEXT,
  rejected_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  rejected_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE appointments (
  id SERIAL PRIMARY KEY,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  specialist_id INTEGER REFERENCES specialists(id) ON DELETE CASCADE,
  appointment_date DATE NOT NULL,
  appointment_time VARCHAR(20) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'confirmed',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE posts (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title VARCHAR(255),
  body TEXT,
  content TEXT,
  category VARCHAR(40) NOT NULL DEFAULT 'general',
  flagged BOOLEAN NOT NULL DEFAULT FALSE,
  moderated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  moderated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT posts_has_text CHECK ((body IS NOT NULL AND BTRIM(body) <> '') OR (content IS NOT NULL AND BTRIM(content) <> '') OR (title IS NOT NULL AND BTRIM(title) <> ''))
);

CREATE TABLE post_likes (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, post_id)
);

CREATE TABLE replies (
  id SERIAL PRIMARY KEY,
  post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  flagged BOOLEAN NOT NULL DEFAULT FALSE,
  moderated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  moderated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- security_invoker: queries run with the caller's privileges and RLS on replies,
-- not the view owner's (postgres), so the view cannot bypass RLS.
CREATE VIEW comments WITH (security_invoker = true) AS
SELECT
  r.id,
  r.post_id,
  r.user_id,
  r.body AS content,
  r.flagged,
  r.moderated_by,
  r.moderated_at,
  r.created_at
FROM replies r;

CREATE TABLE routine_logs (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  task_key VARCHAR(40) NOT NULL,
  log_date DATE NOT NULL,
  completed BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, task_key, log_date)
);

CREATE TABLE disability_checklist (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_key VARCHAR(80) NOT NULL,
  completed BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, item_key)
);

CREATE TABLE therapist_profiles (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  bio TEXT,
  years_experience INTEGER NOT NULL DEFAULT 0,
  consultation_fee NUMERIC(10,2) NOT NULL DEFAULT 0,
  languages VARCHAR(255) NOT NULL DEFAULT 'English',
  specializations VARCHAR(500),
  is_verified BOOLEAN NOT NULL DEFAULT FALSE,
  verification_status VARCHAR(30) NOT NULL DEFAULT 'pending',
  approval_notes TEXT,
  admin_notes TEXT,
  rejection_reason TEXT,
  rejected_at TIMESTAMPTZ,
  revocation_reason TEXT,
  revoked_at TIMESTAMPTZ,
  requested_documents TEXT[],
  document_request_message TEXT,
  documents_requested_at TIMESTAMPTZ,
  verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE therapist_qualifications (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  qualification_type VARCHAR(100),
  title VARCHAR(200) NOT NULL,
  issuing_organization VARCHAR(200),
  issue_date DATE,
  expiry_date DATE,
  credential_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE therapist_availability (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day_of_week INTEGER NOT NULL,
  start_time TIME,
  end_time TIME,
  is_available BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, day_of_week),
  CONSTRAINT availability_day_check CHECK (day_of_week BETWEEN 0 AND 6)
);

CREATE TABLE therapist_blocked_dates (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  block_date DATE NOT NULL,
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, block_date)
);

CREATE TABLE organization_services (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  service_name VARCHAR(150) NOT NULL,
  description TEXT,
  price_range VARCHAR(100),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE organization_details (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL UNIQUE REFERENCES organizations(id) ON DELETE CASCADE,
  address_line_1 VARCHAR(255),
  address_line_2 VARCHAR(255),
  city VARCHAR(100),
  state VARCHAR(100),
  postal_code VARCHAR(20),
  phone_1 VARCHAR(20),
  phone_2 VARCHAR(20),
  email VARCHAR(255),
  website VARCHAR(255),
  registration_number VARCHAR(100),
  registration_document_url TEXT,
  about_us TEXT,
  specializations TEXT,
  is_verified BOOLEAN NOT NULL DEFAULT FALSE,
  verification_status VARCHAR(30) NOT NULL DEFAULT 'pending',
  approval_notes TEXT,
  verified_at TIMESTAMPTZ,
  rejection_reason TEXT,
  rejected_at TIMESTAMPTZ,
  suspension_reason TEXT,
  suspended_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE appointment_slots (
  id SERIAL PRIMARY KEY,
  therapist_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  parent_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  appointment_date DATE NOT NULL,
  start_time TIME NOT NULL,
  end_time TIME NOT NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'requested',
  notes TEXT,
  session_notes TEXT,
  cancellation_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- The organization it was booked under; NULL for an independent therapist. Set by
  -- a trigger and never changed when the therapist changes organization.
  organization_id INTEGER REFERENCES organizations(id) ON DELETE SET NULL,
  -- Why the organization is unknown, if it is. No organization sees such a row.
  organization_review VARCHAR(30),
  CONSTRAINT appointment_slots_organization_review_check CHECK (
    organization_review IS NULL
    OR (organization_id IS NULL AND organization_review IN (
      'no_membership', 'membership_conflict', 'booked_before_joining', 'organization_deleted'))
  )
);

CREATE TABLE progress_notes (
  id SERIAL PRIMARY KEY,
  appointment_id INTEGER REFERENCES appointment_slots(id) ON DELETE CASCADE,
  therapist_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  parent_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_date DATE NOT NULL,
  observations TEXT,
  recommendations TEXT,
  milestones VARCHAR(500),
  next_steps TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE messages (
  id SERIAL PRIMARY KEY,
  sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  receiver_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message_type VARCHAR(50) NOT NULL DEFAULT 'general',
  subject VARCHAR(255),
  content TEXT NOT NULL,
  is_read BOOLEAN NOT NULL DEFAULT FALSE,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE verification_documents (
  id SERIAL PRIMARY KEY,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  organization_id INTEGER REFERENCES organizations(id) ON DELETE CASCADE,
  document_type VARCHAR(100) NOT NULL,
  document_url TEXT,
  storage_path TEXT,
  original_filename VARCHAR(255),
  mime_type VARCHAR(100),
  size_bytes INTEGER,
  status VARCHAR(30) NOT NULL DEFAULT 'pending',
  admin_notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMPTZ,
  reviewed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT verification_document_owner_check CHECK (
    (user_id IS NOT NULL AND organization_id IS NULL)
    OR
    (user_id IS NULL AND organization_id IS NOT NULL)
  ),
  -- Every document is either an external link or a complete stored file.
  CONSTRAINT verification_document_source_check CHECK (
    (document_url IS NOT NULL AND storage_path IS NULL)
    OR
    (document_url IS NULL AND storage_path IS NOT NULL
      AND user_id IS NOT NULL
      AND original_filename IS NOT NULL
      AND mime_type IS NOT NULL
      AND mime_type IN ('application/pdf', 'image/jpeg', 'image/png')
      AND size_bytes IS NOT NULL
      AND size_bytes BETWEEN 1 AND 10485760)
  )
);

-- Files waiting to be removed from storage. The backend removes a file once
-- delete_after has passed, and keeps the row until removal succeeds.
CREATE TABLE document_file_cleanup (
  storage_path TEXT PRIMARY KEY,
  delete_after TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE community_reports (
  id SERIAL PRIMARY KEY,
  post_id INTEGER REFERENCES posts(id) ON DELETE CASCADE,
  reply_id INTEGER REFERENCES replies(id) ON DELETE CASCADE,
  reported_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason VARCHAR(100) NOT NULL,
  description TEXT,
  status VARCHAR(30) NOT NULL DEFAULT 'pending',
  admin_notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT community_report_target_check CHECK (
    (post_id IS NOT NULL AND reply_id IS NULL)
    OR
    (post_id IS NULL AND reply_id IS NOT NULL)
  )
);

CREATE TABLE resources (
  id SERIAL PRIMARY KEY,
  title VARCHAR(255) NOT NULL,
  description TEXT,
  content TEXT,
  resource_type VARCHAR(50),
  resource_url TEXT,
  category VARCHAR(100),
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  is_published BOOLEAN NOT NULL DEFAULT FALSE,
  views_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE audit_logs (
  id SERIAL PRIMARY KEY,
  admin_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  action VARCHAR(100) NOT NULL,
  entity_type VARCHAR(50),
  entity_id INTEGER,
  changes JSONB,
  ip_address VARCHAR(45),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE events (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  title VARCHAR(255) NOT NULL,
  description TEXT,
  event_date DATE NOT NULL,
  start_time TIME,
  end_time TIME,
  location VARCHAR(255),
  event_type VARCHAR(50) NOT NULL,
  trainer VARCHAR(255),
  capacity INTEGER,
  is_paid BOOLEAN NOT NULL DEFAULT FALSE,
  amount NUMERIC(10,2) NOT NULL DEFAULT 0,
  is_published BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE event_registrations (
  id SERIAL PRIMARY KEY,
  event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status VARCHAR(30) NOT NULL DEFAULT 'registered',
  UNIQUE (event_id, user_id)
);

CREATE TABLE admin_users (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  role VARCHAR(50) NOT NULL DEFAULT 'moderator',
  permissions JSONB NOT NULL DEFAULT '{"therapist_verify": true, "content_moderate": true, "user_manage": true}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE deleted_content (
  id SERIAL PRIMARY KEY,
  content_type VARCHAR(50) NOT NULL,
  content_id INTEGER NOT NULL,
  reason TEXT,
  deleted_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE admin_activity (
  id SERIAL PRIMARY KEY,
  admin_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action VARCHAR(100) NOT NULL,
  target_type VARCHAR(50),
  target_id INTEGER,
  details JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE platform_settings (
  key VARCHAR(50) PRIMARY KEY,
  value JSONB NOT NULL,
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Legacy comments API compatibility is implemented by a direct view over replies.
-- Moderation and deletion operations target replies directly.

-- Required indexes for route filters and foreign-key joins.
CREATE INDEX idx_users_role ON users(role);
CREATE INDEX idx_users_organization ON users(organization_id);
CREATE INDEX idx_users_supabase_uid ON users(supabase_uid);
CREATE INDEX idx_users_role_selected ON users(role_selected);
CREATE INDEX idx_users_banned ON users(banned);
CREATE INDEX idx_organization_members_organization ON organization_members(organization_id);
CREATE INDEX idx_organization_members_user ON organization_members(user_id);
CREATE INDEX idx_specialists_verified ON specialists(verified);
CREATE INDEX idx_appointments_user ON appointments(user_id);
CREATE INDEX idx_appointments_specialist ON appointments(specialist_id);
CREATE INDEX idx_posts_user ON posts(user_id);
CREATE INDEX idx_posts_category ON posts(category);
CREATE INDEX idx_posts_created ON posts(created_at DESC);
CREATE INDEX idx_posts_flagged ON posts(flagged);
CREATE INDEX idx_post_likes_post ON post_likes(post_id);
CREATE INDEX idx_post_likes_user ON post_likes(user_id);
CREATE INDEX idx_replies_post ON replies(post_id);
CREATE INDEX idx_replies_user ON replies(user_id);
CREATE INDEX idx_replies_flagged ON replies(flagged);
CREATE INDEX idx_routine_user_date ON routine_logs(user_id, log_date);
CREATE INDEX idx_disability_checklist_user ON disability_checklist(user_id);
CREATE INDEX idx_therapist_profiles_user ON therapist_profiles(user_id);
CREATE INDEX idx_therapist_profiles_status ON therapist_profiles(verification_status);
CREATE INDEX idx_therapist_qualifications_user ON therapist_qualifications(user_id);
CREATE INDEX idx_therapist_availability_user ON therapist_availability(user_id);
CREATE INDEX idx_therapist_availability_day ON therapist_availability(day_of_week);
CREATE INDEX idx_therapist_blocked_dates_user ON therapist_blocked_dates(user_id);
CREATE INDEX idx_organization_services_org ON organization_services(organization_id);
CREATE INDEX idx_organization_details_org ON organization_details(organization_id);
CREATE INDEX idx_organization_details_status ON organization_details(verification_status);
CREATE INDEX idx_appointment_slots_therapist ON appointment_slots(therapist_id);
CREATE INDEX idx_appointment_slots_parent ON appointment_slots(parent_id);
CREATE INDEX idx_appointment_slots_date ON appointment_slots(appointment_date);
CREATE INDEX idx_appointment_slots_status ON appointment_slots(status);
CREATE INDEX idx_appointment_slots_organization_date ON appointment_slots(organization_id, appointment_date);
CREATE INDEX idx_progress_notes_appointment ON progress_notes(appointment_id);
CREATE INDEX idx_progress_notes_therapist ON progress_notes(therapist_id);
CREATE INDEX idx_progress_notes_parent ON progress_notes(parent_id);
CREATE INDEX idx_messages_sender ON messages(sender_id);
CREATE INDEX idx_messages_receiver ON messages(receiver_id);
CREATE INDEX idx_messages_is_read ON messages(is_read);
CREATE INDEX idx_verification_documents_user ON verification_documents(user_id);
CREATE INDEX idx_verification_documents_org ON verification_documents(organization_id);
CREATE INDEX idx_verification_documents_status ON verification_documents(status);
CREATE UNIQUE INDEX idx_verification_documents_storage_path ON verification_documents(storage_path);
CREATE INDEX idx_document_file_cleanup_delete_after ON document_file_cleanup(delete_after);
CREATE INDEX idx_community_reports_status ON community_reports(status);
CREATE INDEX idx_community_reports_post ON community_reports(post_id);
CREATE INDEX idx_community_reports_reply ON community_reports(reply_id);
CREATE INDEX idx_resources_published ON resources(is_published);
CREATE INDEX idx_resources_category ON resources(category);
CREATE INDEX idx_audit_logs_admin ON audit_logs(admin_id);
CREATE INDEX idx_audit_logs_created ON audit_logs(created_at DESC);
CREATE INDEX idx_events_organization ON events(organization_id);
CREATE INDEX idx_events_published ON events(is_published);
CREATE INDEX idx_events_date ON events(event_date);
CREATE INDEX idx_event_registrations_event ON event_registrations(event_id);
CREATE INDEX idx_event_registrations_user ON event_registrations(user_id);
CREATE INDEX idx_organization_invitations_email ON organization_invitations(email);
CREATE INDEX idx_admin_users_user ON admin_users(user_id);
CREATE INDEX idx_deleted_content_deleted_by ON deleted_content(deleted_by);
CREATE INDEX idx_admin_activity_admin ON admin_activity(admin_id);

-- Enable RLS, but do not grant public policies. The Express backend uses
-- DATABASE_URL and Supabase service-role administration code server-side.
ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE specialists ENABLE ROW LEVEL SECURITY;
ALTER TABLE appointments ENABLE ROW LEVEL SECURITY;
ALTER TABLE posts ENABLE ROW LEVEL SECURITY;
ALTER TABLE post_likes ENABLE ROW LEVEL SECURITY;
ALTER TABLE replies ENABLE ROW LEVEL SECURITY;
ALTER TABLE routine_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE disability_checklist ENABLE ROW LEVEL SECURITY;
ALTER TABLE therapist_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE therapist_qualifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE therapist_availability ENABLE ROW LEVEL SECURITY;
ALTER TABLE therapist_blocked_dates ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_services ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_details ENABLE ROW LEVEL SECURITY;
ALTER TABLE appointment_slots ENABLE ROW LEVEL SECURITY;
ALTER TABLE progress_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE verification_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE community_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE resources ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE events ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_registrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE admin_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE deleted_content ENABLE ROW LEVEL SECURITY;
ALTER TABLE admin_activity ENABLE ROW LEVEL SECURITY;
ALTER TABLE document_file_cleanup ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_settings ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE organizations, users, organization_members, specialists,
  appointments, posts, post_likes, replies, routine_logs,
  disability_checklist, therapist_profiles, therapist_qualifications,
  therapist_availability, therapist_blocked_dates, organization_services,
  organization_details, appointment_slots, progress_notes, messages,
  verification_documents, community_reports, resources, audit_logs, events,
  event_registrations, admin_users, deleted_content, admin_activity, document_file_cleanup,
  organization_invitations, platform_settings
FROM anon, authenticated;

REVOKE ALL ON TABLE comments FROM anon, authenticated;

REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated;

-- Supabase provides the postgres role for direct/server-side PostgreSQL connections.
-- The Node.js DATABASE_URL should use postgres or an explicitly approved backend role
-- that has these same privileges and is not anon/authenticated.
GRANT ALL PRIVILEGES ON TABLE organizations, users, organization_members, specialists,
  appointments, posts, post_likes, replies, routine_logs,
  disability_checklist, therapist_profiles, therapist_qualifications,
  therapist_availability, therapist_blocked_dates, organization_services,
  organization_details, appointment_slots, progress_notes, messages,
  verification_documents, community_reports, resources, audit_logs, events,
  event_registrations, admin_users, deleted_content, admin_activity, document_file_cleanup,
  organization_invitations, platform_settings
TO postgres;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE organizations, users, organization_members, specialists,
  appointments, posts, post_likes, replies, routine_logs,
  disability_checklist, therapist_profiles, therapist_qualifications,
  therapist_availability, therapist_blocked_dates, organization_services,
  organization_details, appointment_slots, progress_notes, messages,
  verification_documents, community_reports, resources, audit_logs, events,
  event_registrations, admin_users, deleted_content, admin_activity, document_file_cleanup,
  organization_invitations, platform_settings
TO asha_backend;

GRANT SELECT ON TABLE comments TO postgres;
GRANT SELECT ON TABLE comments TO asha_backend;

GRANT USAGE ON SCHEMA public TO postgres;
GRANT USAGE ON SCHEMA public TO asha_backend;

GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO postgres;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO asha_backend;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO asha_backend;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO asha_backend;

DO $policy$
DECLARE
  application_table text;
  application_tables text[] := ARRAY[
    'organizations', 'users', 'organization_members', 'specialists',
    'appointments', 'posts', 'post_likes', 'replies', 'routine_logs',
    'disability_checklist', 'therapist_profiles', 'therapist_qualifications',
    'therapist_availability', 'therapist_blocked_dates', 'organization_services',
    'organization_details', 'appointment_slots', 'progress_notes', 'messages',
    'verification_documents', 'community_reports', 'resources', 'audit_logs',
    'events', 'event_registrations', 'admin_users', 'deleted_content',
    'admin_activity', 'document_file_cleanup', 'organization_invitations',
    'platform_settings'
  ];
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'asha_backend'
  ) THEN
    RAISE EXCEPTION 'asha_backend role must exist before fresh_supabase_schema.sql is executed';
  END IF;

  FOREACH application_table IN ARRAY application_tables LOOP
    EXECUTE format(
      'CREATE POLICY asha_backend_all_%I ON public.%I FOR ALL TO asha_backend USING (true) WITH CHECK (true)',
      application_table,
      application_table
    );
  END LOOP;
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

-- Sets the organization when an appointment is booked, whatever the caller sends,
-- and keeps it from changing. The exceptions are resolving an appointment marked for
-- review, and the organization being deleted, which marks its appointments for review.
CREATE OR REPLACE FUNCTION public.set_appointment_organization()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $function$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.organization_id := (
      SELECT u.organization_id FROM public.users u
      WHERE u.id = NEW.therapist_id AND u.role = 'therapist'
    );
    NEW.organization_review := NULL;
  ELSIF NEW.organization_id IS NOT DISTINCT FROM OLD.organization_id THEN
    NULL;
  ELSIF OLD.organization_review IS NOT NULL THEN
    NEW.organization_review := NULL;
  ELSIF NEW.organization_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM public.organizations o WHERE o.id = OLD.organization_id) THEN
    NEW.organization_review := 'organization_deleted';
  ELSE
    RAISE EXCEPTION 'The organization of appointment % cannot be changed', OLD.id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.set_appointment_organization() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE TRIGGER appointment_slots_set_organization
  BEFORE INSERT OR UPDATE OF organization_id ON public.appointment_slots
  FOR EACH ROW
  EXECUTE FUNCTION public.set_appointment_organization();

COMMIT;
