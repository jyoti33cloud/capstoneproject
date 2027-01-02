const router = require('../lib/router')();
const pool = require('../db');
const { authRequired, isAuthorizedAdmin } = require('../middleware/auth');
const { pageOf, requireContentModerator } = require('../middleware/adminPermissions');

const moderator = [authRequired, isAuthorizedAdmin, requireContentModerator];
const RESOURCE_TYPES = ['article', 'video', 'document', 'link'];

// ============ COMMUNITY POSTS ============

// GET /api/admin/content/posts?view=reported|all
router.get('/posts', ...moderator, async (req, res) => {
  const { limit, offset } = pageOf(req.query);
  const { rows } = await pool.query(
    `SELECT p.id, p.title, COALESCE(p.body, p.content) AS body, p.category, p.created_at, u.name AS author_name,
            p.flagged, r.reports
     FROM posts p JOIN users u ON u.id = p.user_id
     CROSS JOIN LATERAL (
       SELECT COALESCE(JSON_AGG(JSON_BUILD_OBJECT('id', cr.id, 'reason', cr.reason, 'description', cr.description,
                'reporter_name', ru.name, 'created_at', cr.created_at) ORDER BY cr.id), '[]') AS reports, COUNT(*) AS total
       FROM community_reports cr JOIN users ru ON ru.id = cr.reported_by
       WHERE cr.post_id = p.id AND cr.status = 'pending') r
     WHERE $1 OR p.flagged OR r.total > 0
     ORDER BY p.created_at DESC, p.id DESC LIMIT $2 OFFSET $3`,
    [req.query.view === 'all', limit + 1, offset]
  );
  res.json({ posts: rows.slice(0, limit), has_more: rows.length > limit });
});

// PUT /api/admin/content/posts/:id/keep - Closes the reports seen by the moderator
router.put('/posts/:id/keep', ...moderator, async (req, res) => {
  const seen = Array.isArray(req.body?.report_ids) ? req.body.report_ids.filter(Number.isInteger) : [];
  const { rowCount } = await pool.query(
    `WITH kept AS (
       UPDATE posts SET flagged = FALSE, moderated_by = $2, moderated_at = NOW() WHERE id = $1 RETURNING id
     ), closed AS (
       UPDATE community_reports SET status = 'dismissed'
       WHERE post_id = $1 AND status = 'pending' AND id::text = ANY($3)
     )
     INSERT INTO audit_logs (admin_id, action, entity_type, entity_id) SELECT $2, 'KEEP_POST', 'posts', id FROM kept`,
    [req.params.id, req.user.id, seen.map(String)]
  );
  if (!rowCount) return res.status(404).json({ error: 'Post not found' });
  res.json({ message: 'Post kept' });
});

// DELETE /api/admin/content/posts/:id
router.delete('/posts/:id', ...moderator, async (req, res) => {
  const reason = String(req.body?.reason || '').trim().slice(0, 500);
  if (!reason) return res.status(400).json({ error: 'A reason is required' });
  const { rowCount } = await pool.query(
    `WITH gone AS (
       DELETE FROM posts WHERE id = $1 RETURNING id
     ), noted AS (
       INSERT INTO deleted_content (content_type, content_id, reason, deleted_by) SELECT 'post', id, $3::text, $2 FROM gone
     )
     INSERT INTO audit_logs (admin_id, action, entity_type, entity_id, changes)
     SELECT $2, 'DELETE_POST', 'posts', id, JSONB_BUILD_OBJECT('reason', $3::text) FROM gone`,
    [req.params.id, req.user.id, reason]
  );
  if (!rowCount) return res.status(404).json({ error: 'Post not found' });
  res.json({ message: 'Post deleted' });
});

// ============ RESOURCES ============

// Returns the values to store, or an error message.
function parseResource(body) {
  const text = (key) => (typeof body?.[key] === 'string' && body[key].trim()) || null;
  const title = text('title');
  const content = text('content');
  const url = text('resource_url');
  const category = text('category');
  const type = text('resource_type') || 'article';
  if (!title || title.length > 255) return 'A title of at most 255 characters is required';
  if (!content && !url) return 'Add some text or a link';
  if (category?.length > 100) return 'The category can have at most 100 characters';
  if (!RESOURCE_TYPES.includes(type)) return 'Unknown resource type';
  // People open this link, so nothing like javascript: is accepted.
  if (url && !(URL.canParse(url) && ['http:', 'https:'].includes(new URL(url).protocol))) {
    return 'The link must start with https:// or http://';
  }
  return [title, text('description'), content, type, url, category, body.is_published === true];
}

const audit = (req, action, { id, title }) => pool.query(
  `INSERT INTO audit_logs (admin_id, action, entity_type, entity_id, changes) VALUES ($1, $2, 'resources', $3, $4)`,
  [req.user.id, action, id, JSON.stringify({ title })]
);

// GET /api/admin/content/resources
router.get('/resources', ...moderator, async (req, res) => {
  const { limit, offset } = pageOf(req.query, 50);
  const { rows } = await pool.query('SELECT * FROM resources ORDER BY created_at DESC, id DESC LIMIT $1 OFFSET $2', [limit + 1, offset]);
  res.json({ resources: rows.slice(0, limit), has_more: rows.length > limit });
});

// POST /api/admin/content/resources
router.post('/resources', ...moderator, async (req, res) => {
  const values = parseResource(req.body);
  if (typeof values === 'string') return res.status(400).json({ error: values });
  const { rows } = await pool.query(
    `INSERT INTO resources (title, description, content, resource_type, resource_url, category, is_published, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`, [...values, req.user.id]);
  await audit(req, 'CREATE_RESOURCE', rows[0]);
  res.status(201).json({ resource: rows[0] });
});

// PUT /api/admin/content/resources/:id
router.put('/resources/:id', ...moderator, async (req, res) => {
  const values = parseResource(req.body);
  if (typeof values === 'string') return res.status(400).json({ error: values });
  const { rows } = await pool.query(
    `UPDATE resources SET title = $1, description = $2, content = $3, resource_type = $4, resource_url = $5,
       category = $6, is_published = $7, updated_at = NOW() WHERE id = $8 RETURNING *`, [...values, req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Resource not found' });
  await audit(req, 'UPDATE_RESOURCE', rows[0]);
  res.json({ resource: rows[0] });
});

// DELETE /api/admin/content/resources/:id
router.delete('/resources/:id', ...moderator, async (req, res) => {
  const { rows } = await pool.query('DELETE FROM resources WHERE id = $1 RETURNING id, title', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Resource not found' });
  await audit(req, 'DELETE_RESOURCE', rows[0]);
  res.json({ message: 'Resource deleted' });
});

module.exports = router;
