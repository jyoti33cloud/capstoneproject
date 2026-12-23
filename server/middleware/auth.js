const pool = require('../db');
const { getSupabaseAuthClient } = require('../lib/supabase');
const { sendWelcomeEmail } = require('../services/emailService');

let roleSelectionColumnAvailable;

async function hasRoleSelectionColumn() {
  if (roleSelectionColumnAvailable !== undefined) return roleSelectionColumnAvailable;
  const { rows } = await pool.query(`
    SELECT EXISTS (
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name = 'users'
        AND column_name = 'role_selected'
    ) AS available
  `);
  roleSelectionColumnAvailable = Boolean(rows[0]?.available);
  return roleSelectionColumnAvailable;
}

async function getOrCreateAppUser(authUser) {
  const roleColumnAvailable = await hasRoleSelectionColumn();
  const selectState = roleColumnAvailable
    ? `SELECT id, name, email, avatar_url, role, organization_id, role_selected
       FROM users WHERE supabase_uid = $1`
    : `SELECT id, name, email, avatar_url, role, organization_id
       FROM users WHERE supabase_uid = $1`;

  const { rows: linkedUsers } = await pool.query(selectState, [authUser.id]);
  if (linkedUsers.length) {
    const linked = linkedUsers[0];
    if (!roleColumnAvailable) {
      linked.role_selected = linked.role && linked.role !== 'parent';
    }
    return linked;
  }

  const email = authUser.email;
  if (!email) throw new Error('Supabase account must have an email address');

  const metadata = authUser.user_metadata || {};
  const name = metadata.name || metadata.full_name || email.split('@')[0];
  const avatar = metadata.avatar_url || metadata.picture || null;
  const existing = await pool.query(
    'SELECT id, supabase_uid, role FROM users WHERE LOWER(email) = LOWER($1)',
    [email]
  );

  if (existing.rowCount) {
    if (existing.rows[0].supabase_uid && existing.rows[0].supabase_uid !== authUser.id) {
      throw new Error('This email is already linked to another Supabase account');
    }

    const updateQuery = roleColumnAvailable
      ? `UPDATE users SET supabase_uid = $1
         WHERE id = $2
         RETURNING id, name, email, avatar_url, role, organization_id, role_selected`
      : `UPDATE users SET supabase_uid = $1
         WHERE id = $2
         RETURNING id, name, email, avatar_url, role, organization_id`;
    const { rows } = await pool.query(updateQuery, [authUser.id, existing.rows[0].id]);
    const existingUser = rows[0];
    if (!roleColumnAvailable) {
      existingUser.role_selected = existingUser.role && existingUser.role !== 'parent';
    }
    return existingUser;
  }

  const insertQuery = roleColumnAvailable
    ? `INSERT INTO users (name, email, supabase_uid, avatar_url, role, role_selected, city)
       VALUES ($1, $2, $3, $4, 'parent', FALSE, $5)
       RETURNING id, name, email, avatar_url, role, organization_id, role_selected`
    : `INSERT INTO users (name, email, supabase_uid, avatar_url, role, city)
       VALUES ($1, $2, $3, $4, 'parent', $5)
       RETURNING id, name, email, avatar_url, role, organization_id`;
  const { rows } = await pool.query(insertQuery,
    [name, email, authUser.id, avatar, metadata.city || null]);
  const createdUser = rows[0];
  if (!roleColumnAvailable) createdUser.role_selected = false;
  sendWelcomeEmail(email, name);
  return createdUser;
}

async function authRequired(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) {
    return res.status(401).json({ error: 'Missing token' });
  }

  try {
    const { data: { user }, error } = await getSupabaseAuthClient().auth.getUser(token);
    if (error || !user) {
      return res.status(401).json({ error: 'Invalid or expired Supabase session' });
    }
    const appUser = await getOrCreateAppUser(user);
    req.user = {
      ...appUser,
      organization_id: appUser.organization_id ?? null,
      role_selected: appUser.role_selected === true
    };
    req.supabaseUser = user;
    next();
  } catch (error) {
    console.error('Supabase auth error:', error.message);
    return res.status(503).json({ error: 'Unable to validate Supabase session' });
  }
}

async function isAuthorizedAdmin(req, res, next) {
  try {
    if (req.user?.role === 'admin') return next();

    const { rows } = await pool.query(
      'SELECT role FROM admin_users WHERE user_id = $1 LIMIT 1',
      [req.user.id]
    );
    if (rows.length) return next();

    return res.status(403).json({ error: 'Admin access required' });
  } catch (error) {
    console.error('Admin authorization error:', error.message);
    return res.status(500).json({ error: 'Unable to verify admin access' });
  }
}

module.exports = { authRequired, getOrCreateAppUser, isAuthorizedAdmin };
