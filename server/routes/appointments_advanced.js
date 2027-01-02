const router = require('../lib/router')();
const pool = require('../db');
const { authRequired } = require('../middleware/auth');
const booking = require('../lib/booking');
const { limitBookings } = require('../lib/rateLimits');
const { requireBookingsOpen } = require('../lib/settings');

// Whether this user is the parent or the therapist of an appointment.
async function sideOf(user, id) {
  const { rows } = await pool.query('SELECT parent_id, therapist_id FROM appointment_slots WHERE id = $1', [id]);
  if (rows[0]?.parent_id === user.id) return 'parent';
  if (rows[0]?.therapist_id === user.id && user.role === 'therapist') return 'therapist';
  throw new booking.BookingError(404, 'Appointment not found');
}

// POST /api/appointments/request - Request appointment with therapist
router.post('/request', authRequired, requireBookingsOpen, limitBookings, booking.respond('Failed to request appointment', async (req) => {
  if (req.user.role !== 'parent') {
    throw new booking.BookingError(403, 'Only parents can request appointments');
  }
  return { status: 201, appointment: await booking.requestAppointment(req.user.id, req.body) };
}));

// GET /api/appointments/therapist - Get appointments for therapist
router.get('/therapist', authRequired, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT aps.*, u.name as parent_name, u.email as parent_email
       FROM appointment_slots aps
       JOIN users u ON aps.parent_id = u.id
       WHERE aps.therapist_id = $1
       ORDER BY aps.appointment_date DESC, aps.start_time DESC`,
      [req.user.id]
    );
    res.json({ appointments: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch appointments' });
  }
});

// GET /api/appointments/parent - Get appointments for parent
router.get('/parent', authRequired, async (req, res) => {
  try {
    // Without the therapist's email: requesting an appointment does not need their
    // agreement, so anyone could collect the addresses.
    const { rows } = await pool.query(
      `SELECT aps.*, TO_CHAR(aps.appointment_date, 'YYYY-MM-DD') as date, u.name as therapist_name,
              (SELECT COUNT(*)::int FROM messages m
               WHERE m.sender_id = aps.therapist_id AND m.receiver_id = $1 AND m.is_read = FALSE) as unread_messages,
              CASE WHEN ${booking.IS_WAITING('aps')} THEN ${booking.expiresAt('aps')} END as expires_at
       FROM appointment_slots aps
       JOIN users u ON aps.therapist_id = u.id
       WHERE aps.parent_id = $1
       ORDER BY aps.appointment_date DESC, aps.start_time DESC`,
      [req.user.id]
    );
    res.json({ appointments: await booking.withChanges(rows) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch appointments' });
  }
});

// PUT /api/appointments/:id/status - Update appointment status
// Parents can only cancel. Therapists can confirm, cancel and complete their own.
router.put('/:id/status', authRequired, booking.respond('Failed to update appointment', async (req) => {
  const { status } = req.body;
  const id = Number(req.params.id);
  if (!['confirmed', 'completed', 'cancelled'].includes(status)) throw new booking.BookingError(400, 'Invalid status');

  const side = await sideOf(req.user, id);
  if (side === 'parent') {
    if (status !== 'cancelled') {
      throw new booking.BookingError(403, 'Only the therapist can confirm or complete an appointment');
    }
    return { appointment: await booking.cancelByParent(req.user, id) };
  }
  if (status === 'confirmed') return { appointment: await booking.accept(req.user, id) };
  if (status === 'completed') return { appointment: await booking.complete(req.user, id) };
  return { appointment: await booking.endByTherapist(req.user, id, req.body.reason, { reject: false }) };
}));

// PUT /api/appointments/:id/reschedule - Reschedule appointment
// A time chosen by the parent has to be accepted by the therapist again.
router.put('/:id/reschedule', authRequired, limitBookings, booking.respond('Failed to reschedule appointment', async (req) => {
  const id = Number(req.params.id);
  const time = { date: req.body.new_date, start: req.body.new_start_time, end: req.body.new_end_time };
  const move = (await sideOf(req.user, id)) === 'parent' ? booking.moveByParent : booking.moveByTherapist;
  return { appointment: await move(req.user, id, time) };
}));

// PUT /api/appointments/:id/proposed-change - The parent's answer to a change proposed
// by the therapist's organization. Body: { proposal_id, approve }
router.put('/:id/proposed-change', authRequired, booking.respond('Failed to save your answer', async (req) => ({
  appointment: await booking.answerChange(req.user, Number(req.params.id), {
    proposalId: req.body.proposal_id, approve: req.body.approve
  })
})));

// GET /api/appointments/:id/history - Every change, for the people in it and its organization
router.get('/:id/history', authRequired, booking.respond('Failed to fetch the history', async (req) => ({
  history: await booking.historyOf(req.user, Number(req.params.id))
})));

// POST /api/appointments/:id/session-notes - Add session notes (therapist only)
router.post('/:id/session-notes', authRequired, async (req, res) => {
  const { session_notes, observations, recommendations, milestones, next_steps } = req.body;

  try {
    // Get appointment details
    const apptResult = await pool.query(
      `SELECT * FROM appointment_slots WHERE id = $1 AND therapist_id = $2`,
      [req.params.id, req.user.id]
    );

    if (!apptResult.rows.length) {
      return res.status(404).json({ error: 'Appointment not found' });
    }

    const appt = apptResult.rows[0];

    // Update appointment with session notes
    await pool.query(
      `UPDATE appointment_slots SET session_notes = $1 WHERE id = $2`,
      [session_notes, req.params.id]
    );

    // Create progress note
    const { rows } = await pool.query(
      `INSERT INTO progress_notes (appointment_id, therapist_id, parent_id, session_date, observations, recommendations, milestones, next_steps)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [req.params.id, req.user.id, appt.parent_id, appt.appointment_date, observations, recommendations, milestones, next_steps]
    );

    res.json({ progress_note: rows[0] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to save session notes' });
  }
});

// GET /api/appointments/:id/progress-notes
router.get('/:id/progress-notes', authRequired, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT pn.* FROM progress_notes pn
       JOIN appointment_slots aps ON pn.appointment_id = aps.id
       WHERE aps.id = $1 AND (aps.therapist_id = $2 OR aps.parent_id = $2)`,
      [req.params.id, req.user.id]
    );
    res.json({ progress_notes: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch progress notes' });
  }
});

module.exports = router;
