const router = require('../lib/router')();
const pool = require('../db');
const { authRequired } = require('../middleware/auth');

// Middleware: Check organization admin
async function isOrgAdmin(req, res, next) {
  if (req.user.role !== 'organization_admin') {
    return res.status(403).json({ error: 'Organization admin access required' });
  }
  next();
}

// Every query below starts from one of these, so it can only read the organization in $1.
const ORG_SESSIONS = `org_sessions AS (
  SELECT aps.* FROM appointment_slots aps WHERE aps.organization_id = $1
)`;
// Current therapists, and former ones whose sessions the organization still has.
// Use after ORG_SESSIONS.
const ORG_THERAPISTS = `org_therapists AS (
  SELECT id, name, email FROM users
  WHERE (organization_id = $1 AND role = 'therapist') OR id IN (SELECT therapist_id FROM org_sessions)
)`;
// One row per event, so an event's capacity and price are counted once.
const ORG_EVENTS = `org_events AS (
  SELECT e.*, e.is_paid AND e.amount > 0 AS requires_payment,
         (SELECT COUNT(*) FROM event_registrations er WHERE er.event_id = e.id) AS registrations
  FROM events e WHERE e.organization_id = $1
)`;

const percentage = (part, whole) => `ROUND(100.0 * (${part}) / NULLIF(${whole}, 0), 2)`;
const HOURS = `EXTRACT(EPOCH FROM (s.end_time - s.start_time)) / 3600`;
// Registrations as a share of places, for events that have a limit on places.
const PLACES_TAKEN = percentage(
  'SUM(registrations) FILTER (WHERE capacity > 0)',
  'SUM(capacity) FILTER (WHERE capacity > 0)'
);
// Calendar days are sent as text. As timestamps they could change day between time zones.
const day = (expression) => `TO_CHAR(${expression}, 'YYYY-MM-DD')`;

// ===== REPORT GENERATION ENDPOINTS =====

// GET /api/org-reports/overview - All statistics
router.get('/overview', authRequired, isOrgAdmin, async (req, res) => {
  const orgId = req.user.organization_id;

  try {
    const [
      clientsServed,
      therapySessions,
      appointmentStats,
      workshopAttendance,
      therapistWorkload,
      serviceUtilization
    ] = await Promise.all([
      // Clients served
      pool.query(
        `WITH ${ORG_SESSIONS}
         SELECT COUNT(DISTINCT parent_id) as total_clients,
                COUNT(DISTINCT parent_id) FILTER (WHERE appointment_date >= CURRENT_DATE - INTERVAL '30 days') as active_clients_30d,
                COUNT(DISTINCT parent_id) FILTER (WHERE appointment_date >= CURRENT_DATE - INTERVAL '7 days') as active_clients_7d
         FROM org_sessions`,
        [orgId]
      ),

      // Therapy sessions
      pool.query(
        `WITH ${ORG_SESSIONS}
         SELECT COUNT(*) as total_sessions,
                COUNT(*) FILTER (WHERE status = 'completed') as completed_sessions,
                COUNT(*) FILTER (WHERE status = 'confirmed' AND appointment_date >= CURRENT_DATE) as scheduled_sessions,
                COUNT(*) FILTER (WHERE status IN ('requested', 'rescheduled', 'pending')) as pending_sessions,
                COUNT(*) FILTER (WHERE status = 'cancelled') as cancelled_sessions,
                ROUND(AVG(${HOURS}), 2) as avg_session_duration
         FROM org_sessions s`,
        [orgId]
      ),

      // Appointment statistics
      pool.query(
        `WITH ${ORG_SESSIONS}
         SELECT ${percentage("COUNT(*) FILTER (WHERE status = 'completed')", 'COUNT(*)')} as completion_rate,
                ${percentage("COUNT(*) FILTER (WHERE status = 'cancelled')", 'COUNT(*)')} as cancellation_rate,
                AVG(DATE_PART('day', appointment_date - created_at)) as avg_booking_advance_days,
                COUNT(*) FILTER (WHERE appointment_date = CURRENT_DATE) as appointments_today,
                COUNT(*) FILTER (WHERE appointment_date >= CURRENT_DATE AND appointment_date < CURRENT_DATE + INTERVAL '7 days') as appointments_this_week,
                COUNT(*) FILTER (WHERE appointment_date >= CURRENT_DATE AND appointment_date < CURRENT_DATE + INTERVAL '30 days') as appointments_this_month
         FROM org_sessions`,
        [orgId]
      ),

      // Workshop attendance
      pool.query(
        `WITH ${ORG_EVENTS}
         SELECT COUNT(*) as total_events,
                COUNT(*) FILTER (WHERE event_type = 'workshop') as total_workshops,
                COUNT(*) FILTER (WHERE event_type = 'parent_training') as parent_trainings,
                COUNT(*) FILTER (WHERE event_type = 'awareness_campaign') as campaigns,
                COALESCE(SUM(capacity), 0) as total_capacity,
                COALESCE(SUM(registrations), 0) as total_registrations,
                ${PLACES_TAKEN} as attendance_rate
         FROM org_events`,
        [orgId]
      ),

      // Therapist workload
      pool.query(
        `WITH ${ORG_SESSIONS}, ${ORG_THERAPISTS}
         SELECT t.id, t.name,
                COUNT(s.id) as total_appointments,
                COUNT(s.id) FILTER (WHERE s.status = 'completed') as completed,
                COUNT(s.id) FILTER (WHERE s.status = 'confirmed' AND s.appointment_date >= CURRENT_DATE) as upcoming,
                COUNT(DISTINCT s.parent_id) as unique_clients,
                ROUND(AVG(${HOURS}), 2) as avg_duration
         FROM org_therapists t
         LEFT JOIN org_sessions s ON s.therapist_id = t.id
         GROUP BY t.id, t.name
         ORDER BY total_appointments DESC, t.name`,
        [orgId]
      ),

      // Service utilization
      pool.query(
        `WITH ${ORG_SESSIONS}
         SELECT os.id, os.service_name AS name,
                COUNT(DISTINCT s.parent_id) as clients_using,
                COUNT(s.id) as total_sessions,
                COALESCE(${percentage('COUNT(DISTINCT s.parent_id)', '(SELECT COUNT(DISTINCT parent_id) FROM org_sessions)')}, 0) as usage_percentage
         FROM organization_services os
         LEFT JOIN org_sessions s ON s.notes ILIKE '%' || os.service_name || '%'
         WHERE os.organization_id = $1
         GROUP BY os.id, os.service_name
         ORDER BY total_sessions DESC, os.service_name`,
        [orgId]
      )
    ]);

    res.json({
      clients_served: clientsServed.rows[0],
      therapy_sessions: therapySessions.rows[0],
      appointment_statistics: appointmentStats.rows[0],
      workshop_attendance: workshopAttendance.rows[0],
      therapist_workload: therapistWorkload.rows,
      service_utilization: serviceUtilization.rows,
      generated_at: new Date().toISOString()
    });
  } catch (err) {
    console.error('Report generation error:', err);
    res.status(500).json({ error: 'Failed to generate report' });
  }
});

// GET /api/org-reports/clients - Detailed client report
router.get('/clients', authRequired, isOrgAdmin, async (req, res) => {
  const orgId = req.user.organization_id;

  try {
    const { rows } = await pool.query(
      `WITH ${ORG_SESSIONS}, ${ORG_THERAPISTS}
       SELECT u.id, u.name, u.email,
              COUNT(s.id) as total_sessions,
              COUNT(s.id) FILTER (WHERE s.status = 'completed') as completed_sessions,
              ${day('MAX(s.appointment_date)')} as last_session,
              ${day('MIN(s.appointment_date)')} as first_session,
              STRING_AGG(DISTINCT t.name, ', ') as therapists
       FROM org_sessions s
       JOIN org_therapists t ON t.id = s.therapist_id
       JOIN users u ON u.id = s.parent_id
       WHERE u.role = 'parent'
       GROUP BY u.id, u.name, u.email
       ORDER BY total_sessions DESC, u.name`,
      [orgId]
    );

    res.json({ clients: rows });
  } catch (err) {
    console.error('Client report error:', err);
    res.status(500).json({ error: 'Failed to generate client report' });
  }
});

// GET /api/org-reports/therapist-performance - Detailed therapist report
router.get('/therapist-performance', authRequired, isOrgAdmin, async (req, res) => {
  const orgId = req.user.organization_id;

  try {
    // Repeat client rate: of the clients who completed a session with the
    // therapist, the share who completed two or more.
    const { rows } = await pool.query(
      `WITH ${ORG_SESSIONS}, ${ORG_THERAPISTS},
       repeat_clients AS (
         SELECT therapist_id, ${percentage('COUNT(*) FILTER (WHERE completed >= 2)', 'COUNT(*)')} AS rate
         FROM (
           SELECT therapist_id, parent_id, COUNT(*) AS completed
           FROM org_sessions WHERE status = 'completed'
           GROUP BY therapist_id, parent_id
         ) clients
         GROUP BY therapist_id
       )
       SELECT t.id, t.name, t.email,
              COUNT(s.id) as total_appointments,
              COUNT(s.id) FILTER (WHERE s.status = 'completed') as completed,
              COUNT(s.id) FILTER (WHERE s.status = 'confirmed') as confirmed,
              COUNT(s.id) FILTER (WHERE s.status IN ('requested', 'rescheduled', 'pending')) as pending,
              COUNT(s.id) FILTER (WHERE s.status = 'cancelled') as cancelled,
              COUNT(DISTINCT s.parent_id) as unique_clients,
              ${percentage("COUNT(s.id) FILTER (WHERE s.status = 'completed')", 'COUNT(s.id)')} as completion_rate,
              AVG(${HOURS}) as avg_session_hours,
              r.rate as repeat_client_rate
       FROM org_therapists t
       LEFT JOIN org_sessions s ON s.therapist_id = t.id
       LEFT JOIN repeat_clients r ON r.therapist_id = t.id
       GROUP BY t.id, t.name, t.email, r.rate
       ORDER BY total_appointments DESC, t.name`,
      [orgId]
    );

    res.json({ therapists: rows });
  } catch (err) {
    console.error('Therapist report error:', err);
    res.status(500).json({ error: 'Failed to generate therapist report' });
  }
});

// GET /api/org-reports/monthly-trends - Monthly trend data for charts
router.get('/monthly-trends', authRequired, isOrgAdmin, async (req, res) => {
  const orgId = req.user.organization_id;

  try {
    const { rows } = await pool.query(
      `WITH ${ORG_SESSIONS}
       SELECT ${day("DATE_TRUNC('month', appointment_date)")} as month,
              COUNT(*) as total_appointments,
              COUNT(*) FILTER (WHERE status = 'completed') as completed_appointments,
              COUNT(DISTINCT parent_id) as unique_clients,
              COUNT(DISTINCT therapist_id) as therapists_active
       FROM org_sessions
       GROUP BY DATE_TRUNC('month', appointment_date)
       ORDER BY month DESC
       LIMIT 12`,
      [orgId]
    );

    res.json({ trends: rows });
  } catch (err) {
    console.error('Trends report error:', err);
    res.status(500).json({ error: 'Failed to generate trends report' });
  }
});

// GET /api/org-reports/revenue - Revenue and utilization report
router.get('/revenue', authRequired, isOrgAdmin, async (req, res) => {
  const orgId = req.user.organization_id;

  try {
    const { rows } = await pool.query(
      `WITH ${ORG_EVENTS}
       SELECT COUNT(*) FILTER (WHERE requires_payment) as total_paid_events,
              COALESCE(SUM(amount * registrations) FILTER (WHERE requires_payment), 0) as estimated_event_revenue,
              COALESCE(SUM(capacity) FILTER (WHERE requires_payment), 0) as potential_paid_capacity,
              COALESCE(SUM(registrations), 0) as total_event_registrations,
              (SELECT COUNT(DISTINCT er.user_id) FROM event_registrations er
               JOIN org_events oe ON oe.id = er.event_id) as total_event_participants,
              COALESCE(SUM(capacity), 0) as total_event_capacity,
              ${PLACES_TAKEN} as capacity_utilization
       FROM org_events`,
      [orgId]
    );

    res.json({ revenue: rows[0] });
  } catch (err) {
    console.error('Revenue report error:', err);
    res.status(500).json({ error: 'Failed to generate revenue report' });
  }
});

module.exports = router;
