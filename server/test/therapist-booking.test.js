// Booking registered therapists, and who may change an appointment's status.
// Run with `npm test`.
const assert = require('node:assert/strict');
const { after, before, describe, test } = require('node:test');
const { startApp } = require('./support/app');

let app;
let a; // An organization with an administrator and a verified therapist
let b;
let parent;
let stranger;

const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
const day = async (offset) => (await app.query(
  `SELECT TO_CHAR((NOW() AT TIME ZONE 'Asia/Kathmandu')::date + $1::int, 'YYYY-MM-DD') AS date`, [offset]))[0].date;

async function addTherapist(organization, options) {
  const therapist = await app.addUser('therapist', { organizationId: organization?.id ?? null });
  await app.makeBookable(therapist, { days: EVERY_DAY, start: '09:00', end: '17:00', ...options });
  return therapist;
}

async function addOrganization(name) {
  const [{ id }] = await app.query(`INSERT INTO organizations (name, type) VALUES ($1, 'therapy_center') RETURNING id`, [name]);
  const organization = { id, owner: await app.addUser('organization_admin', { organizationId: id }) };
  return { ...organization, therapist: await addTherapist(organization) };
}

const request = async (login, therapist, offset, start = '10:00', extra = {}) => {
  app.resetLimits(login);
  return app.call(login, 'POST', '/api/appointments/request',
    { therapist_id: therapist.id, appointment_date: await day(offset), start_time: start, ...extra });
};

async function book(login, therapist, offset, start) {
  const response = await request(login, therapist, offset, start);
  assert.equal(response.status, 201, response.text);
  return response.body.appointment.id;
}

const row = async (id) => (await app.query('SELECT * FROM appointment_slots WHERE id = $1', [id]))[0];
const statusOf = async (id) => (await row(id)).status;
const setStatus = (login, id, status) => app.call(login, 'PUT', `/api/appointments/${id}/status`, { status });
const act = (login, id, action, body = {}) => app.call(login, 'PUT', `/api/therapist/appointments/${id}/${action}`, body);
const oversee = (login, id, action, body = {}) => app.call(login, 'PUT', `/api/org-appointments/${id}/${action}`, body);

// A confirmed session that took place yesterday.
async function held(login, therapist) {
  const [{ id }] = await app.query(
    `INSERT INTO appointment_slots (therapist_id, parent_id, appointment_date, start_time, end_time, status)
     VALUES ($1, $2, CURRENT_DATE - 2, '10:00', '11:00', 'confirmed') RETURNING id`, [therapist.id, login.id]);
  return id;
}

before(async () => {
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};
  app = await startApp();
  a = await addOrganization('Alpha');
  b = await addOrganization('Beta');
  parent = await app.addUser('parent');
  stranger = await app.addUser('parent');
});

after(() => app?.stop());

// Every reason for which a therapist must not be offered.
const UNAVAILABLE = {
  'not verified': `UPDATE therapist_profiles SET is_verified = FALSE, verification_status = 'pending' WHERE user_id = $1`,
  rejected: `UPDATE therapist_profiles SET is_verified = FALSE, verification_status = 'rejected' WHERE user_id = $1`,
  'asked for documents': `UPDATE therapist_profiles SET verification_status = 'pending_documents' WHERE user_id = $1`,
  'flag without approval': `UPDATE therapist_profiles SET verification_status = 'revoked' WHERE user_id = $1`,
  'without a profile': 'DELETE FROM therapist_profiles WHERE user_id = $1',
  suspended: 'UPDATE users SET deactivated_at = NOW() WHERE id = $1',
  banned: 'UPDATE users SET banned = TRUE WHERE id = $1',
  'no longer a therapist': `UPDATE users SET role = 'parent' WHERE id = $1`
};

describe('finding a therapist', () => {
  test('shows profile, qualifications, services and availability, and nothing private', async () => {
    const { therapist } = await addOrganization('Gamma');
    await app.query(`UPDATE users SET name = 'Gita Therapist' WHERE id = $1`, [therapist.id]);
    await app.query(
      `UPDATE therapist_profiles SET bio = 'BIO', specializations = 'Speech', years_experience = 7, consultation_fee = 1500,
         admin_notes = 'PRIVATE', approval_notes = 'PRIVATE', requested_documents = '{PRIVATE}' WHERE user_id = $1`, [therapist.id]);
    await app.query(
      `INSERT INTO therapist_qualifications (user_id, title, issuing_organization, credential_url)
       VALUES ($1, 'MSc Speech', 'TU', 'javascript:PRIVATE')`, [therapist.id]);
    await app.makeBookable(therapist); // Approved with this qualification
    await app.query(
      `INSERT INTO organization_services (organization_id, service_name, is_active)
       SELECT organization_id, s.name, s.name <> 'PRIVATE' FROM users, (VALUES ('Speech therapy'), ('PRIVATE')) s(name) WHERE id = $1`, [therapist.id]);
    await app.query(`INSERT INTO therapist_blocked_dates (user_id, block_date, reason) VALUES ($1, CURRENT_DATE + 3, 'PRIVATE')`, [therapist.id]);

    const list = await app.call(parent, 'GET', '/api/therapists/directory?q=gita');
    assert.equal(list.status, 200, list.text);
    assert.deepEqual(list.body.therapists.map((t) => [t.id, t.name, t.organization_name]), [[therapist.id, 'Gita Therapist', 'Gamma']]);

    const detail = await app.call(parent, 'GET', `/api/therapists/directory/${therapist.id}`);
    assert.equal(detail.status, 200, detail.text);
    const found = detail.body.therapist;
    assert.deepEqual([found.bio, found.specializations, found.years_experience], ['BIO', 'Speech', 7]);
    assert.deepEqual(found.qualifications.map((q) => q.title), ['MSc Speech']);
    assert.deepEqual(found.services.map((s) => s.service_name), ['Speech therapy']);
    assert.equal(found.availability.length, 7);
    assert.deepEqual([found.availability[0].start_time, found.availability[0].end_time], ['09:00', '17:00']);
    const slots = await app.call(parent, 'GET', `/api/therapists/directory/${therapist.id}/slots`);
    assert.equal(slots.status, 200);
    for (const { text } of [list, detail, slots]) assert.ok(!text.includes('PRIVATE') && !text.includes('@'), text);
    assert.equal((await app.call(null, 'GET', '/api/therapists/directory')).status, 401);
  });

  test('leaves out everyone who may not be booked, and refuses to book them', async () => {
    for (const [reason, sql] of Object.entries(UNAVAILABLE)) {
      const therapist = await addTherapist(null);
      const shown = async () => (await app.call(parent, 'GET', '/api/therapists/directory?limit=100')).body.therapists.some((t) => t.id === therapist.id);
      assert.equal(await shown(), true);
      await app.query(sql, [therapist.id]);
      assert.equal(await shown(), false, reason);
      for (const path of [`directory/${therapist.id}`, `directory/${therapist.id}/slots`, `${therapist.id}/profile`]) {
        assert.equal((await app.call(parent, 'GET', `/api/therapists/${path}`)).status, 404, `${reason}: ${path}`);
      }
      const refused = await request(parent, therapist, 2);
      assert.equal(refused.status, 404, reason);
      assert.deepEqual(await app.query('SELECT 1 FROM appointment_slots WHERE therapist_id = $1', [therapist.id]), []);
      // Without a booking there is no messaging either.
      assert.equal((await app.call(parent, 'POST', '/api/messages/send', { receiver_id: therapist.id, content: 'Hi' })).status, 403);
    }
  });

  test('leaves out therapists of a suspended organization', async () => {
    const organization = await addOrganization('Suspended');
    await app.query(`INSERT INTO organization_details (organization_id, verification_status) VALUES ($1, 'suspended')`, [organization.id]);
    assert.equal((await request(parent, organization.therapist, 2)).status, 404);
    assert.equal((await app.call(parent, 'GET', `/api/therapists/directory/${organization.therapist.id}`)).status, 404);
  });
});

describe('requesting an appointment', () => {
  test('creates a request owned by the therapist\'s organization', async () => {
    const id = (await request(parent, a.therapist, 2, '10:00', { status: 'confirmed', organization_id: b.id, parent_id: stranger.id, notes: 'Shy at first' })).body.appointment.id;
    const saved = await row(id);
    assert.deepEqual([saved.status, saved.organization_id, saved.parent_id, saved.start_time, saved.end_time, saved.notes],
      ['requested', a.id, parent.id, '10:00:00', '11:00:00', 'Shy at first']);
    const independent = await addTherapist(null);
    assert.equal((await row(await book(parent, independent, 3))).organization_id, null);

    const seenBy = async (login) => (await app.call(login, 'GET', '/api/org-appointments/all?limit=100')).body.appointments.map((x) => x.id);
    assert.ok((await seenBy(a.owner)).includes(id));
    assert.ok(!(await seenBy(b.owner)).includes(id));
  });

  test('is only possible at times the therapist offers', async () => {
    const therapist = await addTherapist(null, { days: [0, 2], start: '09:00', end: '11:30' }); // Monday and Wednesday
    await app.query('INSERT INTO therapist_blocked_dates (user_id, block_date) VALUES ($1, $2)', [therapist.id, '2030-01-09']);
    const { days } = (await app.call(parent, 'GET', `/api/therapists/directory/${therapist.id}/slots?from=2030-01-01&days=14`)).body;
    const times = [{ start_time: '09:00', end_time: '10:00' }, { start_time: '10:00', end_time: '11:00' }];
    assert.deepEqual(days, [ // 9 January, a Wednesday, is blocked
      { date: '2030-01-02', slots: times }, { date: '2030-01-07', slots: times }, { date: '2030-01-14', slots: times }]);

    const at = (date, start, extra) => app.resetLimits(parent) || app.call(parent, 'POST', '/api/appointments/request',
      { therapist_id: therapist.id, appointment_date: date, start_time: start, ...extra });
    for (const [date, start, extra] of [['2030-01-03', '09:00'], ['2030-01-09', '09:00'], ['2030-01-02', '11:00'], ['2030-01-02', '08:00'],
      ['2030-01-02', '09:30'], ['2030-01-02', '09:00', { end_time: '17:00' }], [await day(-1), '09:00'], ['2020-01-01', '09:00']]) {
      assert.equal((await at(date, start, extra)).status, 409, `${date} ${start}`);
    }
    for (const [date, start] of [['x', '09:00'], ['2030-02-30', '09:00'], ['2030-01-02', '25:00'], ['2030-01-02', "09:00'"], [{}, []], ['infinity', '09:00']]) {
      assert.equal((await at(date, start)).status, 400, `${date} ${start}`);
    }
    assert.equal((await at('2030-01-02', '09:00')).status, 201);
  });

  test('never books a time twice, whether for the therapist or the parent', async () => {
    const therapist = await addTherapist(null);
    const first = await book(parent, therapist, 4);
    assert.equal((await request(stranger, therapist, 4)).status, 409);
    assert.equal((await request(parent, therapist, 4)).status, 409);
    // The parent is busy at that time with anyone else as well.
    const other = await addTherapist(null);
    assert.equal((await request(parent, other, 4)).status, 409);
    assert.equal((await request(stranger, other, 4)).status, 201);

    const offered = async (login) => (await app.call(login, 'GET', `/api/therapists/directory/${therapist.id}/slots?from=${await day(4)}&days=1`))
      .body.days[0].slots.map((slot) => slot.start_time);
    assert.ok(!(await offered(stranger)).includes('10:00') && (await offered(stranger)).includes('11:00'));

    // Cancelling frees the time again.
    assert.equal((await setStatus(parent, first, 'cancelled')).status, 200);
    assert.equal((await request(stranger, therapist, 4)).status, 409, 'busy with the other therapist');
    assert.equal((await request(await app.addUser('parent'), therapist, 4)).status, 201);
  });

  test('simultaneous requests give the time to one person only', async () => {
    const therapist = await addTherapist(null);
    const parents = await Promise.all(Array.from({ length: 12 }, () => app.addUser('parent')));
    const statuses = (await Promise.all(parents.map((login) => request(login, therapist, 5)))).map((r) => r.status);
    assert.deepEqual(statuses.sort(), [201, ...Array(11).fill(409)]);

    // One parent, several therapists at the same moment.
    const eager = await app.addUser('parent');
    const therapists = await Promise.all(Array.from({ length: 6 }, () => addTherapist(null)));
    const results = await Promise.all(therapists.map((t) => request(eager, t, 5)));
    assert.equal(results.filter((r) => r.status === 201).length, 1);
    assert.ok(results.every((r) => [201, 409].includes(r.status)));
  });

  test('earlier appointments saved without an end time still count', async () => {
    const therapist = await addTherapist(null);
    await app.query(
      `INSERT INTO appointment_slots (therapist_id, parent_id, appointment_date, start_time, end_time) VALUES ($1, $2, $3, '10:00', '10:00')`,
      [therapist.id, stranger.id, await day(6)]);
    assert.equal((await request(parent, therapist, 6)).status, 409);
    assert.equal((await request(parent, therapist, 6, '11:00')).status, 201);
  });

  test('one parent cannot fill a therapist\'s calendar with requests', async () => {
    const therapist = await addTherapist(null);
    const eager = await app.addUser('parent');
    for (const start of ['09:00', '10:00', '11:00', '12:00', '13:00']) await book(eager, therapist, 7, start);
    assert.equal((await request(eager, therapist, 7, '14:00')).status, 409);
    assert.equal((await request(parent, therapist, 7, '14:00')).status, 201);
  });
});

describe('what a parent may do', () => {
  test('cannot confirm or complete, by any route', async () => {
    const id = await book(parent, a.therapist, 8);
    const past = await held(parent, a.therapist);
    for (const appointment of [id, past]) {
      const before = await row(appointment);
      for (const status of ['confirmed', 'completed']) {
        assert.equal((await setStatus(parent, appointment, status)).status, 403, status);
      }
      for (const status of ['rescheduled', 'requested', 'CONFIRMED', ' confirmed', ['confirmed'], null]) {
        assert.equal((await setStatus(parent, appointment, status)).status, 400, String(status));
      }
      for (const action of ['accept', 'reject', 'complete', 'cancel', 'reschedule']) {
        assert.equal((await act(parent, appointment, action, { appointment_date: '2030-01-01', start_time: '10:00' })).status, 403, action);
      }
      for (const action of ['mark-completed', 'cancel', 'reschedule', 'assign-therapist']) {
        assert.equal((await oversee(parent, appointment, action, { therapist_id: a.therapist.id, appointment_date: '2030-01-01', start_time: '10:00' })).status, 403, action);
      }
      assert.deepEqual(await row(appointment), before);
    }
  });

  test('can cancel their own appointment before it starts, once, and nobody else\'s', async () => {
    const id = await book(parent, a.therapist, 9);
    assert.equal((await setStatus(stranger, id, 'cancelled')).status, 404);
    assert.equal(await statusOf(id), 'requested');
    assert.equal((await act(a.therapist, id, 'accept')).status, 200);
    assert.equal((await setStatus(parent, id, 'cancelled')).status, 200);
    assert.equal((await setStatus(parent, id, 'cancelled')).status, 409);
    const past = await held(parent, a.therapist);
    assert.equal((await setStatus(parent, past, 'cancelled')).status, 409);
    assert.equal(await statusOf(past), 'confirmed');
  });

  test('moving an appointment asks the therapist again, at a free time', async () => {
    const therapist = await addTherapist(null);
    const id = await book(parent, therapist, 10);
    await act(therapist, id, 'accept');
    await book(stranger, therapist, 10, '12:00');
    const move = async (login, start) => app.call(login, 'PUT', `/api/appointments/${id}/reschedule`, { new_date: await day(10), new_start_time: start });
    assert.equal((await move(parent, '12:00')).status, 409);
    assert.equal((await move(parent, '20:00')).status, 409);
    assert.equal((await move(stranger, '13:00')).status, 404);
    assert.equal(await statusOf(id), 'confirmed');
    assert.equal((await move(parent, '13:00')).status, 200);
    const moved = await row(id);
    assert.deepEqual([moved.status, moved.start_time, moved.end_time], ['requested', '13:00:00', '14:00:00']);
  });
});

describe('what a therapist may do', () => {
  test('accepts or rejects requests made to them', async () => {
    const accepted = await book(parent, a.therapist, 11);
    const rejected = await book(parent, a.therapist, 11, '12:00');
    const colleague = await addTherapist(a);
    for (const login of [colleague, b.therapist]) {
      for (const action of ['accept', 'reject', 'cancel', 'complete']) assert.equal((await act(login, accepted, action)).status, 404);
      for (const status of ['confirmed', 'cancelled', 'completed']) assert.equal((await setStatus(login, accepted, status)).status, 404);
    }
    assert.equal(await statusOf(accepted), 'requested');
    assert.equal((await act(a.therapist, accepted, 'accept')).status, 200);
    assert.equal(await statusOf(accepted), 'confirmed');
    assert.equal((await act(a.therapist, rejected, 'reject', { reason: 'Fully booked' })).status, 200);
    const saved = await row(rejected);
    assert.deepEqual([saved.status, saved.cancellation_reason], ['cancelled', 'Fully booked']);
    // A decision is final.
    for (const [id, action] of [[rejected, 'accept'], [rejected, 'complete'], [rejected, 'cancel'], [accepted, 'accept'], [accepted, 'reject']]) {
      assert.equal((await act(a.therapist, id, action)).status, 409, action);
    }
  });

  test('completes only their own confirmed sessions that have begun', async () => {
    const requested = await book(parent, a.therapist, 12);
    assert.equal((await act(a.therapist, requested, 'complete')).status, 409);
    await act(a.therapist, requested, 'accept');
    assert.equal((await act(a.therapist, requested, 'complete')).status, 409, 'not yet begun');
    assert.equal((await setStatus(a.therapist, requested, 'completed')).status, 409);

    const past = await held(parent, a.therapist);
    assert.equal((await act(b.therapist, past, 'complete')).status, 404);
    assert.equal((await act(a.therapist, past, 'complete')).status, 200);
    assert.equal(await statusOf(past), 'completed');
    for (const action of ['accept', 'reject', 'cancel', 'complete', 'reschedule']) {
      assert.equal((await act(a.therapist, past, action, { appointment_date: '2030-01-01', start_time: '10:00' })).status, 409, action);
    }
    assert.equal((await setStatus(a.therapist, await held(stranger, a.therapist), 'completed')).status, 200);
  });

  test('cannot accept after losing verification, but can still cancel', async () => {
    const therapist = await addTherapist(null);
    const id = await book(parent, therapist, 13);
    await app.query(UNAVAILABLE['not verified'], [therapist.id]);
    assert.equal((await act(therapist, id, 'accept')).status, 403);
    assert.equal((await setStatus(therapist, id, 'confirmed')).status, 403);
    assert.equal(await statusOf(id), 'requested');
    assert.equal((await act(therapist, id, 'cancel')).status, 200);
  });

  test('cannot move an appointment onto another, into the past, or to nonsense', async () => {
    const therapist = await addTherapist(null);
    const id = await book(parent, therapist, 14);
    await book(stranger, therapist, 14, '12:00');
    const move = async (body) => (await act(therapist, id, 'reschedule', { appointment_date: await day(14), ...body })).status;
    assert.equal(await move({ start_time: '11:30' }), 409);
    assert.equal(await move({ start_time: '11:00', end_time: '12:30' }), 409);
    assert.equal(await move({ appointment_date: await day(-1), start_time: '10:00' }), 409);
    assert.equal(await move({ start_time: '15:00', end_time: '14:00' }), 400);
    assert.equal(await move({ start_time: 'x' }), 400);
    assert.equal(await move({ start_time: '10:30' }), 200, 'overlapping only itself');
    assert.equal((await row(id)).end_time, '11:30:00');
  });

  test('two old requests for one time cannot both be accepted', async () => {
    const therapist = await addTherapist(null);
    const ids = [];
    for (const login of [parent, stranger]) {
      const [{ id }] = await app.query(
        `INSERT INTO appointment_slots (therapist_id, parent_id, appointment_date, start_time, end_time) VALUES ($1, $2, $3, '10:00', '11:00') RETURNING id`,
        [therapist.id, login.id, await day(15)]);
      ids.push(id);
    }
    const statuses = (await Promise.all(ids.map((id) => act(therapist, id, 'accept')))).map((r) => r.status);
    assert.deepEqual(statuses.sort(), [200, 409]);
  });
});

describe('what an organization administrator may do', () => {
  test('sees, proposes changes to, and cancels appointments of their own organization', async () => {
    const id = await book(parent, a.therapist, 16);
    const colleague = await addTherapist(a);
    const target = { appointment_date: await day(16), start_time: '15:00' };
    assert.equal((await oversee(a.owner, id, 'reschedule', target)).status, 200);
    assert.equal((await app.answerProposal(parent, id)).status, 200);
    assert.equal((await oversee(a.owner, id, 'assign-therapist', { therapist_id: colleague.id })).status, 200);
    assert.equal((await app.answerProposal(parent, id)).status, 200);
    assert.equal((await row(id)).organization_id, a.id);
    assert.equal((await oversee(a.owner, id, 'cancel', { reason: 'Closed' })).status, 200);
    const saved = await row(id);
    assert.deepEqual([saved.status, saved.cancellation_reason], ['cancelled', 'Closed']);
    for (const [action, body] of [['cancel', {}], ['reschedule', target], ['assign-therapist', { therapist_id: a.therapist.id }]]) {
      assert.equal((await oversee(a.owner, id, action, body)).status, 409, action);
    }
  });

  test('cannot mark a session completed or accept a request for the therapist', async () => {
    const past = await held(parent, a.therapist);
    assert.equal((await oversee(a.owner, past, 'mark-completed')).status, 403);
    assert.equal((await act(a.owner, past, 'complete')).status, 403);
    assert.equal((await setStatus(a.owner, past, 'completed')).status, 404);
    assert.equal(await statusOf(past), 'confirmed');
    const id = await book(parent, a.therapist, 17);
    assert.equal((await act(a.owner, id, 'accept')).status, 403);
    assert.equal((await setStatus(a.owner, id, 'confirmed')).status, 404);
  });

  test('cannot reach another organization\'s or an independent therapist\'s appointments', async () => {
    const theirs = await book(parent, a.therapist, 18);
    const independent = await book(parent, await addTherapist(null), 18, '12:00');
    for (const id of [theirs, independent]) {
      const before = await row(id);
      for (const [action, body] of [['cancel', {}], ['mark-completed', {}], ['assign-therapist', { therapist_id: b.therapist.id }],
        ['reschedule', { appointment_date: await day(19), start_time: '15:00' }]]) {
        assert.equal((await oversee(b.owner, id, action, body)).status, 404, action);
      }
      assert.equal((await app.call(b.owner, 'DELETE', `/api/org-appointments/${id}`)).status, 404);
      assert.deepEqual(await row(id), before);
    }
    // Nor hand their own to someone outside.
    assert.equal((await oversee(a.owner, theirs, 'assign-therapist', { therapist_id: b.therapist.id })).status, 404);
  });

  test('cannot create a conflict or assign an unverified therapist', async () => {
    const id = await book(parent, a.therapist, 20);
    const busy = await addTherapist(a);
    await book(stranger, busy, 20);
    assert.equal((await oversee(a.owner, id, 'assign-therapist', { therapist_id: busy.id })).status, 409);
    const unverified = await app.addUser('therapist', { organizationId: a.id });
    assert.equal((await oversee(a.owner, id, 'assign-therapist', { therapist_id: unverified.id })).status, 409);
    await book(stranger, a.therapist, 20, '12:00');
    assert.equal((await oversee(a.owner, id, 'reschedule', { appointment_date: await day(20), start_time: '12:30' })).status, 409);
    assert.equal((await row(id)).therapist_id, a.therapist.id);
  });
});

describe('messaging after a booking', () => {
  test('opens with the request, reports the decision, and stays between the two', async () => {
    const family = await app.addUser('parent');
    const therapist = await addTherapist(b);
    const send = (from, to) => app.call(from, 'POST', '/api/messages/send', { receiver_id: to.id, content: 'Hello' });
    assert.equal((await send(family, therapist)).status, 403, 'before booking');

    const response = await request(family, therapist, 21, '10:00', { notes: 'He is four' });
    const { id } = response.body.appointment;
    const { conversations } = (await app.call(therapist, 'GET', '/api/therapists/messages/conversations')).body;
    assert.deepEqual(conversations.map((c) => c.id), [family.id]);
    assert.equal((await send(family, therapist)).status, 201);
    assert.equal((await send(therapist, family)).status, 201);
    await act(therapist, id, 'accept');

    const thread = (await app.call(family, 'GET', `/api/messages/conversation/${therapist.id}`)).body.messages;
    assert.deepEqual(thread.map((m) => [m.sender_id === family.id, m.message_type]),
      [[true, 'appointment_notice'], [true, 'general'], [false, 'general'], [false, 'appointment_notice']]);
    assert.match(thread[0].content, /10:00.*He is four/s);
    assert.match(thread[3].content, /accepted/);

    assert.equal((await send(stranger, therapist)).status, 403);
    assert.equal((await send(b.owner, family)).status, 403);
    // A refused booking leaves no message behind.
    const other = await app.addUser('parent');
    assert.equal((await request(other, therapist, 21)).status, 409);
    assert.deepEqual(await app.query('SELECT 1 FROM messages WHERE sender_id = $1', [other.id]), []);
  });

  test('the parent\'s list shows unread messages, without the therapist\'s email', async () => {
    const family = await app.addUser('parent');
    const id = await book(family, b.therapist, 22);
    await act(b.therapist, id, 'accept');
    const mine = await app.call(family, 'GET', '/api/appointments/parent');
    const [appointment] = mine.body.appointments;
    assert.deepEqual([appointment.id, appointment.status, appointment.date, appointment.unread_messages], [id, 'confirmed', await day(22), 1]);
    assert.ok(!mine.text.includes('@'));
  });
});

describe('the specialist directory', () => {
  test('still works, separately', async () => {
    const [{ id }] = await app.query(`INSERT INTO specialists (name, type, specialty, location) VALUES ('Listed Doctor', 'specialist', 'Speech', 'Kathmandu') RETURNING id`);
    const listed = await app.call(parent, 'GET', '/api/specialists?type=specialist');
    assert.ok(listed.text.includes('Listed Doctor'));
    assert.ok(!(await app.call(parent, 'GET', '/api/therapists/directory')).text.includes('Listed Doctor'));
    const count = async () => (await app.query('SELECT COUNT(*)::int AS n FROM appointment_slots'))[0].n;
    const before = await count();
    const booked = await app.call(parent, 'POST', '/api/appointments', { specialist_id: id, appointment_date: '2030-01-01', appointment_time: '10:30 AM' });
    assert.ok(booked.status < 300, booked.text);
    assert.ok((await app.call(parent, 'GET', '/api/appointments')).text.includes('Listed Doctor'));
    assert.equal(await count(), before);
  });
});

describe('weekly availability', () => {
  test('needs a real day and times, and a day can be removed by its owner only', async () => {
    const therapist = await addTherapist(null, { days: [] });
    const set = (body) => app.call(therapist, 'POST', '/api/therapists/availability', body);
    for (const body of [{ day_of_week: 7, start_time: '09:00', end_time: '10:00' }, { day_of_week: 1, start_time: '10:00', end_time: '09:00' },
      { day_of_week: 1, start_time: '10:00' }, { day_of_week: 1, start_time: 'x', end_time: 'y' }]) {
      assert.equal((await set(body)).status, 400, JSON.stringify(body));
    }
    const { id } = (await set({ day_of_week: 1, start_time: '09:00', end_time: '12:00' })).body.availability;
    assert.equal((await app.call(a.therapist, 'DELETE', `/api/therapists/availability/${id}`)).status, 404);
    assert.equal((await app.call(therapist, 'DELETE', `/api/therapists/availability/${id}`)).status, 200);
    assert.deepEqual((await app.call(therapist, 'GET', '/api/therapists/availability')).body.availability, []);
  });
});
