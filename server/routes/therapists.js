const router = require('../lib/router')();
const pool = require('../db');
const { authRequired } = require('../middleware/auth');
const booking = require('../lib/booking');
const { limitMessages } = require('../lib/rateLimits');
const { NOTICE, NOT_A_CONTACT, mayIdentify, sendMessage, shareAppointment } = require('../lib/contacts');
const { IS_REVIEWED } = require('../lib/qualifications');

function requireTherapist(req, res, next) {
  if (req.user.role === 'therapist') return next();
  return res.status(403).json({ error: 'Therapist access required' });
}

const OWN_PROFILE = `user_id, bio, years_experience, consultation_fee, languages,
  specializations, is_verified, verification_status, created_at, updated_at`;

// What anyone who is logged in may see of a therapist: no email address and nothing
// written by administrators.
const LISTED = `SELECT u.id, u.name, u.avatar_url, tp.bio, tp.years_experience, tp.consultation_fee,
  tp.languages, tp.specializations, o.name AS organization_name, COALESCE(o.city, o.location) AS organization_city
  FROM users u JOIN therapist_profiles tp ON tp.user_id = u.id LEFT JOIN organizations o ON o.id = u.organization_id
  WHERE ${booking.BOOKABLE}`;

const pageNumber = (value, fallback, most) => (/^\d{1,6}$/.test(value) ? Math.min(Number(value), most) : fallback);

// GET /api/therapists/directory - Therapists who can be booked
router.get('/directory', authRequired, booking.respond('Failed to fetch therapists', async (req) => {
  const search = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
  const { rows } = await pool.query(
    `${LISTED} AND ($1 = '' OR POSITION($1 IN LOWER(CONCAT_WS(' ', u.name, tp.specializations, tp.languages, o.name))) > 0)
     ORDER BY u.name, u.id LIMIT $2 OFFSET $3`,
    [search, pageNumber(req.query.limit, 50, 100), pageNumber(req.query.offset, 0, 999999)]
  );
  return { therapists: rows };
}));

// GET /api/therapists/directory/:id - One of them, with qualifications, services and weekly hours
router.get('/directory/:id', authRequired, booking.respond('Failed to fetch therapist', async (req) => {
  const { id } = req.params;
  const { rows } = await pool.query(`${LISTED} AND u.id = $1`, [id]);
  if (!rows.length) throw new booking.BookingError(404, 'Therapist not found');
  const [qualifications, services, availability] = await Promise.all([
    pool.query(
      `SELECT qualification_type, title, issuing_organization, TO_CHAR(issue_date, 'YYYY') AS year
       FROM therapist_qualifications q JOIN therapist_profiles tp USING (user_id)
       WHERE user_id = $1 AND ${IS_REVIEWED} AND (expiry_date IS NULL OR expiry_date >= CURRENT_DATE)
       ORDER BY issue_date DESC NULLS LAST, q.id`, [id]),
    pool.query(
      `SELECT s.service_name, s.description, s.price_range
       FROM organization_services s JOIN users u ON u.organization_id = s.organization_id
       WHERE u.id = $1 AND s.is_active ORDER BY s.service_name`, [id]),
    // Monday is day 0.
    pool.query(
      `SELECT day_of_week, TO_CHAR(start_time, 'HH24:MI') AS start_time, TO_CHAR(end_time, 'HH24:MI') AS end_time
       FROM therapist_availability WHERE user_id = $1 AND is_available AND end_time > start_time ORDER BY day_of_week`, [id])
  ]);
  return {
    therapist: { ...rows[0], qualifications: qualifications.rows, services: services.rows, availability: availability.rows }
  };
}));

// GET /api/therapists/directory/:id/slots?from=YYYY-MM-DD&days=14 - Times that can be requested
router.get('/directory/:id/slots', authRequired, booking.respond('Failed to fetch available times', async (req) => {
  const therapistId = Number(req.params.id);
  const from = req.query.from ? booking.parseDate(req.query.from) : null;
  const days = Math.max(1, pageNumber(req.query.days, 14, 31));
  if (!(await booking.isBookable(pool, therapistId))) throw new booking.BookingError(404, 'Therapist not found');

  const byDate = new Map();
  for (const { date, ...slot } of await booking.openSlots(pool, { therapistId, parentId: req.user.id, from, days })) {
    byDate.set(date, [...(byDate.get(date) || []), slot]);
  }
  return { days: [...byDate].map(([date, slots]) => ({ date, slots })) };
}));

// GET /api/therapists/:id/profile
// Public (no login), and only for therapists who can be booked: list columns explicitly so private admin fields are never returned.
router.get('/:id/profile', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT tp.user_id, tp.bio, tp.years_experience, tp.consultation_fee,
              tp.languages, tp.specializations, tp.is_verified,
              u.name, u.avatar_url
       FROM therapist_profiles tp
       JOIN users u ON tp.user_id = u.id
       WHERE tp.user_id = $1 AND ${booking.BOOKABLE}`,
      [req.params.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Profile not found' });
    res.json({ profile: rows[0] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch profile' });
  }
});

// GET /api/therapists/profile - One's own, to edit it
router.get('/profile', authRequired, requireTherapist, async (req, res) => {
  const { rows } = await pool.query(`SELECT ${OWN_PROFILE} FROM therapist_profiles WHERE user_id = $1`, [req.user.id]);
  res.json({ profile: rows[0] || null });
});

// POST /api/therapists/profile
// Specializations and experience are part of what was verified. Changing them after
// approval sends the profile back for review, once the therapist has agreed to that.
router.post('/profile', authRequired, requireTherapist, async (req, res) => {
  const { bio, consultation_fee, languages, confirm_review: confirmReview } = req.body;
  const specializations = req.body.specializations || null;
  const years = Number(req.body.years_experience) || 0;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [before] } = await client.query(
      'SELECT specializations, years_experience, is_verified FROM therapist_profiles WHERE user_id = $1 FOR UPDATE', [req.user.id]);
    const needsReview = Boolean(before?.is_verified)
      && ((before.specializations || null) !== specializations || before.years_experience !== years);
    if (needsReview && confirmReview !== true) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        code: 'REVIEW_REQUIRED',
        error: 'Your specializations and experience were verified. If you change them, an administrator has to verify you again, and parents cannot book you until then.'
      });
    }
    const { rows } = await client.query(
      `INSERT INTO therapist_profiles (user_id, bio, years_experience, consultation_fee, languages, specializations)
       VALUES ($1, $2, $3, $4, COALESCE($5, 'English'), $6)
       ON CONFLICT (user_id) DO UPDATE SET
       bio = EXCLUDED.bio, years_experience = EXCLUDED.years_experience,
       consultation_fee = EXCLUDED.consultation_fee, languages = EXCLUDED.languages,
       specializations = EXCLUDED.specializations, updated_at = NOW(),
       is_verified = therapist_profiles.is_verified AND NOT $7,
       verification_status = CASE WHEN $7 THEN 'pending' ELSE therapist_profiles.verification_status END
       RETURNING ${OWN_PROFILE}`,
      [req.user.id, bio, years, consultation_fee || 0, languages, specializations, needsReview]
    );
    if (needsReview) {
      await client.query(
        `INSERT INTO audit_logs (admin_id, action, entity_type, entity_id, changes) VALUES ($1, 'CHANGE_VERIFIED_PROFILE', 'therapists', $1, $2)`,
        [req.user.id, JSON.stringify({
          from: { specializations: before.specializations, years_experience: before.years_experience },
          to: { specializations, years_experience: years }
        })]
      );
    }
    await client.query('COMMIT');
    res.json({ profile: rows[0] });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error(err);
    res.status(500).json({ error: 'Failed to save profile' });
  } finally {
    client.release();
  }
});

// POST /api/therapists/qualifications
router.post('/qualifications', authRequired, requireTherapist, async (req, res) => {
  const { qualification_type, title, issuing_organization, issue_date, expiry_date, credential_url } = req.body;
  if (!title) return res.status(400).json({ error: 'A title is required' });
  try {
    const { rows } = await pool.query(
      `INSERT INTO therapist_qualifications (user_id, qualification_type, title, issuing_organization, issue_date, expiry_date, credential_url)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [req.user.id, qualification_type, title, issuing_organization, issue_date || null, expiry_date || null, credential_url]
    );
    res.status(201).json({ qualification: rows[0] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to add qualification' });
  }
});

// GET /api/therapists/qualifications - One's own. Reviewed: parents can see it.
router.get('/qualifications', authRequired, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT q.*, COALESCE(tp.is_verified AND ${IS_REVIEWED}, FALSE) AS reviewed
       FROM therapist_qualifications q LEFT JOIN therapist_profiles tp USING (user_id)
       WHERE q.user_id = $1 ORDER BY q.created_at DESC`,
      [req.user.id]
    );
    res.json({ qualifications: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch qualifications' });
  }
});

// DELETE /api/therapists/qualifications/:id
// Kept, like documents, if it was part of an approval.
router.delete('/qualifications/:id', authRequired, async (req, res) => {
  try {
    const { rows: [found] } = await pool.query(
      `SELECT COALESCE((tp.is_verified OR tp.verified_at IS NOT NULL) AND ${IS_REVIEWED}, FALSE) AS locked
       FROM therapist_qualifications q LEFT JOIN therapist_profiles tp USING (user_id)
       WHERE q.id = $1 AND q.user_id = $2`,
      [req.params.id, req.user.id]
    );
    if (!found) return res.status(404).json({ error: 'Qualification not found' });
    if (found.locked) {
      return res.status(409).json({ error: 'This qualification was part of your verification. Contact an Asha administrator to remove it.' });
    }
    await pool.query('DELETE FROM therapist_qualifications WHERE id = $1 AND user_id = $2', [req.params.id, req.user.id]);
    res.json({ message: 'Qualification deleted' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete qualification' });
  }
});

// POST /api/therapists/availability
router.post('/availability', authRequired, async (req, res) => {
  const { day_of_week, start_time, end_time } = req.body;

  // Parents can book these hours, so they have to be complete.
  try {
    if (![0, 1, 2, 3, 4, 5, 6].includes(day_of_week) || booking.parseTime(end_time) <= booking.parseTime(start_time)) {
      return res.status(400).json({ error: 'A day of the week, a start time and a later end time are required' });
    }
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  try {
    // First check if exists
    const exists = await pool.query(
      `SELECT id FROM therapist_availability WHERE user_id = $1 AND day_of_week = $2`,
      [req.user.id, day_of_week]
    );

    let rows;
    if (exists.rowCount > 0) {
      // Update existing
      const result = await pool.query(
        `UPDATE therapist_availability SET start_time = $1, end_time = $2, updated_at = NOW()
         WHERE user_id = $3 AND day_of_week = $4
         RETURNING *`,
        [start_time, end_time || null, req.user.id, day_of_week]
      );
      rows = result.rows;
    } else {
      // Insert new
      const result = await pool.query(
        `INSERT INTO therapist_availability (user_id, day_of_week, start_time, end_time, created_at)
         VALUES ($1, $2, $3, $4, NOW())
         RETURNING *`,
        [req.user.id, day_of_week, start_time, end_time || null]
      );
      rows = result.rows;
    }

    res.json({ availability: rows[0], message: exists.rowCount > 0 ? 'Availability updated' : 'Availability added' });
  } catch (err) {
    console.error('Availability error:', err);
    res.status(500).json({ error: 'Failed to set availability' });
  }
});

// GET /api/therapists/availability
router.get('/availability', authRequired, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT * FROM therapist_availability WHERE user_id = $1 ORDER BY day_of_week`,
      [req.user.id]
    );
    res.json({ availability: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch availability' });
  }
});

// DELETE /api/therapists/availability/:id
router.delete('/availability/:id', authRequired, async (req, res) => {
  const { rowCount } = await pool.query(
    'DELETE FROM therapist_availability WHERE id = $1 AND user_id = $2', [req.params.id, req.user.id]
  );
  if (!rowCount) return res.status(404).json({ error: 'Availability not found' });
  res.json({ message: 'Availability removed' });
});

// POST /api/therapists/block-dates
router.post('/block-dates', authRequired, async (req, res) => {
  const { block_date, reason } = req.body;
  try {
    const { rows } = await pool.query(
      `INSERT INTO therapist_blocked_dates (user_id, block_date, reason)
       VALUES ($1, $2, $3)
       RETURNING *`,
      [req.user.id, block_date, reason]
    );
    res.status(201).json({ blockedDate: rows[0] });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Date already blocked' });
    console.error(err);
    res.status(500).json({ error: 'Failed to block date' });
  }
});

// GET /api/therapists/dashboard
router.get('/dashboard', authRequired, async (req, res) => {
  try {
    const stats = await Promise.all([
      pool.query('SELECT COUNT(*) as count FROM appointment_slots WHERE therapist_id = $1', [req.user.id]),
      pool.query('SELECT COUNT(*) as count FROM appointment_slots WHERE therapist_id = $1 AND status = $2 AND appointment_date >= CURRENT_DATE', [req.user.id, 'confirmed']),
      pool.query('SELECT COUNT(*) as count FROM appointment_slots WHERE therapist_id = $1 AND status = $2', [req.user.id, 'requested']),
      pool.query('SELECT COUNT(DISTINCT parent_id) as count FROM appointment_slots WHERE therapist_id = $1', [req.user.id])
    ]);

    res.json({
      dashboard: {
        total_appointments: stats[0].rows[0].count,
        upcoming_appointments: stats[1].rows[0].count,
        appointment_requests: stats[2].rows[0].count,
        patient_count: stats[3].rows[0].count
      }
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch dashboard' });
  }
});

// MESSAGING FEATURES

// CREATE - Send message to parents
router.post('/messages/send', authRequired, requireTherapist, limitMessages, async (req, res) => {
  const { parent_id, message_type, subject, content } = req.body;

  if (!parent_id || !message_type || !content) {
    return res.status(400).json({ error: 'Parent ID, message type, and content required' });
  }
  if (message_type === NOTICE) return res.status(400).json({ error: 'Invalid message type' });

  try {
    const message = await sendMessage({
      senderId: req.user.id, receiverId: parent_id, type: message_type, subject: subject || null, content
    });
    if (!message) return res.status(403).json({ error: NOT_A_CONTACT });

    res.status(201).json({ message, messageCreated: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to send message' });
  }
});

// CREATE - Send follow-up advice
router.post('/messages/follow-up', authRequired, requireTherapist, limitMessages, async (req, res) => {
  const { parent_id, advice_subject, advice_content } = req.body;

  if (!parent_id || !advice_subject || !advice_content) {
    return res.status(400).json({ error: 'Parent ID, subject, and content required' });
  }

  try {
    const message = await sendMessage({
      senderId: req.user.id, receiverId: parent_id, type: 'follow_up_advice', subject: advice_subject, content: advice_content
    });
    if (!message) return res.status(403).json({ error: NOT_A_CONTACT });

    res.status(201).json({ message, adviceSent: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to send follow-up advice' });
  }
});

// READ - View conversations with parents who share an appointment or have written.
// The email is included only for those who share an appointment.
router.get('/messages/conversations', authRequired, requireTherapist, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT DISTINCT
         u.id, u.name, u.avatar_url,
         CASE WHEN ${shareAppointment('$1::int', 'u.id')} THEN u.email END as email,
         (SELECT COUNT(*) FROM messages WHERE (sender_id = $1 AND receiver_id = u.id) OR (sender_id = u.id AND receiver_id = $1)) as message_count,
         (SELECT created_at FROM messages WHERE (sender_id = $1 AND receiver_id = u.id) OR (sender_id = u.id AND receiver_id = $1) ORDER BY created_at DESC LIMIT 1) as last_message_at,
         (SELECT is_read FROM messages WHERE sender_id = u.id AND receiver_id = $1 ORDER BY created_at DESC LIMIT 1) as unread
       FROM users u
       JOIN messages m ON (m.sender_id = u.id AND m.receiver_id = $1) OR (m.sender_id = $1 AND m.receiver_id = u.id)
       WHERE u.role = 'parent' AND ${mayIdentify('$1::int', 'u.id')}
       ORDER BY last_message_at DESC`,
      [req.user.id]
    );

    res.json({ conversations: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch conversations' });
  }
});

// READ - Read messages with specific parent
router.get('/messages/:parent_id', authRequired, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT m.*,
              u_sender.name as sender_name, u_sender.avatar_url as sender_avatar,
              u_receiver.name as receiver_name, u_receiver.avatar_url as receiver_avatar
       FROM messages m
       LEFT JOIN users u_sender ON m.sender_id = u_sender.id AND ${mayIdentify('$1::int', 'u_sender.id')}
       LEFT JOIN users u_receiver ON m.receiver_id = u_receiver.id AND ${mayIdentify('$1::int', 'u_receiver.id')}
       WHERE (m.sender_id = $1 AND m.receiver_id = $2) OR (m.sender_id = $2 AND m.receiver_id = $1)
       ORDER BY m.created_at DESC
       LIMIT 100`,
      [req.user.id, req.params.parent_id]
    );

    // Mark as read
    await pool.query(
      `UPDATE messages SET is_read = true, read_at = NOW()
       WHERE receiver_id = $1 AND sender_id = $2 AND is_read = false`,
      [req.user.id, req.params.parent_id]
    );

    res.json({ messages: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch messages' });
  }
});

// UPDATE - Edit draft messages
router.put('/messages/:id/edit', authRequired, async (req, res) => {
  const { subject, content } = req.body;

  try {
    const { rows } = await pool.query(
      `UPDATE messages SET subject = $1, content = $2, updated_at = NOW()
       WHERE id = $3 AND sender_id = $4 AND message_type <> '${NOTICE}' AND ${shareAppointment('$4::int', 'messages.receiver_id')}
       RETURNING *`,
      [subject, content, req.params.id, req.user.id]
    );

    if (!rows.length) {
      return res.status(404).json({ error: 'Message not found or unauthorized' });
    }

    res.json({ message: rows[0], updated: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to edit message' });
  }
});

// DELETE - Delete one's own messages of a conversation. What the other person wrote, and
// the notices about appointments, are theirs as well and stay.
router.delete('/messages/conversation/:parent_id', authRequired, async (req, res) => {
  try {
    await pool.query(
      `DELETE FROM messages
       WHERE sender_id = $1 AND receiver_id = $2 AND message_type <> '${NOTICE}'`,
      [req.user.id, req.params.parent_id]
    );

    res.json({ message: 'Your messages were deleted', deleted: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete conversation' });
  }
});

// DELETE - Delete specific message
router.delete('/messages/:id', authRequired, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `DELETE FROM messages WHERE id = $1 AND sender_id = $2 AND message_type <> '${NOTICE}' RETURNING id`,
      [req.params.id, req.user.id]
    );

    if (!rows.length) {
      return res.status(404).json({ error: 'Message not found or unauthorized' });
    }

    res.json({ message: 'Message deleted', deleted: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete message' });
  }
});

module.exports = router;
