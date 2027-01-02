const router = require('../lib/router')();
const pool = require('../db');
const { authRequired } = require('../middleware/auth');

// GET /api/resources - Published learning resources
router.get('/', authRequired, async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT id, title, description, content, resource_type, resource_url, category
     FROM resources WHERE is_published ORDER BY created_at DESC, id DESC LIMIT 100`
  );
  res.json({ resources: rows });
});

module.exports = router;
