# Asha Nepal Fresh Supabase PostgreSQL Schema

This document accompanies `fresh_supabase_schema.sql`. It is a design for a new database and does not modify or execute any existing database.

## Design summary

- Application users keep integer `SERIAL` primary keys.
- Supabase Auth is linked to application users with `users.supabase_uid`. A matching email address never links or claims an account (see Account linking).
- Authentication and authorization remain enforced by the Express backend.
- Supabase browser database access is denied by RLS and no public policies are created.
- Existing route identifiers and legacy moderation fields are retained.
- Cascade deletes are limited to direct child records; moderated or audit records use `SET NULL` where appropriate.

## Table inventory

The schema contains 31 physical application tables plus one read-only `comments` compatibility view.

1. `organizations`
2. `users`
3. `organization_members`
4. `specialists`
5. `appointments`
6. `posts`
7. `post_likes`
8. `replies`
9. `routine_logs`
10. `disability_checklist`
11. `therapist_profiles`
12. `therapist_qualifications`
13. `therapist_availability`
14. `therapist_blocked_dates`
15. `organization_services`
16. `organization_details`
17. `appointment_slots`
18. `progress_notes`
19. `messages`
20. `verification_documents`
21. `community_reports`
22. `resources`
23. `audit_logs`
24. `events`
25. `event_registrations`
26. `admin_users`
27. `deleted_content`
28. `admin_activity`
29. `document_file_cleanup`
30. `organization_invitations`
31. `platform_settings`

## Table-by-table details

### organizations
Stores therapy centers and support organizations.

Key fields: `id`, `name`, `type`, `location`, `phone`, `email`, `description`, `avatar_url`, `city`, `state`, `created_at`.

Route dependencies:
- `/api/organizations`
- `/api/org-dashboard`
- `/api/org-appointments`
- `/api/org-events`
- `/api/org-reports`
- `/api/admin/organization-verification`

### users
Stores application profiles and role information. Supabase Auth accounts are mapped through `supabase_uid`.

Key fields: `id`, `name`, `email`, `supabase_uid`, `role`, `role_selected`, `organization_id`, `city`, `avatar_url`, banned fields, `created_at`.

Role values used by routes: `parent`, `therapist`, `admin`, `organization_admin`.

Route dependencies:
- `/api/auth/*`
- `/api/profile`
- every authenticated route
- `/api/admin/*`
- `/api/org-*`
- `/api/therapists`

### organization_members
Joins users to organizations and stores staff position and disable state.

Route dependencies:
- `/api/organizations/:id/members`
- `/api/org-dashboard/staff/*`
- `/api/organizations/:id/invite-therapist`

### specialists
Legacy specialist/therapy-center directory.

Uses `type` as the canonical field. Legacy API responses expose `type AS specialist_type` without duplicate synchronization.

Route dependencies:
- `/api/specialists`
- `/api/appointments`
- `/api/admin` legacy dashboard and therapist routes

### appointments
Legacy direct specialist appointment records.

Route dependencies:
- `/api/appointments`
- `/api/admin/dashboard`
- `/api/admin`

### posts
Community posts with both modern and legacy text fields.

`body` is canonical for community routes. The application writes `content` explicitly for legacy admin moderation routes; no trigger is required.

Route dependencies:
- `/api/community/posts`
- `/api/admin/posts`
- `/api/admin/reported-content`
- `/api/admin/dashboard`

### post_likes
Tracks one like per user/post.

Route dependencies:
- `/api/community/posts/:id/like`
- `/api/community/posts`

### replies
Canonical community reply records.

Route dependencies:
- `/api/community/posts/:id/replies`
- `/api/community/posts`

### comments compatibility view
A read-only view over `replies`; there is no duplicate comments table.

The view exposes `body AS content`, and moderation endpoints update `replies` directly.

The view is created `WITH (security_invoker = true)`. Queries through it run with the caller's privileges and are subject to RLS on `replies`, rather than running as the view owner (`postgres`) and bypassing RLS. `asha_backend` keeps working because it has `SELECT` on both `comments` and `replies` and an `asha_backend_all_replies` policy. `anon` and `authenticated` have no privileges on either object.

Route dependencies:
- `/api/admin/comments`
- `/api/admin/reported-content`

### routine_logs
Daily routine task completion.

Route dependencies:
- `/api/routine`

### disability_checklist
Disability checklist progress.

Route dependencies:
- `/api/disability-checklist`

### therapist_profiles
Therapist application profile and verification state.

`approval_notes`, `admin_notes`, `rejection_reason`, `rejected_at`, `revocation_reason` and `revoked_at` are private. The public `/api/therapists/:id/profile` endpoint returns an explicit list of public columns and must not use `SELECT tp.*`. Revoking verification also sets `is_verified = FALSE`.

`requested_documents`, `document_request_message` and `documents_requested_at` hold the latest document request. The therapist sees them through `/api/verification/status` while their status is `pending_documents`, so do not put private notes in the message.

Route dependencies:
- `/api/therapists/profile`
- `/api/therapists/:id/profile`
- `/api/verification`
- `/api/admin/therapist-verification`
- `/api/admin/dashboard`

### therapist_qualifications
Therapist qualifications and certificates.

Route dependencies:
- `/api/therapists/qualifications`
- `/api/admin/therapist-verification/:id/qualifications`

### therapist_availability
One availability row per therapist/day.

Route dependencies:
- `/api/therapists/availability`

### therapist_blocked_dates
One blocked date per therapist/date.

Route dependencies:
- `/api/therapists/block-dates`

### organization_services
Services offered by organizations.

Route dependencies:
- `/api/organizations/:id/services`
- `/api/org-dashboard`
- `/api/org-reports`

### organization_details
Detailed organization verification data.

Route dependencies:
- `/api/admin/organization-verification`
- `/api/org-dashboard`

### appointment_slots
Primary therapist/parent appointment workflow.

`organization_id` is the organization the appointment was booked under, or `NULL` for an independent therapist. A trigger sets it from the therapist's account when the row is inserted, ignoring any value sent, and refuses later changes. When a therapist changes organization, their existing appointments and progress notes therefore stay with the earlier one. Every organization query must filter on this column, never on the therapist's current organization.

`organization_review` says why the organization is unknown: `no_membership`, `booked_before_joining`, `membership_conflict` (set by migration 011) or `organization_deleted`. No organization can see these rows. `database/review_appointment_organizations.sql` lists them and explains how to settle one.

Route dependencies:
- `/api/appointments/request`
- `/api/appointments/therapist`
- `/api/appointments/parent`
- `/api/appointments/:id/status`
- `/api/org-appointments`
- `/api/org-dashboard`
- `/api/org-reports`
- `/api/therapist/appointments`

### progress_notes
Session observations and progress notes. An appointment can have several notes. `updated_at` is set by the route when a note is edited.

`PUT /api/therapist/appointments/:id/notes` changes one note only. `progress_note_id` selects the note to edit, and `null` adds a new note. If it is omitted, the appointment's only note is edited (or the first is created); if there are several, the request returns `409`. `GET /api/therapist/appointments/:id/details` returns the newest note, including its `id`.

Route dependencies:
- `/api/org-appointments/history`
- `/api/therapist/appointments`

### messages
Private user messaging. A message can be sent only between the therapist and the parent of an appointment in `appointment_slots`.

- `message_type` defaults to `general`. The application also uses `appointment`, `progress`, `urgent` and `follow_up_advice`. There is deliberately no `CHECK` constraint.
- `subject` is optional.
- `updated_at` is set by the route when a message is edited. There is deliberately no trigger, because marking a message as read would also change it.

Route dependencies:
- `/api/messages/*`
- `/api/therapists/messages/*`

### verification_documents
Supports both therapist and organization verification.

Exactly one owner is required:
- `user_id` for therapist documents
- `organization_id` for organization documents

Each row is either an external link (`document_url`) or a stored file (`storage_path`, `original_filename`, `mime_type`, `size_bytes`). Therapists can now only add stored files; older links are kept. Never return `storage_path` or `document_url` in a list: files are opened through the `/link` routes, which check permission and return a 60-second signed URL.

Route dependencies:
- `/api/verification`
- `/api/admin/therapist-verification`
- `/api/admin/organization-verification`

### document_file_cleanup
Stored files waiting to be removed. A trigger on `verification_documents` adds a row whenever a stored document is deleted, including when its user is deleted. The backend removes due files after each deletion, at startup and every 30 minutes, and keeps the row until removal succeeds.

### organization_invitations
People an organization has invited, by lower-case email. Inviting never changes an account. The person joins as a therapist only by accepting while logged in with that confirmed email; the row is then deleted.

Route dependencies:
- `/api/invitations`
- `/api/org-dashboard/staff/add-*` and `/api/org-dashboard/invitations`
- `/api/organizations/:id/invite-therapist`

### community_reports
Reports against posts or canonical replies. Exactly one target must be present:

- `post_id` for a post report
- `reply_id` for a reply report

Route dependencies:
- `/api/admin/reported-content`
- future community report routes

### resources
Published platform resources.

Route dependencies:
- `/api/admin/dashboard` statistics
- resource routes when implemented

### audit_logs
Immutable application action audit trail from the backend.

Route dependencies:
- `/api/admin/audit-logs`
- `/api/admin/dashboard/recent-activities`
- all admin mutation routes

### events
Organization workshops, campaigns, training, and events.

Route dependencies:
- `/api/org-events`
- `/api/org-dashboard`
- `/api/org-reports`

### event_registrations
Event attendance.

Route dependencies:
- `/api/org-reports`
- `/api/org-dashboard`

### admin_users
Explicit administrator registry. It remains compatible with legacy `users.role = admin` authorization.

Route dependencies:
- `adminRequired` middleware
- `/api/admin/*`

### deleted_content
Records deleted posts, comments, or replies.

Route dependencies:
- `/api/admin/posts/:id`
- `/api/admin/comments/:id`

### admin_activity
Legacy administrative activity records.

Route dependencies:
- `/api/admin/dashboard`
- legacy initialization script only

## Foreign-key relationship summary

- `users.organization_id → organizations.id`, `ON DELETE SET NULL`
- `users.banned_by → users.id`, `ON DELETE SET NULL`
- `organization_members.organization_id → organizations.id`, `ON DELETE CASCADE`
- `organization_members.user_id → users.id`, `ON DELETE CASCADE`
- `specialists.verified_by/rejected_by → users.id`, `ON DELETE SET NULL`
- `posts.user_id → users.id`, `ON DELETE CASCADE`
- `posts.moderated_by → users.id`, `ON DELETE SET NULL`
- `post_likes` cascades from both user and post
- `replies` cascades from post and user
- The `comments` compatibility view reads replies directly and has no physical cascade
- Therapist profile and qualification tables cascade from users
- Organization services/details cascade from organizations
- Appointment slots cascade from therapist and parent users
- `appointment_slots.organization_id → organizations.id`, `ON DELETE SET NULL`
- Verification documents cascade from their owner
- `audit_logs.admin_id → users.id`, `ON DELETE SET NULL`
- Events and event registrations cascade from organization/event
- `admin_users.user_id → users.id`, `ON DELETE CASCADE`
- `deleted_content.deleted_by → users.id`, `ON DELETE SET NULL`
- `admin_activity.admin_id → users.id`, `ON DELETE CASCADE`

## Cascade policy summary

Cascade deletes are used only for records that are meaningfully owned by or useless without their parent:

- Organization deletion removes organization members, services, details, documents, and events. Its appointments are kept and marked `organization_deleted`; the `REMOVE_ORGANIZATION` audit log entry lists them. Only a main administrator can do this.
- User deletion removes owned posts, likes, replies, routines, appointments, messages, and profiles. Only a main administrator can do this; moderators can turn accounts off, which keeps the records.
- Post deletion removes likes, replies, and reports tied to that post.
- Therapist or parent deletion removes appointment slots and progress notes.
- Organization or therapist document deletion follows its direct owner.

Set-null is used for moderation and audit attribution when the actor record is removed.

## Unique constraints

- `users.email`
- `users.supabase_uid`
- `organization_members(organization_id, user_id)`
- `post_likes(user_id, post_id)`
- `routine_logs(user_id, task_key, log_date)`
- `disability_checklist(user_id, item_key)`
- `therapist_profiles.user_id`
- `therapist_availability(user_id, day_of_week)`
- `therapist_blocked_dates(user_id, block_date)`
- `organization_details.organization_id`
- `event_registrations(event_id, user_id)`
- `admin_users.user_id`

## RLS security plan

The SQL enables RLS on every application table and creates no policies for `anon` or `authenticated`.

It creates explicit `asha_backend` policies that allow the server role to read and write application tables. These policies are intentionally not public. The browser must never access PostgreSQL directly.

`anon` and `authenticated` receive no table privileges. The Express backend remains authoritative.

Default privileges for future objects: Supabase grants `anon` and `authenticated` access to every new table, sequence and function that `postgres` creates in `public`. The schema script revokes those defaults (`ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ...`) before creating any objects, and also revokes existing sequence privileges from both roles. `asha_backend` default grants (CRUD on tables, `USAGE, SELECT, UPDATE` on sequences) and `service_role` defaults are unchanged.

Limitation: PostgreSQL grants `EXECUTE` on new functions to `PUBLIC` through a global default that cannot be revoked per schema. The application's two trigger functions do this; any function added to `public` later must run `REVOKE EXECUTE ON FUNCTION ... FROM PUBLIC, anon, authenticated;`. Objects created by roles other than `postgres` (for example `supabase_admin`) are not covered by these defaults.

Backend authorization:

- Supabase access tokens are validated by the backend.
- The backend maps `supabase_uid` to integer application IDs.
- The backend applies role and organization authorization.
- Server-side database access uses `DATABASE_URL` with the `asha_backend` role; `postgres` is used only for schema setup.
- Supabase service-role administration remains server-side only.

Future Supabase browser access should use narrowly scoped policies based on `auth.uid()` and Supabase identity mapping. No broad public policy is proposed.

## Required migration-file updates

For a fresh database, use the consolidated file rather than running all existing migrations sequentially.

A database created from an earlier version of `fresh_supabase_schema.sql` needs `migrations/007_therapist_messages_notes_columns.sql`. Run it once in the Supabase SQL Editor as `postgres`, before deploying the matching backend, then run `database/verify_fresh_database.sql`. It adds columns to `therapist_profiles`, `messages` and `progress_notes`, and is safe to re-run. Then run `migrations/008_therapist_document_requests.sql` the same way; it adds the document request columns to `therapist_profiles`. Then run `migrations/009_private_verification_documents.sql`, which adds private file storage and sets its own grants and RLS policy. Then run `migrations/010_account_and_organization_security.sql`, which adds `users.deactivated_at` and `organization_invitations`; without it the backend refuses every login. Then run `migrations/011_appointment_organization.sql`, which records the organization of every appointment; run `database/preview_appointment_organizations.sql` before it and `database/review_appointment_organizations.sql` after it. Then run `migrations/012_platform_settings.sql`, which adds the `platform_settings` table with its own grants and RLS policy; until then the backend uses default settings. Existing grants and RLS policies cover the new columns, so no permission changes are needed.

Recommended code changes:

1. `server/db.js` verifies Supabase TLS with the Supabase CA certificate (done; see Backend SSL configuration).
2. Keep legacy comment endpoints mapped to `replies`.
3. Retain `comments` as a read-only view only for compatibility.
4. Replace schema initialization scripts that use destructive SQL or omit tables.
5. Keep migrations `005` and `006` unchanged as historical migration artifacts.

## Environment requirements

Backend:
- `DATABASE_URL`
- `DATABASE_CA_CERT` or `DATABASE_CA_CERT_PATH` (required for Supabase; set only one)
- `SUPABASE_URL`
- `SUPABASE_ANON_KEY`
- `SUPABASE_SERVICE_ROLE_KEY` (use an `sb_secret_...` key; backend only)
- `CLIENT_ORIGIN`
- `PORT`
- `NODE_ENV`
- `EMAIL_USER`
- `EMAIL_PASSWORD`
- `EMAIL_FROM`
- `DOCUMENT_RETENTION_DAYS` (optional, default `0`: days to keep stored documents after a listing or user is removed)

Frontend:
- `VITE_SUPABASE_URL`
- `VITE_SUPABASE_ANON_KEY`
- `VITE_API_URL`

## Private document storage

Create a Supabase Storage bucket named `therapist-verification-documents` with **Public bucket off**, a 10 MB file size limit, and the MIME types `application/pdf, image/jpeg, image/png`. Do not add storage policies: only the backend's secret key may reach the bucket. The backend refuses uploads if the bucket is missing or public.

Documents can be opened by their owner, by main administrators (`users.role = 'admin'` or `admin_users.role = 'super_admin'`) and by administrators whose `admin_users.permissions` has `therapist_verify: true`. Banned users are refused.

## Account linking

An account is identified only by `users.supabase_uid`. If someone signs in with an email that belongs to an account with no login, or with a different login, the API returns `409 ACCOUNT_NOT_LINKED`. A main administrator connects a login in User Management, which either emails an invitation or links a User UID they have confirmed with the person.

The first main administrator must be linked in the SQL Editor, using the User UID from Supabase **Authentication > Users**:

```sql
UPDATE users SET supabase_uid = 'USER-UID' WHERE id = 0 /* account id */ AND supabase_uid IS NULL;
```

## Access rules

- `authRequired` refuses banned (`users.banned`) and deactivated (`users.deactivated_at`) accounts on every endpoint that needs a login.
- A role is chosen once, at registration. After that only an administrator can change it.
- Accounts of administrators, including moderators, can be changed only by a main administrator.
- Therapist verification decisions need `admin_users.permissions.therapist_verify`, or a main administrator.
- Route files use `lib/router.js` instead of `express.Router()`, so that errors cannot stop the server and malformed IDs return 404.
- `npm test` checks these rules. It needs PostgreSQL installed locally and creates its own temporary database.

## Verification checklist

After schema execution, verify:

- All 31 physical tables and the `comments` compatibility view exist.
- No existing rows or destructive SQL were used.
- RLS is enabled on every physical table.
- `anon` and `authenticated` have no table, view or sequence privileges, and no default privileges for future objects in `public`.
- `asha_backend` does not have `BYPASSRLS`, `SUPERUSER`, `CREATEDB` or `CREATEROLE`.
- `comments` exists as a view with `security_invoker=true`.
- Every `id` sequence grants `USAGE`, `SELECT` and `UPDATE` to `asha_backend`.
- Foreign keys are present and no migration SQL is broken.
- `users.supabase_uid` and `role_selected` exist.
- `messages.read_at` exists.
- In `verify_fresh_database.sql`, the migration column query returns 18 rows, all with `column_ok = true`, and every column of the last two queries is true.
- Posts can be created using `title/body` and expose `content` consistently.
- Legacy comment moderation updates `replies.flagged` directly.
- Deleting a legacy comment API target deletes the corresponding reply.
- The backend PostgreSQL role can INSERT and obtain SERIAL generated IDs.
- Therapist documents require a user owner.
- Organization documents require an organization owner.
- Organization members, appointment slots, events, and messages work.
- Admin and Supabase service-role paths work through the backend.
- Browser Supabase Data API access is denied where private tables are involved.

## Remaining uncertainties

- Whether legacy `posts.content` and `posts.body` can be fully unified after route cleanup.
- Whether `admin_activity` and `deleted_content` remain application dependencies.
- Whether `resources` are actively used by routes beyond dashboard statistics.
- Supabase pooler and SSL certificate settings are deployment configuration, not schema issues.

## Backend PostgreSQL role

Use `asha_backend` for normal Render application connections. It must be `NOSUPERUSER`, `NOCREATEDB`, `NOCREATEROLE`, and `NOBYPASSRLS`.

The role receives:

- `USAGE` on `public`.
- `SELECT`, `INSERT`, `UPDATE`, and `DELETE` on all 31 application tables.
- `SELECT` on the `comments` compatibility view.
- `USAGE`, `SELECT`, and `UPDATE` on public sequences.
- Server-only RLS policies for application tables.

The `postgres` role remains the administrative role used to create the schema and backend role.

Do not use the Supabase service-role key as a PostgreSQL password or browser credential.

## Exact Supabase SQL Editor execution order

1. Create the fresh Supabase project.
2. Open Supabase **SQL Editor** and confirm the administrative role is `postgres`.
3. Copy `database/asha_backend_role_supabase.sql` into SQL Editor.
4. Replace `REPLACE_WITH_A_STRONG_UNIQUE_PASSWORD` with the new database role password. PostgreSQL single-quote escaping is required if the password contains a `'` character.
5. Do not save the populated SQL file in source control or commit it.
6. Execute the role script as `postgres`.
7. Run `fresh_supabase_schema.sql` as `postgres`.
8. Run `database/verify_fresh_database.sql` using a read-only SQL Editor session.
9. In Supabase, open **Connect** and choose the **Session pooler** connection string. Copy the hostname and project reference from there; do not guess or construct them. The dashboard shows the string for `postgres`; change only the username part for the backend role (see Session Pooler connection).
10. Configure Render `DATABASE_URL` with that Session Pooler URI for `asha_backend`.
11. Download the Supabase CA certificate and configure `DATABASE_CA_CERT` or `DATABASE_CA_CERT_PATH` (see Backend SSL configuration).
12. Verify SSL and backend table/sequence privileges before deploying.

## Session Pooler connection

- The Session Pooler uses port `5432`. Port `6543` is the Transaction Pooler, which is not used by this backend.
- The username for the backend role must be `asha_backend.PROJECT_REF`, where `PROJECT_REF` is the project reference shown in the Supabase connection string. A plain `asha_backend` username is rejected by the pooler.
- The URI has the form `postgresql://asha_backend.PROJECT_REF:PASSWORD@POOLER_HOST:5432/postgres`. Take `POOLER_HOST` and `PROJECT_REF` exactly from Supabase **Connect → Session pooler**; the pooler hostname depends on the project's region.
- Percent-encode special characters in the password inside the URI.
- Do not add `sslmode`, `sslrootcert` or other SSL parameters to `DATABASE_URL`. `server/db.js` removes them, logs a warning, and configures SSL itself.

## Backend SSL configuration

`server/db.js` always verifies the server certificate (`rejectUnauthorized: true`) for non-local hosts. Supabase certificates are issued by the Supabase root CA, which is not in Node's default trust store, so the CA certificate must be supplied:

1. Download the CA certificate from Supabase **Database settings → SSL Configuration**.
2. Provide it through exactly one of:
   - `DATABASE_CA_CERT`: the PEM contents. Literal `\n` sequences are converted to newlines, so a single-line value works in hosting dashboards.
   - `DATABASE_CA_CERT_PATH`: an absolute path to the PEM file, for example a Render secret file.
3. Do not commit the certificate file.

Startup fails with a clear error if both variables are set, the file cannot be read, or the value is not a PEM certificate. A warning is logged if a Supabase host is used without a CA certificate. Local hosts (`localhost`, `127.0.0.1`, `::1`) connect without SSL, as before.

Do not run `schema.sql`, `scripts/initDb.js`, migrations `001` to `006`, or seed scripts against the fresh database. Migrations `007` to `012` are the exceptions for databases created before their columns were added to `fresh_supabase_schema.sql`.

The older psql-only role script remains a local alternative and should not be pasted into Supabase SQL Editor.
