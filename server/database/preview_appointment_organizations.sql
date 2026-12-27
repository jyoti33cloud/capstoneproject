-- Read-only. Shows what migration 011 will do with each existing appointment.
-- Run it BEFORE the migration. Names and emails are deliberately left out.
--
-- review_reason is empty when the appointment will be assigned to organization_id.
-- Otherwise it will be marked for review and no organization will see it:
--   no_membership          the therapist has no organization now; an earlier one
--                          would have left no record
--   booked_before_joining  booked before the therapist joined their organization
--   membership_conflict    the therapist's account and membership records disagree,
--                          or the therapist's account is missing
-- Keep this rule the same as in migrations/011_appointment_organization.sql.

WITH evidence AS (
  SELECT a.id, a.therapist_id, a.appointment_date, a.status, a.created_at,
         u.id AS account_id, u.role,
         u.organization_id AS account_organization,
         COUNT(m.id) AS memberships,
         MIN(m.organization_id) AS member_organization,
         MIN(m.joined_at) AS joined_at
  FROM public.appointment_slots a
  LEFT JOIN public.users u ON u.id = a.therapist_id
  LEFT JOIN public.organization_members m ON m.user_id = a.therapist_id
  GROUP BY a.id, u.id, u.role, u.organization_id
), outcome AS (
  SELECT *,
         CASE
           WHEN account_id IS NULL THEN 'membership_conflict'
           WHEN memberships = 0 AND account_organization IS NULL THEN 'no_membership'
           WHEN memberships <> 1 OR role <> 'therapist'
             OR account_organization IS DISTINCT FROM member_organization THEN 'membership_conflict'
           WHEN created_at < joined_at THEN 'booked_before_joining'
         END AS review_reason
  FROM evidence
)
SELECT
  id AS appointment_id,
  review_reason,
  CASE WHEN review_reason IS NULL THEN member_organization END AS organization_id,
  therapist_id,
  appointment_date,
  status,
  created_at AS booked_at,
  account_organization AS therapist_organization_now,
  joined_at AS therapist_joined_at,
  COUNT(*) OVER (PARTITION BY review_reason) AS appointments_with_this_outcome
FROM outcome
ORDER BY review_reason NULLS LAST, therapist_id, created_at;
