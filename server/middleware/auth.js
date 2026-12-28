const pool = require('../db');
const { getSupabaseAuthClient } = require('../lib/supabase');
const { limitRequests } = require('../lib/rateLimits');
const { sendWelcomeEmail } = require('../services/emailService');

let roleSelectionColumnAvailable;

class AccountNotLinkedError extends Error {
  constructor() {
    super('An Asha account already exists for this email but is not connected to this login. Please contact an Asha administrator.');
    this.code = 'ACCOUNT_NOT_LINKED';
  }
}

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
    ? `SELECT id, name, email, avatar_url, role, organization_id, role_selected,
              banned, deactivated_at
       FROM users WHERE supabase_uid = $1`
    : `SELECT id, name, email, avatar_url, role, organization_id,
              banned, deactivated_at
       FROM users WHERE supabase_uid = $1`;

  const findByUid = async () => {
    const { rows } = await pool.query(selectState, [authUser.id]);
    if (rows.length && !roleColumnAvailable) {
      rows[0].role_selected = rows[0].role && rows[0].role !== 'parent';
    }
    return rows[0];
  };

  const linked = await findByUid();
  if (linked) return linked;

  const email = authUser.email;
  if (!email) throw new Error('Supabase account must have an email address');

  const metadata = authUser.user_metadata || {};
  const name = metadata.name || metadata.full_name || email.split('@')[0];
  const avatar = metadata.avatar_url || metadata.picture || null;

  // Only supabase_uid identifies an account. A matching email proves nothing, so
  // an existing account is never claimed here; a main administrator links it
  // through POST /api/admin/users/:id/link-login.
  // The UID is looked up again in case another request has just created it.
  const existing = await pool.query('SELECT 1 FROM users WHERE LOWER(email) = LOWER($1)', [email]);
  if (existing.rowCount) {
    const justCreated = await findByUid();
    if (justCreated) return justCreated;
    throw new AccountNotLinkedError();
  }

  const insertQuery = roleColumnAvailable
    ? `INSERT INTO users (name, email, supabase_uid, avatar_url, role, role_selected, city)
       VALUES ($1, $2, $3, $4, 'parent', FALSE, $5)
       RETURNING id, name, email, avatar_url, role, organization_id, role_selected`
    : `INSERT INTO users (name, email, supabase_uid, avatar_url, role, city)
       VALUES ($1, $2, $3, $4, 'parent', $5)
       RETURNING id, name, email, avatar_url, role, organization_id`;
  let rows;
  try {
    ({ rows } = await pool.query(insertQuery,
      [name, email, authUser.id, avatar, metadata.city || null]));
  } catch (error) {
    if (error.code !== '23505') throw error;
    const justCreated = await findByUid();
    if (justCreated) return justCreated;
    throw new AccountNotLinkedError();
  }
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
    const { banned, deactivated_at: deactivatedAt, ...appUser } = await getOrCreateAppUser(user);
    if (banned || deactivatedAt) {
      return res.status(403).json({
        error: 'This account has been disabled. Please contact an Asha administrator.',
        code: 'ACCOUNT_DISABLED'
      });
    }
    req.user = {
      ...appUser,
      organization_id: appUser.organization_id ?? null,
      role_selected: appUser.role_selected === true
    };
    req.supabaseUser = user;
  } catch (error) {
    if (error instanceof AccountNotLinkedError) {
      return res.status(409).json({ error: error.message, code: error.code });
    }
    console.error('Supabase auth error:', error.message);
    return res.status(503).json({ error: 'Unable to validate Supabase session' });
  }
  return limitRequests(req, res, next);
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
