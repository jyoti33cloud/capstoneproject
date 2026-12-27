const router = require('../lib/router')();
const pool = require('../db');
const { authRequired } = require('../middleware/auth');
const booking = require('../lib/booking');
const { limitMessages } = require('../lib/rateLimits');
const emails = require('../services/emailService');

// Middleware: Check if therapist
async function isTherapist(req, res, next) {
  if (req.user.role !== 'therapist') {
    return res.status(403).json({ error: 'Therapist access required' });
  }
  next();
}

// READ - Get therapist dashboard overview
router.get('/overview', authRequired, isTherapist, async (req, res) => {
  try {
    const therapistId = req.user.id;

    const [
      totalAppointments,
      upcomingAppointments,
      completedSessions,
      pendingRequests,
      uniqueFamilies,
      verificationStatus,
      todayAppointments,
      thisWeekAppointments,
      newMessages,
      pendingVerifications
    ] = await Promise.all([
      // Total appointments
      pool.query(
        `SELECT COUNT(*) as count FROM appointment_slots
         WHERE therapist_id = $1`,
        [therapistId]
      ),

      // Upcoming appointments
      pool.query(
        `SELECT COUNT(*) as count FROM appointment_slots
         WHERE therapist_id = $1 AND appointment_date >= CURRENT_DATE AND status != 'cancelled'`,
        [therapistId]
      ),

      // Completed sessions
      pool.query(
        `SELECT COUNT(*) as count FROM appointment_slots
         WHERE therapist_id = $1 AND status = 'completed'`,
        [therapistId]
      ),

      // Pending appointment requests
      pool.query(
        `SELECT COUNT(*) as count FROM appointment_slots
         WHERE therapist_id = $1 AND status IN ('requested', 'rescheduled', 'pending')`,
        [therapistId]
      ),

      // Number of families served (unique parents)
      pool.query(
        `SELECT COUNT(DISTINCT parent_id) as count FROM appointment_slots
         WHERE therapist_id = $1`,
        [therapistId]
      ),

      // Verification status
      pool.query(
        `SELECT verification_status FROM therapist_profiles
         WHERE user_id = $1`,
        [therapistId]
      ),

      // Today's appointments
      pool.query(
        `SELECT COUNT(*) as count FROM appointment_slots
         WHERE therapist_id = $1 AND appointment_date = CURRENT_DATE AND status != 'cancelled'`,
        [therapistId]
      ),

      // This week's appointments
      pool.query(
        `SELECT COUNT(*) as count FROM appointment_slots
         WHERE therapist_id = $1 AND appointment_date >= CURRENT_DATE
         AND appointment_date < CURRENT_DATE + INTERVAL '7 days'
         AND status != 'cancelled'`,
        [therapistId]
      ),

      // New messages
      pool.query(
        `SELECT COUNT(*) as count FROM messages
         WHERE receiver_id = $1 AND is_read = false`,
        [therapistId]
      ),

      // Pending verifications
      pool.query(
        `SELECT COUNT(*) as count FROM verification_documents
         WHERE user_id = $1 AND status = 'pending'`,
        [therapistId]
      )
    ]);

    res.json({
      overview: {
        total_appointments: parseInt(totalAppointments.rows[0].count),
        upcoming_appointments: parseInt(upcomingAppointments.rows[0].count),
        completed_sessions: parseInt(completedSessions.rows[0].count),
        pending_requests: parseInt(pendingRequests.rows[0].count),
        families_served: parseInt(uniqueFamilies.rows[0].count),
        verification_status: verificationStatus.rows[0]?.verification_status || 'pending'
      },
      dashboard_cards: {
        todays_appointments: parseInt(todayAppointments.rows[0].count),
        this_week_appointments: parseInt(thisWeekAppointments.rows[0].count),
        new_messages: parseInt(newMessages.rows[0].count),
        pending_verifications: parseInt(pendingVerifications.rows[0].count)
      }
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch overview' });
  }
});

// READ - Get all appointments with filters
router.get('/all', authRequired, isTherapist, async (req, res) => {
  const { limit = 20, offset = 0, status, date_from, date_to } = req.query;
  const therapistId = req.user.id;

  try {
    let query = `
      SELECT aps.id, aps.appointment_date, aps.start_time, aps.end_time, aps.status,
             u.id as parent_id, u.name as parent_name, u.email as parent_email,
             aps.created_at, aps.updated_at
      FROM appointment_slots aps
      JOIN users u ON aps.parent_id = u.id
      WHERE aps.therapist_id = $1
    `;
    const params = [therapistId];

    if (status) {
      query += ` AND aps.status = $${params.length + 1}`;
      params.push(status);
    }

    if (date_from) {
      query += ` AND aps.appointment_date >= $${params.length + 1}`;
      params.push(date_from);
    }

    if (date_to) {
      query += ` AND aps.appointment_date <= $${params.length + 1}`;
      params.push(date_to);
    }

    query += ` ORDER BY aps.appointment_date DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
    params.push(limit, offset);

    const { rows } = await pool.query(query, params);

    // Get total count
    let countQuery = `SELECT COUNT(*) as count FROM appointment_slots WHERE therapist_id = $1`;
    const countParams = [therapistId];

    if (status) {
      countQuery += ` AND status = $${countParams.length + 1}`;
      countParams.push(status);
    }
    if (date_from) {
      countQuery += ` AND appointment_date >= $${countParams.length + 1}`;
      countParams.push(date_from);
    }
    if (date_to) {
      countQuery += ` AND appointment_date <= $${countParams.length + 1}`;
      countParams.push(date_to);
    }

    const countResult = await pool.query(countQuery, countParams);

    res.json({
      appointments: rows,
      total: parseInt(countResult.rows[0].count),
      limit: parseInt(limit),
      offset: parseInt(offset)
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch appointments' });
  }
});

// UPDATE - Accept appointment
router.put('/:id/accept', authRequired, isTherapist, booking.respond('Failed to accept appointment', async (req) => ({
  appointment: await booking.accept(req.user, Number(req.params.id)), message: 'Appointment accepted'
})));

// UPDATE - Reject appointment
router.put('/:id/reject', authRequired, isTherapist, booking.respond('Failed to reject appointment', async (req) => ({
  appointment: await booking.endByTherapist(req.user, Number(req.params.id), req.body?.reason, { reject: true }),
  message: 'Appointment rejected'
})));

// UPDATE - Reschedule appointment
router.put('/:id/reschedule', authRequired, isTherapist, booking.respond('Failed to reschedule appointment', async (req) => {
  const { appointment_date: date, start_time: start, end_time: end } = req.body;
  return {
    appointment: await booking.moveByTherapist(req.user, Number(req.params.id), { date, start, end }),
    message: 'Appointment rescheduled'
  };
}));

// UPDATE - Mark appointment completed
router.put('/:id/complete', authRequired, isTherapist, booking.respond('Failed to mark appointment completed', async (req) => ({
  appointment: await booking.complete(req.user, Number(req.params.id)), message: 'Appointment marked as completed'
})));

// UPDATE - Add/Update one appointment note
// progress_note_id: an id updates that note, null adds a new note. If omitted,
// the appointment's only note is updated; with several notes the request is refused.
router.put('/:id/notes', authRequired, isTherapist, async (req, res) => {
  const { notes, progress_note_id: noteId } = req.body;
  const therapistId = req.user.id;

  if (!notes) {
    return res.status(400).json({ error: 'Notes required' });
  }
  if (noteId !== undefined && noteId !== null && !(Number.isInteger(noteId) && noteId > 0)) {
    return res.status(400).json({ error: 'Invalid progress note ID' });
  }

  try {
    // Get the appointment to resolve parent_id and date (both required on progress_notes)
    const appt = await pool.query(
      `SELECT parent_id, appointment_date FROM appointment_slots WHERE id = $1 AND therapist_id = $2`,
      [req.params.id, therapistId]
    );

    if (!appt.rowCount) {
      return res.status(404).json({ error: 'Appointment not found' });
    }

    const { parent_id, appointment_date } = appt.rows[0];

    let targetId = noteId;
    if (targetId === undefined) {
      const existing = await pool.query(
        `SELECT id FROM progress_notes WHERE appointment_id = $1 LIMIT 2`,
        [req.params.id]
      );
      if (existing.rowCount > 1) {
        return res.status(409).json({
          error: 'This appointment has several notes. Specify progress_note_id.'
        });
      }
      targetId = existing.rows[0]?.id ?? null;
    }

    let result;
    if (targetId !== null) {
      result = await pool.query(
        `UPDATE progress_notes
         SET observations = $1, updated_at = NOW()
         WHERE id = $2 AND appointment_id = $3
         RETURNING *`,
        [notes, targetId, req.params.id]
      );
      if (!result.rowCount) {
        return res.status(404).json({ error: 'Progress note not found' });
      }
    } else {
      result = await pool.query(
        `INSERT INTO progress_notes (appointment_id, therapist_id, parent_id, session_date, observations, created_at)
         VALUES ($1, $2, $3, $4, $5, NOW())
         RETURNING *`,
        [req.params.id, therapistId, parent_id, appointment_date, notes]
      );
    }

    res.json({ notes: result.rows[0], message: 'Notes saved' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to save notes' });
  }
});

// DELETE - Cancel appointment
router.put('/:id/cancel', authRequired, isTherapist, booking.respond('Failed to cancel appointment', async (req) => ({
  appointment: await booking.endByTherapist(req.user, Number(req.params.id), req.body?.reason, { reject: false }),
  message: 'Appointment cancelled'
})));

// READ - Get appointment details with notes
router.get('/:id/details', authRequired, isTherapist, async (req, res) => {
  const therapistId = req.user.id;

  try {
    const [appointmentRes, notesRes] = await Promise.all([
      pool.query(
        `SELECT aps.*, u.name as parent_name, u.email as parent_email,
                CASE WHEN ${booking.IS_WAITING('aps')} THEN ${booking.expiresAt('aps')} END as expires_at
         FROM appointment_slots aps
         JOIN users u ON aps.parent_id = u.id
         WHERE aps.id = $1 AND aps.therapist_id = $2`,
        [req.params.id, therapistId]
      ),
      pool.query(
        `SELECT * FROM progress_notes WHERE appointment_id = $1
         ORDER BY created_at DESC, id DESC LIMIT 1`,
        [req.params.id]
      )
    ]);

    if (!appointmentRes.rowCount) {
      return res.status(404).json({ error: 'Appointment not found' });
    }

    res.json({
      appointment: (await booking.withChanges(appointmentRes.rows))[0],
      notes: notesRes.rows[0] || null
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch appointment details' });
  }
});

// READ - Get calendar data for therapist
router.get('/calendar/month', authRequired, isTherapist, async (req, res) => {
  const { year, month } = req.query;
  const therapistId = req.user.id;

  if (!/^[1-9]\d{3}$/.test(year) || !/^(0?[1-9]|1[0-2])$/.test(month)) {
    return res.status(400).json({
      error: 'Valid year (four digits) and month (1-12) query parameters are required'
    });
  }

  try {
    // Built without local-time Date conversion, which shifts the range by a day
    // when the server is not running in UTC.
    const lastDay = new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate();
    const yearMonth = `${year}-${String(month).padStart(2, '0')}`;
    const startDate = `${yearMonth}-01`;
    const endDate = `${yearMonth}-${lastDay}`;

    const { rows } = await pool.query(
      `SELECT appointment_date, status, COUNT(*) as count
       FROM appointment_slots
       WHERE therapist_id = $1 AND appointment_date >= $2 AND appointment_date <= $3
       GROUP BY appointment_date, status
       ORDER BY appointment_date`,
      [therapistId, startDate, endDate]
    );

    res.json({ calendar_data: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch calendar data' });
  }
});

// Send appointment reminder: a message in Asha, and an email if email is set up.
// The answer says which of them really went out.
router.post('/:id/send-reminder', authRequired, isTherapist, limitMessages, booking.respond('Failed to send reminder', async (req) => {
  const appointment = await booking.remind(req.user, Number(req.params.id));
  const { rows: [parent] } = await pool.query('SELECT name, email FROM users WHERE id = $1', [appointment.parent_id]);
  const emailed = await emails.sendAppointmentReminder(
    parent.email, parent.name, req.user.name, appointment.date, `${appointment.start} (Nepal time)`) === true;
  return {
    emailed,
    message: emailed
      ? `Reminder sent to ${parent.name} in Asha and by email`
      : `Reminder sent to ${parent.name} in Asha. No email was sent.`
  };
}));

module.exports = router;
