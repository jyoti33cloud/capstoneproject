// Tests for organization reports: what each organization can see, and every figure
// against values worked out by hand. Run with `npm test`.
const assert = require('node:assert/strict');
const { after, before, describe, test } = require('node:test');
const { startApp } = require('./support/app');

let app;
let a; // Organization A
let b; // Organization B
let mover; // A therapist who leaves A for B
let shared; // A parent who is a client of both

const REPORTS = ['overview', 'clients', 'therapist-performance', 'monthly-trends', 'revenue'];

const report = async (login, name) => {
  const response = await app.call(login, 'GET', `/api/org-reports/${name}`);
  assert.equal(response.status, 200, response.text);
  return response.body;
};

async function addPerson(name, role, organizationId, joinedDaysAgo = 365) {
  const person = await app.addUser(role, { organizationId });
  await app.query('UPDATE users SET name = $1 WHERE id = $2', [name, person.id]);
  if (role === 'therapist') await join(person, organizationId, joinedDaysAgo);
  return { ...person, name };
}

async function join(person, organizationId, daysAgo) {
  await app.query('DELETE FROM organization_members WHERE user_id = $1', [person.id]);
  await app.query('UPDATE users SET organization_id = $1 WHERE id = $2', [organizationId, person.id]);
  await app.query(
    `INSERT INTO organization_members (organization_id, user_id, joined_at)
     VALUES ($1, $2, NOW() - $3 * INTERVAL '1 day')`,
    [organizationId, person.id, daysAgo]
  );
}

// `day` counts from today. Sessions are booked 10 days ahead, but never in the future.
async function addSession(therapist, parent, day, status, { hours = 1, notes = null } = {}) {
  const [{ id }] = await app.query(
    `INSERT INTO appointment_slots (therapist_id, parent_id, appointment_date, start_time, end_time, status, notes, created_at)
     VALUES ($1, $2, CURRENT_DATE + $3::int, '10:00', TIME '10:00' + $4 * INTERVAL '1 hour', $5, $6,
             NOW() + LEAST($3::int - 10, 0) * INTERVAL '1 day') RETURNING id`,
    [therapist.id, parent.id, day, hours, status, notes]
  );
  return id;
}

async function addEvent(organization, { capacity, isPaid = false, amount = 0, type = 'workshop', people = [] }) {
  const [{ id }] = await app.query(
    `INSERT INTO events (organization_id, title, event_date, event_type, capacity, is_paid, amount)
     VALUES ($1, 'Event', CURRENT_DATE, $2, $3, $4, $5) RETURNING id`,
    [organization.id, type, capacity, isPaid, amount]
  );
  for (const person of people) {
    await app.query('INSERT INTO event_registrations (event_id, user_id) VALUES ($1, $2)', [id, person.id]);
  }
  return id;
}

async function addOrganization(name) {
  const [{ id }] = await app.query(
    `INSERT INTO organizations (name, type) VALUES ($1, 'therapy_center') RETURNING id`, [name]
  );
  return { id, owner: await addPerson(`${name} Owner`, 'organization_admin', id) };
}

const dayText = async (day) =>
  (await app.query(`SELECT TO_CHAR(CURRENT_DATE + $1::int, 'YYYY-MM-DD') AS day`, [day]))[0].day;

before(async () => {
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};
  app = await startApp();
  a = await addOrganization('Alpha');
  b = await addOrganization('Beta');

  a.asha = await addPerson('Asha A', 'therapist', a.id);
  a.bina = await addPerson('Bina A', 'therapist', a.id);
  a.idle = await addPerson('Idle A', 'therapist', a.id);
  b.chandra = await addPerson('Chandra B', 'therapist', b.id);
  mover = await addPerson('Mover', 'therapist', a.id);

  shared = await addPerson('Shared Parent', 'parent', null);
  a.p1 = await addPerson('Parent A1', 'parent', null);
  a.p2 = await addPerson('Parent A2', 'parent', null);
  b.p1 = await addPerson('Parent B1', 'parent', null);
  mover.oldClient = await addPerson('Client Of Mover', 'parent', null);

  // A: 9 sessions with the one below. 6 completed, 1 cancelled, 1 confirmed, 1 pending.
  await addSession(a.asha, shared, -40, 'completed', { notes: 'Speech Therapy' });
  await addSession(a.asha, shared, -20, 'completed', { hours: 2, notes: 'speech therapy again' });
  await addSession(a.asha, a.p1, -10, 'completed');
  await addSession(a.asha, a.p1, -3, 'cancelled');
  await addSession(a.asha, a.p2, 5, 'confirmed');
  await addSession(a.bina, a.p2, -50, 'completed');
  await addSession(a.bina, a.p2, -45, 'completed');
  await addSession(a.bina, shared, 0, 'pending');

  // B: 2 sessions, one with the parent who also goes to A.
  await addSession(b.chandra, shared, -1, 'completed', { hours: 3, notes: 'Speech Therapy at Beta' });
  await addSession(b.chandra, b.p1, -2, 'completed', { hours: 3 });

  // A therapist with a session at A joins B today, and books one there.
  mover.oldSession = await addSession(mover, mover.oldClient, -15, 'completed', { notes: 'Speech Therapy' });
  await app.query(
    `INSERT INTO progress_notes (appointment_id, therapist_id, parent_id, session_date, observations)
     VALUES ($1, $2, $3, CURRENT_DATE, 'OLD PRIVATE NOTE')`,
    [mover.oldSession, mover.id, mover.oldClient.id]
  );
  await join(mover, b.id, 0);
  await addSession(mover, b.p1, 2, 'confirmed', { hours: 3 });

  await app.query(
    `INSERT INTO organization_services (organization_id, service_name) VALUES ($1, 'Speech Therapy'), ($1, 'Unused'), ($2, 'Speech Therapy')`,
    [a.id, b.id]
  );

  // A: 60 places (one event has no limit), 6 registrations by 4 people.
  await addEvent(a, { capacity: 20, isPaid: true, amount: 500, people: [shared, a.p1, a.p2] });
  await addEvent(a, { capacity: 30, people: [shared, b.p1] });
  await addEvent(a, { capacity: 10, isPaid: true, amount: 0, type: 'parent_training' });
  await addEvent(a, { capacity: null, type: 'awareness_campaign', people: [shared] });
  await addEvent(b, { capacity: 4, isPaid: true, amount: 100, people: [b.p1] });
});

after(() => app?.stop());

describe('report privacy', () => {
  test('only an organization\'s admin can open reports', async () => {
    for (const name of REPORTS) {
      assert.equal((await app.call(null, 'GET', `/api/org-reports/${name}`)).status, 401);
      for (const login of [a.asha, shared]) {
        assert.equal((await app.call(login, 'GET', `/api/org-reports/${name}`)).status, 403);
      }
    }
  });

  test('no report names the other organization\'s people, whatever is asked for', async () => {
    const everything = async (login, query = '') =>
      (await Promise.all(REPORTS.map((name) => app.call(login, 'GET', `/api/org-reports/${name}${query}`))))
        .map((response) => response.text).join();
    for (const query of ['', `?organization_id=${b.id}&orgId=${b.id}`]) {
      assert.doesNotMatch(await everything(a.owner, query), /Chandra|Parent B1/);
    }
    for (const query of ['', `?organization_id=${a.id}&orgId=${a.id}`]) {
      assert.doesNotMatch(await everything(b.owner, query), /Asha A|Bina|Idle|Parent A|Client Of Mover/);
    }
  });

  test('a parent of both organizations is counted separately in each', async () => {
    const find = async (login) =>
      (await report(login, 'clients')).clients.find((client) => client.name === 'Shared Parent');
    assert.deepEqual(await find(a.owner), {
      id: shared.id, name: 'Shared Parent', email: shared.email, total_sessions: '3', completed_sessions: '2',
      first_session: await dayText(-40), last_session: await dayText(0), therapists: 'Asha A, Bina A'
    });
    assert.deepEqual(await find(b.owner), {
      id: shared.id, name: 'Shared Parent', email: shared.email, total_sessions: '1', completed_sessions: '1',
      first_session: await dayText(-1), last_session: await dayText(-1), therapists: 'Chandra B'
    });
  });

  test('a new employer cannot see or change a therapist\'s earlier sessions', async () => {
    for (const url of ['/api/org-appointments/all?limit=100', '/api/org-appointments/history',
      `/api/organizations/${b.id}/appointments`, '/api/org-dashboard/overview']) {
      const response = await app.call(b.owner, 'GET', url);
      assert.equal(response.status, 200);
      assert.doesNotMatch(response.text, /Client Of Mover|OLD PRIVATE NOTE/, url);
    }
    const url = `/api/org-appointments/${mover.oldSession}`;
    assert.equal((await app.call(b.owner, 'PUT', `${url}/reschedule`, { appointment_date: '2030-01-01', start_time: '10:00', end_time: '11:00' })).status, 404);
    assert.equal((await app.call(b.owner, 'PUT', `${url}/mark-completed`)).status, 404);
    assert.equal((await app.call(b.owner, 'PUT', `${url}/cancel`, {})).status, 404);
    assert.equal((await app.call(b.owner, 'PUT', `${url}/assign-therapist`, { therapist_id: b.chandra.id })).status, 404);
    assert.equal((await app.call(b.owner, 'DELETE', url)).status, 404);
    const [session] = await app.query('SELECT status, therapist_id FROM appointment_slots WHERE id = $1', [mover.oldSession]);
    assert.deepEqual(session, { status: 'completed', therapist_id: mover.id });
  });

  test('an upcoming session can still be handed to someone who has just joined', async () => {
    const c = await addOrganization('Gamma');
    const first = await addPerson('First', 'therapist', c.id);
    const recruit = await app.makeBookable(await addPerson('Recruit', 'therapist', c.id, 0));
    const parent = await addPerson('Parent C', 'parent', null);
    const [{ id }] = await app.query(
      `INSERT INTO appointment_slots (therapist_id, parent_id, appointment_date, start_time, end_time, status, created_at)
       VALUES ($1, $2, CURRENT_DATE + 7, '10:00', '11:00', 'confirmed', NOW() - INTERVAL '5 days') RETURNING id`,
      [first.id, parent.id]
    );
    const assigned = await app.call(c.owner, 'PUT', `/api/org-appointments/${id}/assign-therapist`, { therapist_id: recruit.id });
    assert.equal(assigned.status, 200);
    assert.equal((await app.answerProposal(parent, id)).status, 200);
    const [client] = (await report(c.owner, 'clients')).clients;
    assert.equal(client.therapists, 'Recruit');
  });
});

describe('report figures', () => {
  test('overview', async () => {
    const data = await report(a.owner, 'overview');
    assert.deepEqual(data.clients_served, { total_clients: '4', active_clients_30d: '4', active_clients_7d: '3' });
    assert.deepEqual(data.therapy_sessions, {
      total_sessions: '9', completed_sessions: '6', scheduled_sessions: '1', pending_sessions: '1',
      cancelled_sessions: '1', avg_session_duration: '1.11' // 10 hours in 9 sessions
    });
    assert.equal(data.appointment_statistics.completion_rate, '66.67'); // 6 of 9
    assert.equal(data.appointment_statistics.cancellation_rate, '11.11'); // 1 of 9
    assert.equal(data.appointment_statistics.appointments_today, '1');
    assert.equal(data.appointment_statistics.appointments_this_week, '2');
    assert.equal(data.appointment_statistics.appointments_this_month, '2');
    assert.deepEqual(data.therapist_workload.map((t) => [t.name, t.total_appointments, t.completed, t.upcoming, t.unique_clients, t.avg_duration]), [
      ['Asha A', '5', '3', '1', '3', '1.20'],
      ['Bina A', '3', '2', '0', '2', '1.00'],
      ['Mover', '1', '1', '0', '1', '1.00'],
      ['Idle A', '0', '0', '0', '0', null]
    ]);
    // Only A's sessions, not Beta's. Includes the one from the therapist who left.
    assert.deepEqual(data.service_utilization.map((s) => [s.name, s.clients_using, s.total_sessions, s.usage_percentage]), [
      ['Speech Therapy', '2', '3', '50.00'], ['Unused', '0', '0', '0.00']
    ]);
  });

  test('event capacity is counted once per event', async () => {
    const { workshop_attendance: events } = await report(a.owner, 'overview');
    assert.deepEqual(events, {
      total_events: '4', total_workshops: '2', parent_trainings: '1', campaigns: '1', total_capacity: '60',
      total_registrations: '6', attendance_rate: '8.33' // 5 of 60; the sixth is for the event without a limit
    });
    assert.equal((await report(b.owner, 'overview')).workshop_attendance.attendance_rate, '25.00'); // 1 of 4
  });

  test('paid events are those that cost something', async () => {
    assert.deepEqual((await report(a.owner, 'revenue')).revenue, {
      total_paid_events: '1', estimated_event_revenue: '1500.00', potential_paid_capacity: '20',
      total_event_registrations: '6', total_event_participants: '4', total_event_capacity: '60', capacity_utilization: '8.33'
    });
  });

  test('an event changed to free stops being a paid event', async () => {
    const c = await addOrganization('Delta');
    const event = await addEvent(c, { capacity: 5, isPaid: true, amount: 50 });
    const paidEvents = async () => (await report(c.owner, 'revenue')).revenue.total_paid_events;
    const edit = (body) => app.call(c.owner, 'PUT', `/api/org-events/${event}/edit`, body);
    assert.equal((await edit({ title: 'Renamed' })).status, 200);
    assert.equal(await paidEvents(), '1');
    assert.equal((await edit({ is_paid: false })).status, 200);
    assert.equal(await paidEvents(), '0');
  });

  test('therapist performance, including no appointments and repeat clients', async () => {
    const { therapists } = await report(a.owner, 'therapist-performance');
    assert.deepEqual(therapists.map((t) => [t.name, t.total_appointments, t.completed, t.confirmed, t.pending, t.cancelled,
      t.unique_clients, t.completion_rate, t.avg_session_hours && Number(t.avg_session_hours), t.repeat_client_rate]), [
      // Two clients completed sessions; only the shared parent completed two.
      ['Asha A', '5', '3', '1', '0', '1', '3', '60.00', 1.2, '50.00'],
      // One client completed sessions, twice.
      ['Bina A', '3', '2', '0', '1', '0', '2', '66.67', 1, '100.00'],
      ['Mover', '1', '1', '0', '0', '0', '1', '100.00', 1, '0.00'],
      ['Idle A', '0', '0', '0', '0', '0', '0', null, null, null]
    ]);
    const other = (await report(b.owner, 'therapist-performance')).therapists;
    assert.deepEqual(other.map((t) => [t.name, t.total_appointments, t.repeat_client_rate]),
      [['Chandra B', '2', '0.00'], ['Mover', '1', null]]);
  });

  test('monthly trends add up and days are plain dates', async () => {
    const { trends } = await report(a.owner, 'monthly-trends');
    const sum = (field) => trends.reduce((total, row) => total + Number(row[field]), 0);
    assert.equal(sum('total_appointments'), 9);
    assert.equal(sum('completed_appointments'), 6);
    for (const { month } of trends) assert.match(month, /^\d{4}-\d{2}-01$/);
  });

  test('an organization with a service but no sessions still gets a report', async () => {
    const c = await addOrganization('Empty');
    await app.query(`INSERT INTO organization_services (organization_id, service_name) VALUES ($1, 'Speech Therapy')`, [c.id]);
    const data = await report(c.owner, 'overview');
    assert.deepEqual(data.workshop_attendance, {
      total_events: '0', total_workshops: '0', parent_trainings: '0', campaigns: '0',
      total_capacity: '0', total_registrations: '0', attendance_rate: null
    });
    assert.equal(data.service_utilization[0].usage_percentage, '0');
    assert.deepEqual((await report(c.owner, 'clients')).clients, []);
  });
});
