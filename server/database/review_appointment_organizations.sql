-- Read-only. Lists the appointments whose organization is unknown, after migration
-- 011. No organization can see them; the therapist and the parent still can.
-- Names and emails are deliberately left out.
--
-- organization_deleted means the organization was removed from Asha afterwards. The
-- other reasons are explained in preview_appointment_organizations.sql.

SELECT
  a.id AS appointment_id,
  a.organization_review AS review_reason,
  a.therapist_id,
  a.parent_id,
  a.appointment_date,
  a.status,
  a.created_at AS booked_at,
  u.organization_id AS therapist_organization_now,
  o.name AS therapist_organization_name,
  m.joined_at AS therapist_joined_at,
  (SELECT COUNT(*) FROM public.progress_notes n WHERE n.appointment_id = a.id) AS therapy_notes,
  -- Known only if the organization was deleted by a backend that records it.
  (SELECT l.changes->>'name' FROM public.audit_logs l
   WHERE l.action = 'REMOVE_ORGANIZATION' AND a.organization_review = 'organization_deleted'
     AND l.changes->'appointments_for_review' @> to_jsonb(a.id)
   ORDER BY l.id DESC LIMIT 1) AS deleted_organization
FROM public.appointment_slots a
LEFT JOIN public.users u ON u.id = a.therapist_id
LEFT JOIN public.organizations o ON o.id = u.organization_id
LEFT JOIN public.organization_members m ON m.user_id = u.id AND m.organization_id = u.organization_id
WHERE a.organization_review IS NOT NULL
ORDER BY a.organization_review, a.therapist_id, a.created_at;

-- To settle one, use evidence from outside the database, such as the organization's
-- own records. There is no page or API for this: only someone who can run SQL as
-- postgres should do it. It can be done only once: an assigned organization cannot be
-- changed, and it will see the client's details and therapy notes.
--
-- Copy one statement and replace every value: 345 is the appointment, 7 is your own id
-- in users, 12 and 'Exact name' are the organization. Both must match. Each statement
-- also adds an audit log entry and returns it; no row means that nothing was changed.
--
-- Booked under organization 12:
--   WITH settled AS (
--     UPDATE public.appointment_slots a SET organization_id = o.id
--     FROM public.organizations o, public.appointment_slots old
--     WHERE a.id = 345 AND old.id = a.id AND a.organization_review IS NOT NULL
--       AND o.id = 12 AND o.name = 'Exact name'
--     RETURNING a.id, a.organization_id, old.organization_review AS reason
--   )
--   INSERT INTO public.audit_logs (admin_id, action, entity_type, entity_id, changes)
--   SELECT 7, 'SETTLE_APPOINTMENT_ORGANIZATION', 'appointment_slots', id,
--          jsonb_build_object('organization_id', organization_id, 'reason', reason)
--   FROM settled
--   RETURNING entity_id AS appointment_id, changes;
--
-- Booked while the therapist was independent:
--   WITH settled AS (
--     UPDATE public.appointment_slots a SET organization_review = NULL
--     FROM public.appointment_slots old
--     WHERE a.id = 345 AND old.id = a.id AND a.organization_review IS NOT NULL
--     RETURNING a.id, a.organization_id, old.organization_review AS reason
--   )
--   INSERT INTO public.audit_logs (admin_id, action, entity_type, entity_id, changes)
--   SELECT 7, 'SETTLE_APPOINTMENT_ORGANIZATION', 'appointment_slots', id,
--          jsonb_build_object('organization_id', organization_id, 'reason', reason)
--   FROM settled
--   RETURNING entity_id AS appointment_id, changes;
