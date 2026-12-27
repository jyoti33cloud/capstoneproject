const router = require('../lib/router')();
const multer = require('multer');
const pool = require('../db');
const { authRequired } = require('../middleware/auth');
const { MAX_PICTURE_BYTES, cleanPicture, deletePicture, savePicture } = require('../lib/profilePictures');

// Held in memory, so nothing is stored before it has been checked.
const receivePicture = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_PICTURE_BYTES, files: 1, fields: 5, fieldSize: 1024 }
}).single('picture');

function parsePicture(req, res, next) {
  receivePicture(req, res, (error) => {
    if (!error) return next();
    if (error.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: 'The picture is too large. The limit is 5 MB.' });
    }
    return res.status(400).json({ error: 'The upload could not be read. Please choose one picture and try again.' });
  });
}

// GET /api/profile (current user)
router.get('/', authRequired, async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT id, name, email, city, avatar_url FROM users WHERE id = $1',
      [req.user.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'User not found' });
    res.json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch profile' });
  }
});

// POST /api/profile/upload-picture
router.post('/upload-picture', authRequired, parsePicture, async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No file uploaded' });
  }
  const image = await cleanPicture(req.file.buffer);
  if (!image) {
    return res.status(400).json({ error: 'Please choose a JPEG, PNG or WebP picture' });
  }

  let name;
  try {
    name = await savePicture(req.user.id, image);
    const avatarUrl = `/uploads/${name}`;
    await pool.query('UPDATE users SET avatar_url = $1 WHERE id = $2', [avatarUrl, req.user.id]);
    res.json({ ok: true, avatar_url: avatarUrl });
  } catch (err) {
    console.error(err);
    if (name) await deletePicture(name).catch(() => {});
    res.status(500).json({ error: 'Failed to upload picture' });
  }
});

// PUT /api/profile (update user info)
router.put('/', authRequired, async (req, res) => {
  const { name, city } = req.body;
  try {
    // Parents see this name with the word "verified".
    if (name && name !== req.user.name) {
      const { rowCount } = await pool.query('SELECT 1 FROM therapist_profiles WHERE user_id = $1 AND is_verified', [req.user.id]);
      if (rowCount) return res.status(409).json({ error: 'Your name was verified. Contact an Asha administrator to change it.' });
    }
    const { rows } = await pool.query(
      'UPDATE users SET name = COALESCE($1, name), city = COALESCE($2, city) WHERE id = $3 RETURNING id, name, email, city, avatar_url',
      [name || null, city || null, req.user.id]
    );
    res.json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update profile' });
  }
});

module.exports = router;
