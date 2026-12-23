const pool = require('../db');
const { authRequired, isAuthorizedAdmin } = require('./auth');

async function checkAdmin(req, res, next) {
  await isAuthorizedAdmin(req, res, async () => {
    try {
      if (req.user.role === 'admin') {
        req.admin = { role: 'legacy_or_application_admin' };
        return next();
      }

      const { rows } = await pool.query(
        'SELECT role FROM admin_users WHERE user_id = $1 LIMIT 1',
        [req.user.id]
      );
      req.admin = { role: rows[0]?.role || 'admin' };
      next();
    } catch (error) {
      console.error('Admin auth error:', error.message);
      res.status(500).json({ error: 'Unable to verify admin access' });
    }
  });
}

function adminRequired(req, res, next) {
  return authRequired(req, res, () => checkAdmin(req, res, next));
}

module.exports = { adminRequired };
