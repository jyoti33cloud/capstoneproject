-- Records on every appointment the organization it was booked under, so that a
-- therapist who changes organization leaves existing appointments and notes behind.
-- For a database already created from fresh_supabase_schema.sql; new databases do
-- not need this file.
--
-- Run as the postgres role, after migration 010 and BEFORE deploying the matching
-- backend. The previous backend keeps working after it. Safe to re-run: existing
-- appointments are assigned only the first time. No row is removed, and only the
-- two new columns are filled in.
--
-- To see what it will do first, run database/preview_appointment_organizations.sql.
-- Afterwards, run database/review_appointment_organizations.sql.

BEGIN;

-- Fail quickly instead of queueing behind long-running queries.
SET LOCAL lock_timeout = '10s';

-- Nobody can join or leave an organization, or book, until this has finished.
LOCK TABLE public.users, public.organization_members IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public.appointment_slots IN ACCESS EXCLUSIVE MODE;

DO $backfill$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'appointment_slots'
      AND column_name = 'organization_id'
  ) THEN
    RETURN; -- Already assigned. Later memberships say nothing about old bookings.
  END IF;

  ALTER TABLE public.appointment_slots
    ADD COLUMN organization_id INTEGER
      CONSTRAINT appointment_slots_organization_id_fkey
      REFERENCES public.organizations(id) ON DELETE SET NULL,
    ADD COLUMN organization_review VARCHAR(30);

  -- Leaving an organization deletes the membership, so the only reliable evidence is
  -- a therapist's single current membership, for bookings made after it began.
  -- Anything else, including a therapist whose account is missing, is marked for
  -- review and is visible to no organization.
  -- Keep this rule the same as in database/preview_appointment_organizations.sql.
  WITH evidence AS (
    SELECT a.id, a.created_at, u.id AS account_id, u.role,
           u.organization_id AS account_organization,
           COUNT(m.id) AS memberships,
           MIN(m.organization_id) AS member_organization,
           MIN(m.joined_at) AS joined_at
    FROM public.appointment_slots a
    LEFT JOIN public.users u ON u.id = a.therapist_id
    LEFT JOIN public.organization_members m ON m.user_id = a.therapist_id
    GROUP BY a.id, a.created_at, u.id, u.role, u.organization_id
  ), outcome AS (
    SELECT id, member_organization,
           CASE
             WHEN account_id IS NULL THEN 'membership_conflict'
             WHEN memberships = 0 AND account_organization IS NULL THEN 'no_membership'
             WHEN memberships <> 1 OR role <> 'therapist'
               OR account_organization IS DISTINCT FROM member_organization THEN 'membership_conflict'
             WHEN created_at < joined_at THEN 'booked_before_joining'
           END AS review
    FROM evidence
  )
  UPDATE public.appointment_slots a
  SET organization_id = CASE WHEN o.review IS NULL THEN o.member_organization END,
      organization_review = o.review
  FROM outcome o
  WHERE o.id = a.id;
END;
$backfill$;

DO $constraint$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'appointment_slots_organization_review_check'
      AND conrelid = 'public.appointment_slots'::regclass
  ) THEN
    ALTER TABLE public.appointment_slots
      ADD CONSTRAINT appointment_slots_organization_review_check CHECK (
        organization_review IS NULL
        OR (organization_id IS NULL AND organization_review IN (
          'no_membership', 'membership_conflict', 'booked_before_joining', 'organization_deleted'))
      );
  END IF;
END;
$constraint$;

CREATE INDEX IF NOT EXISTS idx_appointment_slots_organization_date
  ON public.appointment_slots(organization_id, appointment_date);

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

-- Result: how many appointments have an organization, and how many need review.
SELECT
  CASE
    WHEN organization_id IS NOT NULL THEN 'assigned to an organization'
    WHEN organization_review IS NULL THEN 'booked with an independent therapist'
    ELSE 'needs review: ' || organization_review
  END AS outcome,
  COUNT(*) AS appointments
FROM public.appointment_slots
GROUP BY 1
ORDER BY 1;
