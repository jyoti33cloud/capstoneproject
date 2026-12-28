const router = require('../lib/router')();
const pool = require('../db');
const { authRequired } = require('../middleware/auth');
const booking = require('../lib/booking');

// Middleware: Check organization admin
async function isOrgAdmin(req, res, next) {
  if (req.user.role !== 'organization_admin') {
    return res.status(403).json({ error: 'Organization admin access required' });
  }
  next();
}

async function requireOwn(req) {
  const { rowCount } = await pool.query('SELECT 1 FROM appointment_slots WHERE id = $1 AND organization_id = $2',
    [req.params.id, req.user.organization_id]);
  if (!rowCount) throw new booking.BookingError(404, 'Appointment not found');
}

// ===== READ ENDPOINTS =====

// GET /api/org-appointments/all - View all appointments
router.get('/all', authRequired, isOrgAdmin, async (req, res) => {
  const { limit = 20, offset = 0, status, therapist_id, date_from, date_to } = req.query;
  const orgId = req.user.organization_id;

  try {
    let query = `
      SELECT aps.id, aps.appointment_date, aps.start_time, aps.end_time, aps.status, aps.notes, aps.cancellation_reason,
             tp.name as therapist_name, tp.id as therapist_id,
             pp.name as parent_name, pp.id as parent_id,
             pp.email as parent_email
      FROM appointment_slots aps
      JOIN users tp ON aps.therapist_id = tp.id
      JOIN users pp ON aps.parent_id = pp.id
      WHERE aps.organization_id = $1
    `;
    const params = [orgId];

    if (status) {
      query += ` AND aps.status = $${params.length + 1}`;
      params.push(status);
    }

    if (therapist_id) {
      query += ` AND aps.therapist_id = $${params.length + 1}`;
      params.push(therapist_id);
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
    res.json({ appointments: await booking.withChanges(rows), limit: parseInt(limit), offset: parseInt(offset) });
  } catch (err) {
    console.error('Get appointments error:', err);
    res.status(500).json({ error: 'Failed to fetch appointments' });
  }
});

// GET /api/org-appointments/therapist-schedules - View therapist schedules
router.get('/therapist-schedules', authRequired, isOrgAdmin, async (req, res) => {
  const orgId = req.user.organization_id;

  try {
    const { rows } = await pool.query(
      `SELECT u.id, u.name,
              (SELECT COUNT(*) FROM appointment_slots aps WHERE therapist_id = u.id AND aps.organization_id = $1 AND status = 'confirmed' AND appointment_date >= CURRENT_DATE) as upcoming_count,
              (SELECT COUNT(*) FROM appointment_slots aps WHERE therapist_id = u.id AND aps.organization_id = $1 AND status = 'completed') as completed_count,
              (SELECT appointment_date FROM appointment_slots aps WHERE therapist_id = u.id AND aps.organization_id = $1 ORDER BY appointment_date ASC LIMIT 1) as next_appointment
       FROM users u
       WHERE u.organization_id = $1 AND u.role = 'therapist'
       ORDER BY u.name`,
      [orgId]
    );

    res.json({ therapists: rows });
  } catch (err) {
    console.error('Get therapist schedules error:', err);
    res.status(500).json({ error: 'Failed to fetch therapist schedules' });
  }
});

// GET /api/org-appointments/history - View appointment history
router.get('/history', authRequired, isOrgAdmin, async (req, res) => {
  const orgId = req.user.organization_id;

  try {
    const { rows } = await pool.query(
      `SELECT aps.id, aps.appointment_date, aps.start_time, aps.status,
              tp.name as therapist_name, pp.name as parent_name,
              pn.observations as session_notes, pn.created_at as notes_date
       FROM appointment_slots aps
       JOIN users tp ON aps.therapist_id = tp.id
       JOIN users pp ON aps.parent_id = pp.id
       LEFT JOIN progress_notes pn ON aps.id = pn.appointment_id
       WHERE aps.organization_id = $1 AND aps.status = 'completed'
       ORDER BY aps.appointment_date DESC
       LIMIT 100`,
      [orgId]
    );

    res.json({ history: rows });
  } catch (err) {
    console.error('Get history error:', err);
    res.status(500).json({ error: 'Failed to fetch appointment history' });
  }
});

// ===== UPDATE ENDPOINTS =====

// Another therapist or time is only proposed: the parent has to approve it first.
const SENT = 'Sent to the parent for approval. The appointment stays as it is until they agree.';

// PUT /api/org-appointments/:id/assign-therapist - Propose another therapist
router.put('/:id/assign-therapist', authRequired, isOrgAdmin, booking.respond('Failed to assign therapist', async (req) => {
  const { therapist_id: therapistId } = req.body;
  if (!therapistId) throw new booking.BookingError(400, 'Therapist ID required');
  return { appointment: await booking.proposeChange(req.user, Number(req.params.id), { therapistId }), message: SENT };
}));

// PUT /api/org-appointments/:id/reschedule - Propose another time
router.put('/:id/reschedule', authRequired, isOrgAdmin, booking.respond('Failed to reschedule appointment', async (req) => {
  const { appointment_date: date, start_time: start, end_time: end } = req.body;
  return { appointment: await booking.proposeChange(req.user, Number(req.params.id), { date, start, end }), message: SENT };
}));

// PUT /api/org-appointments/:id/mark-completed - Refused: only the therapist who
// held a session can say that it took place.
router.put('/:id/mark-completed', authRequired, isOrgAdmin, booking.respond('Failed to mark appointment completed', async (req) => {
  await requireOwn(req);
  throw new booking.BookingError(403, 'Only the therapist can mark their session as completed');
}));

// PUT /api/org-appointments/:id/cancel - Cancel appointment
router.put('/:id/cancel', authRequired, isOrgAdmin, booking.respond('Failed to cancel appointment', async (req) => ({
  appointment: await booking.cancelByOrganization(req.user, Number(req.params.id), req.body?.reason),
  message: 'Appointment cancelled'
})));

// DELETE /api/org-appointments/:id - Refused: appointments and their therapy notes are
// kept. Cancelling is the way to end one.
router.delete('/:id', authRequired, isOrgAdmin, booking.respond('Failed to remove appointment', async (req) => {
  await requireOwn(req);
  throw new booking.BookingError(403, 'Appointments are kept as a record and cannot be deleted. You can cancel this appointment instead.');
}));

module.exports = router;
