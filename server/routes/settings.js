const router = require('../lib/router')();
const { authRequired, isAuthorizedAdmin } = require('../middleware/auth');
const { requireMainAdmin } = require('../middleware/adminPermissions');
const { getSettings, isMissingTable, parseSettings, saveSettings } = require('../lib/settings');

// GET /api/settings
router.get('/', authRequired, async (_req, res) => {
  res.json({ settings: await getSettings() });
});

// PUT /api/settings - Only for main administrators
router.put('/', authRequired, isAuthorizedAdmin, requireMainAdmin, async (req, res) => {
  const changes = parseSettings(req.body);
  if (!changes) return res.status(400).json({ error: 'These settings are not valid' });
  try {
    await saveSettings(changes, req.user.id);
  } catch (error) {
    if (!isMissingTable(error)) throw error;
    return res.status(503).json({ error: 'Settings cannot be saved yet: run migrations/012_platform_settings.sql on the database first' });
  }
  res.json({ settings: await getSettings() });
});

module.exports = router;
