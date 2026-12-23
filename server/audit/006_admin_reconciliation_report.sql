-- Read-only administrator reconciliation report.
-- Run against a backup/read replica or staging copy first.
-- This does not create, update, delete, or remove any account permissions.

SELECT
  u.id AS user_id,
  u.email,
  u.name,
  u.role AS users_role,
  au.role AS admin_users_role,
  CASE
    WHEN u.role = 'admin' AND au.user_id IS NOT NULL THEN 'present_in_both'
    WHEN u.role = 'admin' THEN 'legacy_role_only'
    WHEN au.user_id IS NOT NULL THEN 'admin_registry_only'
    ELSE 'not_admin'
  END AS reconciliation_status
FROM users u
LEFT JOIN admin_users au ON au.user_id = u.id
WHERE u.role = 'admin' OR au.user_id IS NOT NULL
ORDER BY reconciliation_status, u.id;

SELECT
  COUNT(*) FILTER (WHERE u.role = 'admin' AND au.user_id IS NULL) AS legacy_role_only_count,
  COUNT(*) FILTER (WHERE au.user_id IS NOT NULL AND u.role <> 'admin') AS registry_only_count,
  COUNT(*) FILTER (WHERE u.role = 'admin' AND au.user_id IS NOT NULL) AS present_in_both_count
FROM users u
LEFT JOIN admin_users au ON au.user_id = u.id
WHERE u.role = 'admin' OR au.user_id IS NOT NULL;
