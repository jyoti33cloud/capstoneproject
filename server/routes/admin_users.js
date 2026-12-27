const router = require('../lib/router')();
const crypto = require('crypto');
const pool = require('../db');
const { authRequired, isAuthorizedAdmin: isAdmin } = require('../middleware/auth');
const {
  getAdminAccess, pageOf, protectAdministrators, refuseSelf, requireMainAdmin, requireUserManager
} = require('../middleware/adminPermissions');
const { getSupabaseAdminClient } = require('../lib/supabase');
const { RETENTION_DAYS, applyRetention, removeDueFilesQuietly } = require('../lib/documentStorage');

const MAIN_ADMIN_ONLY = 'Only a main administrator can do this';

// CREATE - Create user account manually
router.post('/create', authRequired, isAdmin, requireUserManager, async (req, res) => {
  const { name, email, password, role = 'parent', city } = req.body;

  if (!name || !email || !password || !role) {
    return res.status(400).json({ error: 'Name, email, password, and role required' });
  }

  if (password.length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters' });
  }

  if (!['parent', 'therapist', 'admin', 'organization_admin'].includes(role)) {
    return res.status(400).json({ error: 'Invalid role' });
  }

  try {
    if (role === 'admin' && !(await getAdminAccess(req.user)).isMainAdmin) {
      return res.status(403).json({ error: MAIN_ADMIN_ONLY });
    }

    const exists = await pool.query('SELECT 1 FROM users WHERE LOWER(email) = LOWER($1)', [email]);
    if (exists.rowCount) {
      return res.status(409).json({ error: 'Email already in use' });
    }

    const supabaseAdmin = getSupabaseAdminClient();
    const { data: authData, error: authError } = await supabaseAdmin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { name, city: city || '' }
    });
    if (authError) return res.status(400).json({ error: authError.message });

    let rows;
    try {
      ({ rows } = await pool.query(
        `INSERT INTO users (name, email, supabase_uid, role, role_selected, city, avatar_url, created_at)
         VALUES ($1, $2, $3, $4, TRUE, $5, $6, NOW())
         RETURNING id, name, email, role, role_selected, city, created_at`,
        [name, email, authData.user.id, role, city || null, null]
      ));
    } catch (error) {
      await supabaseAdmin.auth.admin.deleteUser(authData.user.id);
      throw error;
    }

    // Log admin action
    await pool.query(
      `INSERT INTO audit_logs (admin_id, action, entity_type, entity_id)
       VALUES ($1, $2, $3, $4)`,
      [req.user.id, 'CREATE_USER', 'users', rows[0].id]
    );

    res.status(201).json({ user: rows[0], message: 'User created successfully' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to create user' });
  }
});

// READ - Get all users with pagination and filters
router.get('/all', authRequired, isAdmin, requireUserManager, async (req, res) => {
  const { role, search } = req.query;
  const { limit, offset } = pageOf(req.query);

  try {
    let query = 'SELECT id, name, email, role, city, created_at, banned, deactivated_at FROM users WHERE 1=1';
    const params = [];

    if (role) {
      query += ` AND role = $${params.length + 1}`;
      params.push(role);
    }

    if (search) {
      query += ` AND (name ILIKE $${params.length + 1} OR email ILIKE $${params.length + 1})`;
      params.push(`%${search}%`);
    }

    query += ` ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
    params.push(limit, offset);

    const { rows } = await pool.query(query, params);

    // Get total count
    let countQuery = 'SELECT COUNT(*) as count FROM users WHERE 1=1';
    const countParams = [];

    if (role) {
      countQuery += ` AND role = $${countParams.length + 1}`;
      countParams.push(role);
    }

    if (search) {
      countQuery += ` AND (name ILIKE $${countParams.length + 1} OR email ILIKE $${countParams.length + 1})`;
      countParams.push(`%${search}%`);
    }

    const countResult = await pool.query(countQuery, countParams);

    res.json({
      users: rows,
      total: parseInt(countResult.rows[0].count),
      limit,
      offset
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch users' });
  }
});

// READ - Get single user profile
router.get('/:id/profile', authRequired, isAdmin, requireUserManager, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, name, email, role, city, avatar_url, created_at,
              supabase_uid IS NOT NULL AS login_linked
       FROM users WHERE id = $1`,
      [req.params.id]
    );

    if (!rows.length) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.json({ user: rows[0] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch user' });
  }
});

// UPDATE - Edit user details
router.put('/:id/update', authRequired, isAdmin, requireUserManager, protectAdministrators({ allowSelf: true }), async (req, res) => {
  const { name, email, city } = req.body;
  let providerEmailUpdate;

  try {
    let updates = [];
    let params = [];
    let paramIndex = 1;

    if (name) {
      updates.push(`name = $${paramIndex}`);
      params.push(name);
      paramIndex++;
    }

    if (email) {
      // Check if new email already exists
      const exists = await pool.query(
        'SELECT 1 FROM users WHERE LOWER(email) = LOWER($1) AND id != $2',
        [email, req.params.id]
      );
      if (exists.rowCount) {
        return res.status(409).json({ error: 'Email already in use' });
      }

      const { rows: currentUsers } = await pool.query(
        'SELECT email, supabase_uid FROM users WHERE id = $1',
        [req.params.id]
      );
      if (!currentUsers.length) return res.status(404).json({ error: 'User not found' });

      // Whoever controls the login email controls the account.
      const changesOthersEmail =
        email !== currentUsers[0].email && Number(req.params.id) !== Number(req.user.id);
      if (changesOthersEmail && !(await getAdminAccess(req.user)).isMainAdmin) {
        return res.status(403).json({ error: MAIN_ADMIN_ONLY });
      }

      if (currentUsers[0].supabase_uid && email !== currentUsers[0].email) {
        const { error: authError } = await getSupabaseAdminClient().auth.admin.updateUserById(
          currentUsers[0].supabase_uid,
          { email, email_confirm: true }
        );
        if (authError) return res.status(400).json({ error: authError.message });
        providerEmailUpdate = { id: currentUsers[0].supabase_uid, oldEmail: currentUsers[0].email };
      }
      updates.push(`email = $${paramIndex}`);
      params.push(email);
      paramIndex++;
    }

    if (city !== undefined) {
      updates.push(`city = $${paramIndex}`);
      params.push(city || null);
      paramIndex++;
    }

    if (updates.length === 0) {
      return res.status(400).json({ error: 'No fields to update' });
    }

    params.push(req.params.id);

    const { rows } = await pool.query(
      `UPDATE users SET ${updates.join(', ')} WHERE id = $${paramIndex}
       RETURNING id, name, email, role, city, created_at, supabase_uid IS NOT NULL AS login_linked`,
      params
    );

    // Log action
    await pool.query(
      `INSERT INTO audit_logs (admin_id, action, entity_type, entity_id, changes)
       VALUES ($1, $2, $3, $4, $5)`,
      [req.user.id, 'UPDATE_USER', 'users', req.params.id, JSON.stringify({ name, email, city })]
    );

    res.json({ user: rows[0], message: 'User updated successfully' });
  } catch (err) {
    if (providerEmailUpdate) {
      try {
        await getSupabaseAdminClient().auth.admin.updateUserById(providerEmailUpdate.id, {
          email: providerEmailUpdate.oldEmail,
          email_confirm: true
        });
        await pool.query('UPDATE users SET email = $1 WHERE id = $2', [providerEmailUpdate.oldEmail, req.params.id]);
      } catch (rollbackError) {
        console.error('Failed to roll back user email update:', rollbackError.message);
      }
    }
    console.error(err);
    res.status(500).json({ error: 'Failed to update user' });
  }
});

// UPDATE - Change user role
router.put('/:id/role', authRequired, isAdmin, requireUserManager, protectAdministrators(), async (req, res) => {
  const { role } = req.body;
  const validRoles = ['parent', 'therapist', 'admin', 'organization_admin'];

  if (!validRoles.includes(role)) {
    return res.status(400).json({ error: 'Invalid role' });
  }

  if (role === 'admin' && Number(req.params.id) === Number(req.user.id)) {
    return res.status(403).json({
      error: 'Administrator privileges cannot be self-assigned. Ask another authorized administrator.'
    });
  }

  try {
    const { isMainAdmin } = await getAdminAccess(req.user);
    if (role === 'admin' && !isMainAdmin) {
      return res.status(403).json({ error: MAIN_ADMIN_ONLY });
    }

    // Someone linked to an organization would, as its administrator, see all its
    // appointments, clients and therapy notes.
    const { rows } = await pool.query(
      `UPDATE users SET role = $1, role_selected = TRUE
       WHERE id = $2 AND (organization_id IS NULL OR $3)
       RETURNING id, name, email, role, role_selected`,
      [role, req.params.id, isMainAdmin || role !== 'organization_admin']
    );

    if (!rows.length) {
      const { rowCount } = await pool.query('SELECT 1 FROM users WHERE id = $1', [req.params.id]);
      return rowCount
        ? res.status(403).json({ error: 'Only a main administrator can make someone the administrator of an organization' })
        : res.status(404).json({ error: 'User not found' });
    }

    await pool.query(
      `INSERT INTO audit_logs (admin_id, action, entity_type, entity_id, changes)
       VALUES ($1, $2, $3, $4, $5)`,
      [req.user.id, 'CHANGE_ROLE', 'users', req.params.id, JSON.stringify({ new_role: role })]
    );

    res.json({ user: rows[0], message: 'User role updated' });
  } catch (err) {
    if (err.code === '42703') {
      return res.status(409).json({
        error: 'Role-selection migration is required before role changes can be saved'
      });
    }
    console.error(err);
    res.status(500).json({ error: 'Failed to update role' });
  }
});

// CREATE - Connect a login to an account that has none.
// Without supabase_uid, Supabase emails an invitation to the account's address.
// With supabase_uid, that existing login is connected; the administrator must
// first have confirmed with the person that it is theirs.
router.post('/:id/link-login', authRequired, isAdmin, requireMainAdmin, async (req, res) => {
  const uid = req.body?.supabase_uid;
  if (uid !== undefined && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(uid)) {
    return res.status(400).json({ error: 'That is not a valid Supabase User UID' });
  }

  try {
    const { rows } = await pool.query('SELECT email, name, supabase_uid FROM users WHERE id = $1', [req.params.id]);
    const account = rows[0];
    if (!account) return res.status(404).json({ error: 'User not found' });
    if (account.supabase_uid) return res.status(409).json({ error: 'This account already has a login' });

    const auth = getSupabaseAdminClient().auth.admin;
    let login;
    if (uid) {
      const { data, error } = await auth.getUserById(uid);
      login = data?.user;
      if (error || !login) return res.status(404).json({ error: 'No Supabase login has that User UID' });
      if (login.email?.toLowerCase() !== account.email.toLowerCase() || !login.email_confirmed_at) {
        return res.status(409).json({ error: "That login does not have this account's confirmed email address" });
      }
    } else {
      const { data, error } = await auth.inviteUserByEmail(account.email, {
        data: { name: account.name },
        redirectTo: process.env.CLIENT_ORIGIN ? `${process.env.CLIENT_ORIGIN}/auth/reset-password` : undefined
      });
      if (error) {
        const loginExists = error.code === 'email_exists' || error.status === 422;
        return res.status(loginExists ? 409 : 502).json(
          loginExists
            ? { error: 'A login already exists for this email address', code: 'LOGIN_EXISTS' }
            : { error: `The invitation could not be sent: ${error.message}` }
        );
      }
      login = data.user;
      // Someone may have registered this address without confirming it. Replace
      // any password they chose, so only the invitation gives access.
      const { error: passwordError } = await auth.updateUserById(login.id, {
        password: crypto.randomBytes(32).toString('base64url')
      });
      if (passwordError) throw passwordError;
    }

    const linked = await pool.query(
      'UPDATE users SET supabase_uid = $1 WHERE id = $2 AND supabase_uid IS NULL RETURNING id',
      [login.id, req.params.id]
    );
    if (!linked.rowCount) return res.status(409).json({ error: 'This account already has a login' });

    await pool.query(
      `INSERT INTO audit_logs (admin_id, action, entity_type, entity_id, changes)
       VALUES ($1, $2, 'users', $3, $4)`,
      [req.user.id, uid ? 'LINK_LOGIN' : 'INVITE_LOGIN', req.params.id, JSON.stringify({ supabase_uid: login.id })]
    );
    res.json({ message: uid ? 'Login connected' : `Invitation sent to ${account.email}` });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'That login is already connected to another account' });
    }
    console.error('Link login error:', err.message);
    res.status(500).json({ error: 'Failed to connect the login' });
  }
});

// UPDATE - Password reset is disabled; Supabase credentials are managed exclusively by the Supabase Auth provider.
router.put('/:id/reset-password', authRequired, isAdmin, async (_req, res) => {
  return res.status(403).json({
    error: 'Password reset is disabled. Use approved Supabase Auth password recovery procedures.'
  });
});

// UPDATE - Turn an account off or on. authRequired refuses accounts that are off.
function setAccountActive(active, action, message) {
  return async (req, res) => {
    const { rowCount } = await pool.query(
      `UPDATE users SET deactivated_at = ${active ? 'NULL' : 'COALESCE(deactivated_at, NOW())'} WHERE id = $1`,
      [req.params.id]
    );
    if (!rowCount) return res.status(404).json({ error: 'User not found' });

    await pool.query(
      `INSERT INTO audit_logs (admin_id, action, entity_type, entity_id)
       VALUES ($1, $2, $3, $4)`,
      [req.user.id, action, 'users', req.params.id]
    );
    return res.json({ message });
  };
}

router.put('/:id/deactivate', authRequired, isAdmin, requireUserManager, refuseSelf, protectAdministrators(),
  setAccountActive(false, 'DEACTIVATE_USER', 'User account deactivated'));

router.put('/:id/activate', authRequired, isAdmin, requireUserManager, protectAdministrators(),
  setAccountActive(true, 'ACTIVATE_USER', 'User account activated'));

// DELETE - Hard delete user
// Refused for anyone with appointments or therapy notes, which would be deleted too:
// their account can be turned off, which keeps them.
router.delete('/:id/delete', authRequired, isAdmin, requireMainAdmin, async (req, res) => {
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    // Locked first, so that no appointment can be booked in between.
    await client.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [req.params.id]);
    const { rows: [{ has_records: hasRecords }] } = await client.query(
      `SELECT EXISTS (SELECT 1 FROM appointment_slots WHERE therapist_id = $1 OR parent_id = $1)
           OR EXISTS (SELECT 1 FROM progress_notes WHERE therapist_id = $1 OR parent_id = $1) AS has_records`,
      [req.params.id]
    );
    if (hasRecords) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: 'This person has appointments or therapy notes, which must be kept. Deactivate the account instead.'
      });
    }
    await applyRetention(client);
    const documents = await client.query(
      'SELECT COUNT(*)::int AS count FROM verification_documents WHERE user_id = $1',
      [req.params.id]
    );
    // Deleting the user deletes their documents; a trigger queues stored files.
    const { rows } = await client.query(
      `DELETE FROM users WHERE id = $1 RETURNING id, name, email`,
      [req.params.id]
    );

    if (!rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'User not found' });
    }

    // Log action
    await client.query(
      `INSERT INTO audit_logs (admin_id, action, entity_type, entity_id, changes)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        // An administrator deleting their own account no longer exists to refer to.
        Number(req.params.id) === Number(req.user.id) ? null : req.user.id,
        'DELETE_USER', 'users', req.params.id,
        JSON.stringify({ documents_deleted: documents.rows[0].count, file_retention_days: RETENTION_DAYS })
      ]
    );
    await client.query('COMMIT');
    await removeDueFilesQuietly();

    res.json({ message: 'User permanently deleted' });
  } catch (err) {
    await client?.query('ROLLBACK').catch(() => {});
    console.error(err);
    res.status(500).json({ error: 'Failed to delete user' });
  } finally {
    client?.release();
  }
});

// DELETE - Soft delete: the account is turned off and its data kept
router.put('/:id/soft-delete', authRequired, isAdmin, requireUserManager, refuseSelf, protectAdministrators(),
  setAccountActive(false, 'SOFT_DELETE_USER', 'User account soft deleted'));

module.exports = router;
