-- Additive migration for role-selection onboarding.
-- Existing users are marked as having completed role selection.
-- New application rows must explicitly set role_selected = FALSE.

ALTER TABLE users ADD COLUMN IF NOT EXISTS role_selected BOOLEAN;

UPDATE users
SET role_selected = TRUE
WHERE role_selected IS NULL;

ALTER TABLE users
ALTER COLUMN role_selected SET DEFAULT FALSE;

ALTER TABLE users
ALTER COLUMN role_selected SET NOT NULL;

CREATE INDEX IF NOT EXISTS idx_users_role_selected ON users(role_selected);
