const pool = require('../db');

// Type of the messages written by the appointment system. Nobody can send, edit or
// delete these themselves.
const NOTICE = 'appointment_notice';
const NOT_A_CONTACT = 'You can only message people you share an appointment with';

const toUserId = (value) =>
  ['number', 'string'].includes(typeof value) && /^\d{1,9}$/.test(value) ? Number(value) : null;

// SQL condition: one is the therapist, and the other the parent, of an appointment.
// Both arguments are SQL expressions from our own code, never request values.
const shareAppointment = (one, other) => `EXISTS (
  SELECT 1 FROM appointment_slots shared JOIN users st ON st.id = shared.therapist_id AND st.role = 'therapist'
  WHERE (shared.therapist_id = ${one} AND shared.parent_id = ${other})
     OR (shared.therapist_id = ${other} AND shared.parent_id = ${one}))`;

// SQL condition: the viewer may see the other person's name. Having written to
// someone is not enough, or anyone could look up names by guessing IDs.
const mayIdentify = (viewer, other) => `(${other} = ${viewer} OR ${shareAppointment(viewer, other)}
  OR EXISTS (SELECT 1 FROM messages wrote WHERE wrote.sender_id = ${other} AND wrote.receiver_id = ${viewer}))`;

// Saves a message, or returns null if these two people may not write to each other.
// The reason is not given, so that it cannot reveal whether an account exists.
// Pass a client to send it as part of that client's transaction.
async function sendMessage({ senderId, receiverId, type = 'general', subject = null, content }, db = pool) {
  const { rows } = await db.query(
    `INSERT INTO messages (sender_id, receiver_id, message_type, subject, content)
     SELECT $1, u.id, $3, $4, $5 FROM users u
     WHERE u.id = $2 AND u.banned = FALSE AND u.deactivated_at IS NULL
       AND ${shareAppointment('$1::int', 'u.id')}
     RETURNING *`,
    [senderId, toUserId(receiverId), type, subject, content]
  );
  return rows[0] || null;
}

module.exports = { NOTICE, NOT_A_CONTACT, mayIdentify, sendMessage, shareAppointment, toUserId };
