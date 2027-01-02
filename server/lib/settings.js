const pool = require('../db');

// What a main administrator can change in the admin panel, with the values used until then.
const DEFAULTS = { announcement: '', community_posting: true, bookings_open: true };
const MAX_ANNOUNCEMENT = 300;

const isMissingTable = (error) => error.code === '42P01';

async function getSettings() {
  try {
    const { rows } = await pool.query('SELECT key, value FROM platform_settings WHERE key = ANY($1)', [Object.keys(DEFAULTS)]);
    return { ...DEFAULTS, ...Object.fromEntries(rows.map(({ key, value }) => [key, value])) };
  } catch (error) {
    // Migration 012 has not been run: everything works as it did before settings existed.
    if (isMissingTable(error)) return { ...DEFAULTS };
    throw error;
  }
}

// Returns the accepted changes, or null if any of them is not valid.
function parseSettings(body) {
  const entries = Object.entries(body || {});
  const valid = entries.length > 0 && entries.every(([key, value]) =>
    Object.hasOwn(DEFAULTS, key) && typeof value === typeof DEFAULTS[key]
      && (typeof value !== 'string' || value.trim().length <= MAX_ANNOUNCEMENT));
  if (!valid) return null;
  return Object.fromEntries(entries.map(([key, value]) => [key, typeof value === 'string' ? value.trim() : value]));
}

// Saves the changes and their audit entry together.
async function saveSettings(changes, adminId) {
  await pool.query(
    `WITH saved AS (
       INSERT INTO platform_settings (key, value, updated_by)
       SELECT key, value, $2 FROM jsonb_each($1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()
     )
     INSERT INTO audit_logs (admin_id, action, entity_type, changes) VALUES ($2, 'UPDATE_SETTINGS', 'platform_settings', $1::jsonb)`,
    [JSON.stringify(changes), adminId]
  );
}

// Use after authRequired, on routes that a setting can switch off.
const requireSetting = (key, message) => async (_req, res, next) => {
  if ((await getSettings())[key]) return next();
  return res.status(403).json({ error: message });
};

module.exports = {
  getSettings,
  isMissingTable,
  parseSettings,
  requireBookingsOpen: requireSetting('bookings_open', 'New bookings are paused at the moment. Please try again later.'),
  requireCommunityPosting: requireSetting('community_posting', 'Posting in the community is paused at the moment.'),
  saveSettings
};
