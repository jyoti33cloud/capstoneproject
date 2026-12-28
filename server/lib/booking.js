// Every change to an appointment with a registered therapist goes through here, so
// that the rules and the double-booking check are the same for all routes.
//
// Each change is also written to audit_logs, in the same transaction. That record is
// the appointment's history. A change proposed by an organization exists only there
// until the parent has approved it: it is open while it is the latest entry.
const pool = require('../db');
const { NOTICE, sendMessage, toUserId } = require('./contacts');

// Dates and times are those of a clock in Nepal, wherever the server runs.
// The time now, not the start of the transaction, which may have waited for a lock.
const NOW = `(CLOCK_TIMESTAMP() AT TIME ZONE 'Asia/Kathmandu')`;
const WAITING = ['requested', 'rescheduled', 'pending']; // The last two come from earlier versions
const ACTIVE = [...WAITING, 'confirmed'];
const MAX_WAITING = 5; // Requests hold their time, so one parent may not fill a calendar with them
const MAX_NOTE = 1000;
const DEFAULT_EXPIRY_HOURS = 48;
const SWEEP_MINUTES = 5;
const REMINDER_HOURS = 12;
const TAKEN = 'This time is not available. Please choose another one.';

class BookingError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// SQL condition: this therapist (users u, therapist_profiles tp) may be offered to
// parents: approved, account in use, and not working for a suspended organization.
const BOOKABLE = `u.role = 'therapist' AND u.banned = FALSE AND u.deactivated_at IS NULL
  AND tp.is_verified AND tp.verification_status = 'approved'
  AND NOT EXISTS (SELECT 1 FROM organization_details od
    WHERE od.organization_id = u.organization_id AND od.verification_status = 'suspended')`;

// How long a request may wait for an answer. 0 means until the appointment's time.
function expiryHours() {
  const value = process.env.BOOKING_REQUEST_EXPIRY_HOURS?.trim();
  if (!value) return DEFAULT_EXPIRY_HOURS;
  const hours = Number(value);
  return Number.isFinite(hours) && hours >= 0 && hours <= 8760 ? hours : DEFAULT_EXPIRY_HOURS;
}

const IS_WAITING = (a) => `${a}.status IN (${WAITING.map((status) => `'${status}'`).join(', ')})`;

// SQL: when an unanswered request expires. Any new request or move starts the time again.
const expiresAt = (a) => {
  const start = `((${a}.appointment_date + ${a}.start_time) AT TIME ZONE 'Asia/Kathmandu')`;
  const hours = expiryHours();
  return hours ? `LEAST(${start}, ${a}.updated_at + ${hours} * INTERVAL '1 hour')` : start;
};
const isExpired = (a) => `(${IS_WAITING(a)} AND ${expiresAt(a)} <= CLOCK_TIMESTAMP())`;

async function isBookable(db, therapistId) {
  const { rowCount } = await db.query(
    `SELECT 1 FROM users u JOIN therapist_profiles tp ON tp.user_id = u.id WHERE u.id = $1 AND ${BOOKABLE}`,
    [therapistId]
  );
  return rowCount > 0;
}

// SQL condition: appointment "other" overlaps the given start and end. Appointments
// without a real end time, from earlier versions, count as one hour.
const overlaps = (start, end) => `other.appointment_date + other.start_time < ${end}
  AND ${start} < CASE WHEN other.end_time > other.start_time THEN other.appointment_date + other.end_time
                      ELSE other.appointment_date + other.start_time + INTERVAL '1 hour' END`;

function parseDate(value) {
  const valid = typeof value === 'string' && /^\d{4}-\d\d-\d\d$/.test(value)
    && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().startsWith(value);
  if (!valid) throw new BookingError(400, 'A valid date (YYYY-MM-DD) is required');
  return value;
}

function parseTime(value) {
  const match = typeof value === 'string' && /^([01]\d|2[0-3]):([0-5]\d)(:00)?$/.exec(value);
  if (!match) throw new BookingError(400, 'A valid time (HH:MM) is required');
  return `${match[1]}:${match[2]}`;
}

function parseText(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > MAX_NOTE) {
    throw new BookingError(400, `Notes can be at most ${MAX_NOTE} characters`);
  }
  return value;
}

function parseEnd(start, end) {
  if (end) {
    if (parseTime(end) <= start) throw new BookingError(400, 'The end time must be after the start time');
    return parseTime(end);
  }
  const hour = Number(start.slice(0, 2)) + 1;
  if (hour > 23) throw new BookingError(400, 'An end time is required');
  return `${String(hour).padStart(2, '0')}${start.slice(2)}`;
}

// Free one-hour appointments, starting from the beginning of the therapist's
// availability on each day. Leaves out times at which the parent is busy too.
// Availability counts days from Monday = 0.
async function openSlots(db, { therapistId, parentId, from = null, days = 14, except = null }) {
  const { rows } = await db.query(
    `SELECT TO_CHAR(slot.start, 'YYYY-MM-DD') AS date, TO_CHAR(slot.start, 'HH24:MI') AS start_time,
            TO_CHAR(slot.start + INTERVAL '1 hour', 'HH24:MI') AS end_time
     FROM (SELECT COALESCE($3::date, ${NOW}::date)::timestamp AS day) first
     CROSS JOIN LATERAL GENERATE_SERIES(first.day, first.day + ($4::int - 1) * INTERVAL '1 day', INTERVAL '1 day') d(day)
     JOIN therapist_availability a ON a.user_id = $1 AND a.is_available
       AND a.day_of_week = EXTRACT(ISODOW FROM d.day)::int - 1 AND a.end_time > a.start_time
     CROSS JOIN LATERAL GENERATE_SERIES(d.day + a.start_time, d.day + a.end_time - INTERVAL '1 hour', INTERVAL '1 hour') slot(start)
     WHERE slot.start > ${NOW}
       AND NOT EXISTS (SELECT 1 FROM therapist_blocked_dates b WHERE b.user_id = $1 AND b.block_date = d.day::date)
       AND NOT EXISTS (
         SELECT 1 FROM appointment_slots other
         WHERE (other.therapist_id = $1 OR other.parent_id = $2) AND other.status <> 'cancelled' AND NOT ${isExpired('other')}
           AND other.id IS DISTINCT FROM $5::int AND ${overlaps('slot.start', "slot.start + INTERVAL '1 hour'")})
     ORDER BY slot.start`,
    [therapistId, parentId, from, days, except]
  );
  return rows;
}

async function requireOpenSlot(db, { therapistId, parentId, date, start, end, except }) {
  const slots = await openSlots(db, { therapistId, parentId, from: date, days: 1, except });
  const slot = slots.find((one) => one.start_time === start && (!end || one.end_time === end));
  if (!slot) throw new BookingError(409, TAKEN);
  return slot;
}

// For a time chosen by the therapist or their organization, which may lie outside
// the weekly availability but not in the past or on top of another appointment.
async function requireFreeTime(db, { therapistId, parentId, date, start, end, except, statuses = [...ACTIVE, 'completed'] }) {
  const { rows } = await db.query(
    `SELECT $3::date + $4::time <= ${NOW} AS past,
            EXISTS (SELECT 1 FROM appointment_slots other
              WHERE (other.therapist_id = $1 OR other.parent_id = $2) AND other.status = ANY($6) AND other.id <> $7
                AND ${overlaps('$3::date + $4::time', '$3::date + $5::time')}) AS taken`,
    [therapistId, parentId, date, start, end, statuses, except]
  );
  if (rows[0].past) throw new BookingError(409, 'This time has already passed');
  if (rows[0].taken) throw new BookingError(409, 'The therapist or the parent already has an appointment at this time');
}

async function transaction(work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// Until the transaction ends, nobody else can book or move an appointment of these
// people. Always in the same order, so that two requests cannot block each other.
const lockCalendars = (client, userIds) =>
  client.query('SELECT id FROM users WHERE id = ANY($1::int[]) ORDER BY id FOR NO KEY UPDATE', [userIds]);

// Tells the other person, in their conversation. Skipped if that account is off.
const tell = (client, senderId, receiverId, content) =>
  sendMessage({ senderId, receiverId, type: NOTICE, subject: 'Appointment', content }, client);

// Writes the change to the appointment's history. By: parent, therapist, organization or system.
const record = (client, { id, action, by, userId = null, from, to }) => client.query(
  `INSERT INTO audit_logs (admin_id, action, entity_type, entity_id, changes) VALUES ($1, $2, 'appointment_slots', $3, $4)`,
  [userId, `APPOINTMENT_${action}`, id, JSON.stringify({ by, from, to })]
);

const placeOf = ({ therapist_id, date, start, end }) => ({ therapist_id, date, start, end });

// The latest change of each appointment, and the proposal waiting for the parent, if any.
// Accepting and reminding leave the time and the therapist as they are, so a proposal stays open.
async function latestChanges(db, ids) {
  if (!ids.length) return new Map();
  const { rows } = await db.query(
    `SELECT DISTINCT ON (al.entity_id) al.entity_id, al.id, al.action, al.changes, al.created_at,
            t.name AS to_therapist, f.name AS from_therapist
     FROM audit_logs al
     LEFT JOIN users t ON t.id = (al.changes->'to'->>'therapist_id')::int
     LEFT JOIN users f ON f.id = (al.changes->'from'->>'therapist_id')::int
     WHERE al.entity_type = 'appointment_slots' AND al.entity_id = ANY($1::int[]) AND al.action LIKE 'APPOINTMENT\\_%'
       AND al.action NOT IN ('APPOINTMENT_ACCEPTED', 'APPOINTMENT_REMINDED')
     ORDER BY al.entity_id, al.id DESC`,
    [ids]
  );
  return new Map(rows.map((row) => [row.entity_id, asEvent(row)]));
}

const asEvent = ({ id, action, changes, created_at, to_therapist, from_therapist }) => ({
  id, action: action.replace('APPOINTMENT_', ''), by: changes?.by, at: created_at,
  from: changes?.from && { ...changes.from, therapist_name: from_therapist },
  to: changes?.to && { ...changes.to, therapist_name: to_therapist }
});

// Adds pending_change and last_change to a list of appointments.
async function withChanges(appointments, db = pool) {
  const latest = await latestChanges(db, appointments.map((one) => one.id));
  return appointments.map((one) => {
    const change = latest.get(one.id) || null;
    const open = change?.action === 'CHANGE_PROPOSED' && ACTIVE.includes(one.status);
    return { ...one, pending_change: open ? change : null, last_change: change };
  });
}

// Everything that happened to an appointment, for the people in it and its organization.
async function historyOf(user, id) {
  const { rowCount } = await pool.query(
    `SELECT 1 FROM appointment_slots WHERE id = $1 AND (parent_id = $2 OR (therapist_id = $2 AND $3 = 'therapist')
       OR (organization_id = $4 AND $3 = 'organization_admin'))`,
    [id, user.id, user.role, user.organization_id]
  );
  if (!rowCount) throw new BookingError(404, 'Appointment not found');
  const { rows } = await pool.query(
    `SELECT al.id, al.action, al.changes, al.created_at, t.name AS to_therapist, f.name AS from_therapist
     FROM audit_logs al
     LEFT JOIN users t ON t.id = (al.changes->'to'->>'therapist_id')::int
     LEFT JOIN users f ON f.id = (al.changes->'from'->>'therapist_id')::int
     WHERE al.entity_type = 'appointment_slots' AND al.entity_id = $1 AND al.action LIKE 'APPOINTMENT\\_%'
     ORDER BY al.id`, [id]
  );
  return rows.map(asEvent);
}

// Cancels unanswered requests of these people whose time is up. Call with their
// calendars locked and before looking for a free time, so that a request can no longer
// be accepted once its time has been given to someone else.
async function expireRequests(client, userIds) {
  const { rows } = await client.query(
    `UPDATE appointment_slots SET status = 'cancelled', updated_at = NOW(),
       cancellation_reason = 'Expired: the therapist did not answer in time'
     WHERE (therapist_id = ANY($1::int[]) OR parent_id = ANY($1::int[])) AND ${isExpired('appointment_slots')}
     RETURNING id`,
    [userIds]
  );
  for (const { id } of rows) await record(client, { id, action: 'EXPIRED', by: 'system' });
  return rows.map((row) => row.id);
}

// Expires requests that nobody has touched. Free times do not depend on this: they are
// also worked out, and requests expired, at the moment of every booking and answer.
async function expireOverdueRequests() {
  const { rows } = await pool.query(
    `SELECT DISTINCT a.therapist_id, a.parent_id FROM appointment_slots a WHERE ${isExpired('a')} LIMIT 500`);
  let count = 0;
  for (const { therapist_id, parent_id } of rows) {
    count += (await transaction(async (client) => {
      await lockCalendars(client, [therapist_id, parent_id]);
      return expireRequests(client, [therapist_id, parent_id]);
    })).length;
  }
  return count;
}

function startRequestExpiry() {
  const sweep = () => expireOverdueRequests().catch((err) => console.error('Expiring requests failed:', err.message));
  sweep();
  setInterval(sweep, SWEEP_MINUTES * 60 * 1000).unref();
}

const describeTime = (date, start, end) => `${date}, ${start}–${end}`;

async function requestAppointment(parentId, body) {
  const therapistId = toUserId(body.therapist_id);
  const date = parseDate(body.appointment_date);
  const start = parseTime(body.start_time);
  const end = body.end_time ? parseTime(body.end_time) : null;
  const notes = parseText(body.notes);

  return transaction(async (client) => {
    await lockCalendars(client, [therapistId, parentId]);
    await expireRequests(client, [therapistId, parentId].filter(Boolean));
    // The same answer for every reason, so that it does not reveal which accounts exist.
    if (!(await isBookable(client, therapistId))) throw new BookingError(404, 'Therapist not found');
    const slot = await requireOpenSlot(client, { therapistId, parentId, date, start, end });

    const waiting = await client.query(
      `SELECT COUNT(*)::int AS count FROM appointment_slots
       WHERE therapist_id = $1 AND parent_id = $2 AND status = ANY($3) AND appointment_date >= ${NOW}::date`,
      [therapistId, parentId, WAITING]
    );
    if (waiting.rows[0].count >= MAX_WAITING) {
      throw new BookingError(409, `You already have ${MAX_WAITING} requests waiting for this therapist's answer`);
    }

    // The organization is recorded by a trigger in the database (migration 011).
    const { rows } = await client.query(
      `INSERT INTO appointment_slots (therapist_id, parent_id, appointment_date, start_time, end_time, notes, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'requested') RETURNING *`,
      [therapistId, parentId, date, start, slot.end_time, notes]
    );
    await record(client, {
      id: rows[0].id, action: 'REQUESTED', by: 'parent', userId: parentId,
      to: { therapist_id: therapistId, date, start, end: slot.end_time }
    });
    await tell(client, parentId, therapistId,
      `Appointment request for ${describeTime(date, start, slot.end_time)}.${notes ? `\n${notes}` : ''}`);
    return rows[0];
  });
}

// Whose appointments someone may act on. The columns are fixed here, never request values.
const asParent = (user) => ({ column: 'parent_id', value: user.id });
const asTherapist = (user) => ({ column: 'therapist_id', value: user.id });
const asOrganization = (user) => ({ column: 'organization_id', value: user.organization_id });

const EXPIRED = Symbol('expired');

// Runs work on one appointment within the given scope, with both calendars locked.
async function withAppointment(scope, id, work, otherCalendars = []) {
  const result = await transaction(async (client) => {
    const find = async (lock) => {
      const { rows } = await client.query(
        `SELECT *, TO_CHAR(appointment_date, 'YYYY-MM-DD') AS date, TO_CHAR(start_time, 'HH24:MI') AS start,
                TO_CHAR(end_time, 'HH24:MI') AS "end", appointment_date + start_time <= ${NOW} AS begun
         FROM appointment_slots WHERE id = $1 AND ${scope.column} = $2 ${lock}`,
        [id, scope.value]
      );
      if (!rows.length) throw new BookingError(404, 'Appointment not found');
      return rows[0];
    };
    const { therapist_id: therapistId, parent_id: parentId } = await find('');
    const people = [therapistId, parentId, ...otherCalendars];
    await lockCalendars(client, people);
    if ((await expireRequests(client, people)).includes(id)) return EXPIRED; // Saved, unlike an error
    const appointment = await find('FOR UPDATE'); // It may have changed while waiting
    if (appointment.therapist_id !== therapistId) throw new BookingError(409, 'The appointment has just changed. Please try again.');
    return work(client, appointment);
  });
  if (result === EXPIRED) throw new BookingError(409, 'This request was not answered in time and has expired');
  return result;
}

function requireStatus(appointment, statuses) {
  if (!statuses.includes(appointment.status)) {
    throw new BookingError(409, `This is not possible for an appointment that is ${appointment.status}`);
  }
}

async function requireVerified(client, therapistId) {
  if (!(await isBookable(client, therapistId))) {
    throw new BookingError(403, 'Only verified therapists can accept or move appointments');
  }
}

const accept = (user, id) => withAppointment(asTherapist(user), id, async (client, appointment) => {
  requireStatus(appointment, WAITING);
  await requireVerified(client, user.id);
  // Two requests for one time can exist only from earlier versions; the first one accepted wins.
  await requireFreeTime(client, {
    therapistId: user.id, parentId: appointment.parent_id, date: appointment.date, start: appointment.start,
    end: appointment.end > appointment.start ? appointment.end : parseEnd(appointment.start),
    except: id, statuses: ['confirmed', 'completed']
  });
  const { rows } = await client.query(
    `UPDATE appointment_slots SET status = 'confirmed', updated_at = NOW() WHERE id = $1 RETURNING *`, [id]
  );
  await record(client, { id, action: 'ACCEPTED', by: 'therapist', userId: user.id, to: placeOf(appointment) });
  await tell(client, user.id, appointment.parent_id,
    `Appointment accepted: ${describeTime(appointment.date, appointment.start, appointment.end)}.`);
  return rows[0];
});

async function setCancelled(client, id, reason) {
  const { rows } = await client.query(
    `UPDATE appointment_slots SET status = 'cancelled', cancellation_reason = $2, updated_at = NOW() WHERE id = $1 RETURNING *`,
    [id, reason]
  );
  return rows[0];
}

// Rejecting is for requests, cancelling for any appointment that is still open.
const endByTherapist = (user, id, reason, { reject }) => withAppointment(asTherapist(user), id, async (client, appointment) => {
  requireStatus(appointment, reject ? WAITING : ACTIVE);
  const given = parseText(reason);
  const word = reject ? 'rejected' : 'cancelled';
  const cancelled = await setCancelled(client, id, given || `${reject ? 'Rejected' : 'Cancelled'} by therapist`);
  await record(client, { id, action: word.toUpperCase(), by: 'therapist', userId: user.id, from: placeOf(appointment) });
  await tell(client, user.id, appointment.parent_id,
    `Appointment ${word}: ${describeTime(appointment.date, appointment.start, appointment.end)}.${given ? `\n${given}` : ''}`);
  return cancelled;
});

const complete = (user, id) => withAppointment(asTherapist(user), id, async (client, appointment) => {
  requireStatus(appointment, ['confirmed']);
  if (!appointment.begun) throw new BookingError(409, 'This session has not begun yet');
  const { rows } = await client.query(
    `UPDATE appointment_slots SET status = 'completed', updated_at = NOW() WHERE id = $1 RETURNING *`, [id]
  );
  await record(client, { id, action: 'COMPLETED', by: 'therapist', userId: user.id, to: placeOf(appointment) });
  return rows[0];
});

const cancelByParent = (user, id) => withAppointment(asParent(user), id, async (client, appointment) => {
  requireStatus(appointment, ACTIVE);
  if (appointment.status === 'confirmed' && appointment.begun) {
    throw new BookingError(409, 'This session has already begun');
  }
  const cancelled = await setCancelled(client, id, 'Cancelled by parent');
  await record(client, { id, action: 'CANCELLED', by: 'parent', userId: user.id, from: placeOf(appointment) });
  await tell(client, user.id, appointment.therapist_id,
    `Appointment cancelled: ${describeTime(appointment.date, appointment.start, appointment.end)}.`);
  return cancelled;
});

const cancelByOrganization = (user, id, reason) => withAppointment(asOrganization(user), id, async (client, appointment) => {
  requireStatus(appointment, ACTIVE);
  const cancelled = await setCancelled(client, id, parseText(reason) || 'Cancelled by the organization');
  await record(client, { id, action: 'CANCELLED', by: 'organization', userId: user.id, from: placeOf(appointment) });
  return cancelled;
});

// The therapist has to accept the new time.
const moveByParent = (user, id, body) => withAppointment(asParent(user), id, async (client, appointment) => {
  const date = parseDate(body.date);
  const start = parseTime(body.start);
  requireStatus(appointment, ACTIVE);
  if (appointment.status === 'confirmed' && appointment.begun) {
    throw new BookingError(409, 'This session has already begun');
  }
  const therapistId = appointment.therapist_id;
  if (!(await isBookable(client, therapistId))) throw new BookingError(409, 'This therapist is not taking appointments at the moment');
  const slot = await requireOpenSlot(client, {
    therapistId, parentId: user.id, date, start, end: body.end ? parseTime(body.end) : null, except: id
  });
  const { rows } = await client.query(
    `UPDATE appointment_slots SET appointment_date = $2, start_time = $3, end_time = $4, status = 'requested', updated_at = NOW()
     WHERE id = $1 RETURNING *`,
    [id, date, start, slot.end_time]
  );
  const to = { therapist_id: therapistId, date, start, end: slot.end_time };
  await record(client, { id, action: 'MOVE_REQUESTED', by: 'parent', userId: user.id, from: placeOf(appointment), to });
  await tell(client, user.id, therapistId, `Request to move the appointment on ${describeTime(appointment.date, appointment.start, appointment.end)} to ${
    describeTime(date, start, slot.end_time)}.`);
  return rows[0];
});

// Therapists may move their appointments. The parent is told, sees the change in the
// appointment's history, and can cancel.
const moveByTherapist = (user, id, body) => withAppointment(asTherapist(user), id, async (client, appointment) => {
  const date = parseDate(body.date);
  const start = parseTime(body.start);
  const end = parseEnd(start, body.end);
  requireStatus(appointment, ACTIVE);
  await requireVerified(client, user.id);
  await requireFreeTime(client, { therapistId: user.id, parentId: appointment.parent_id, date, start, end, except: id });
  const { rows } = await client.query(
    `UPDATE appointment_slots SET appointment_date = $2, start_time = $3, end_time = $4, updated_at = NOW()
     WHERE id = $1 RETURNING *`,
    [id, date, start, end]
  );
  const to = { therapist_id: user.id, date, start, end };
  await record(client, { id, action: 'MOVED', by: 'therapist', userId: user.id, from: placeOf(appointment), to });
  await tell(client, user.id, appointment.parent_id,
    `The appointment on ${describeTime(appointment.date, appointment.start, appointment.end)} was moved to ${describeTime(date, start, end)}.`);
  return rows[0];
});

// Whether an appointment may be put at this time with this therapist of its organization.
async function requirePossible(client, appointment, to) {
  requireStatus(appointment, ACTIVE);
  if (appointment.status === 'confirmed' && appointment.begun) throw new BookingError(409, 'This session has already begun');
  const { rowCount } = await client.query(
    `SELECT 1 FROM users WHERE id = $1 AND organization_id = $2 AND role = 'therapist'`,
    [to.therapist_id, appointment.organization_id]
  );
  if (!rowCount) throw new BookingError(404, 'Therapist not found in this organization');
  if (!(await isBookable(client, to.therapist_id))) {
    throw new BookingError(409, 'This therapist is not verified or their account is not active');
  }
  await requireFreeTime(client, {
    therapistId: to.therapist_id, parentId: appointment.parent_id, date: to.date, start: to.start, end: to.end, except: appointment.id
  });
}

// An organization proposes another time or therapist. The appointment stays as it is
// until the parent approves. A newer proposal replaces an earlier one.
function proposeChange(user, id, body) {
  const therapistId = body.therapistId === undefined ? undefined : toUserId(body.therapistId);
  return withAppointment(asOrganization(user), id, async (client, appointment) => {
    const from = placeOf(appointment);
    const to = { ...from, end: from.end > from.start ? from.end : parseEnd(from.start) };
    if (therapistId === undefined) {
      to.date = parseDate(body.date);
      to.start = parseTime(body.start);
      to.end = parseEnd(to.start, body.end);
    } else {
      to.therapist_id = therapistId;
    }
    await requirePossible(client, appointment, to);
    if (['therapist_id', 'date', 'start', 'end'].every((key) => to[key] === from[key])) {
      throw new BookingError(409, 'This would not change anything');
    }
    await record(client, { id, action: 'CHANGE_PROPOSED', by: 'organization', userId: user.id, from, to });
    return (await withChanges([appointment], client))[0];
  }, therapistId ? [therapistId] : []);
}

// The parent's answer. The proposal must be the one they were shown, and is checked
// again, as the time may have been taken since. A new therapist still has to accept.
async function answerChange(user, id, { proposalId, approve }) {
  if (!Number.isInteger(proposalId) || typeof approve !== 'boolean') {
    throw new BookingError(400, 'A proposal and an answer are required');
  }
  const proposed = (await latestChanges(pool, [id])).get(id);
  const otherCalendars = proposed?.id === proposalId && proposed.to ? [proposed.to.therapist_id] : [];
  return withAppointment(asParent(user), id, async (client, appointment) => {
    const [{ pending_change: change }] = await withChanges([appointment], client);
    const from = placeOf(appointment);
    if (change?.id !== proposalId || !['therapist_id', 'date', 'start', 'end'].every((key) => change.from[key] === from[key])) {
      throw new BookingError(409, 'This proposal is no longer open. Please look at the appointment again.');
    }
    const to = placeOf(change.to);
    if (!approve) {
      await record(client, { id, action: 'CHANGE_DECLINED', by: 'parent', userId: user.id, from, to });
      return appointment;
    }
    await requirePossible(client, appointment, to);
    const oldTime = describeTime(from.date, from.start, from.end);
    const newTime = describeTime(to.date, to.start, to.end);
    const newTherapist = to.therapist_id !== from.therapist_id;
    await tell(client, user.id, from.therapist_id, newTherapist
      ? `The appointment on ${oldTime} was given to another therapist by your organization, and I have agreed.`
      : `The appointment on ${oldTime} was moved to ${newTime} by your organization, and I have agreed.`);
    const { rows } = await client.query(
      `UPDATE appointment_slots SET therapist_id = $2, appointment_date = $3, start_time = $4, end_time = $5, status = $6,
         updated_at = NOW() WHERE id = $1 RETURNING *`,
      [id, to.therapist_id, to.date, to.start, to.end, newTherapist ? 'requested' : appointment.status]
    );
    await record(client, { id, action: 'CHANGE_APPROVED', by: 'parent', userId: user.id, from, to });
    if (newTherapist) await tell(client, user.id, to.therapist_id, `Appointment request for ${newTime}, given to you by your organization.`);
    return rows[0];
  }, otherCalendars);
}

// Reminds the parent of a confirmed appointment, in their conversation.
const remind = (user, id) => withAppointment(asTherapist(user), id, async (client, appointment) => {
  requireStatus(appointment, ['confirmed']);
  if (appointment.begun) throw new BookingError(409, 'This session has already begun');
  const recent = await client.query(
    `SELECT 1 FROM audit_logs WHERE entity_type = 'appointment_slots' AND entity_id = $1
       AND action = 'APPOINTMENT_REMINDED' AND created_at > NOW() - $2 * INTERVAL '1 hour'`,
    [id, REMINDER_HOURS]
  );
  if (recent.rowCount) throw new BookingError(409, `A reminder was already sent in the last ${REMINDER_HOURS} hours`);
  const message = await tell(client, user.id, appointment.parent_id,
    `Reminder: your appointment is on ${describeTime(appointment.date, appointment.start, appointment.end)}.`);
  if (!message) throw new BookingError(409, 'The reminder could not be sent: the parent\'s account is not active');
  await record(client, { id, action: 'REMINDED', by: 'therapist', userId: user.id });
  return appointment;
});

// Answers with what work returns, or with the reason why it was refused.
const respond = (failure, work) => async (req, res) => {
  try {
    const { status = 200, ...body } = await work(req);
    res.status(status).json(body);
  } catch (err) {
    if (err instanceof BookingError) return res.status(err.status).json({ error: err.message });
    console.error(err);
    res.status(500).json({ error: failure });
  }
};

module.exports = {
  BOOKABLE, BookingError, accept, answerChange, cancelByOrganization, cancelByParent, complete, endByTherapist,
  expireOverdueRequests, expiresAt, historyOf, isBookable, IS_WAITING, moveByParent, moveByTherapist, openSlots, parseDate,
  parseTime, proposeChange, remind, requestAppointment, respond, startRequestExpiry, withChanges
};
