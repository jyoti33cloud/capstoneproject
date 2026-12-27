// Appointments are never deleted or changed silently, unanswered requests expire, and
// what was verified about a therapist stays what parents see. Run with `npm test`.
const assert = require('node:assert/strict');
const { after, afterEach, before, describe, test } = require('node:test');
const { startApp } = require('./support/app');

let app;
let a;
let b;
let parent;
let admin;
let emails;
let offset = 10; // Every booking on its own day

const day = async (days) => (await app.query(
  `SELECT TO_CHAR((NOW() AT TIME ZONE 'Asia/Kathmandu')::date + $1::int, 'YYYY-MM-DD') AS date`, [days]))[0].date;

async function addTherapist(organization, name = 'Therapist') {
  const therapist = await app.makeBookable(await app.addUser('therapist', { organizationId: organization?.id ?? null }));
  await app.query('UPDATE users SET name = $1 WHERE id = $2', [name, therapist.id]);
  return therapist;
}

async function addOrganization(name) {
  const [{ id }] = await app.query(`INSERT INTO organizations (name, type) VALUES ($1, 'therapy_center') RETURNING id`, [name]);
  return {
    id, owner: await app.addUser('organization_admin', { organizationId: id }),
    therapist: await addTherapist({ id }, `First ${name}`), colleague: await addTherapist({ id }, `Second ${name}`)
  };
}

const ask = (login, therapist, date, start = '10:00') => app.call(login, 'POST', '/api/appointments/request',
  { therapist_id: therapist.id, appointment_date: date, start_time: start });

async function book({ login = parent, therapist = a.therapist, confirmed = false } = {}) {
  app.resetLimits(login);
  const date = await day(offset++);
  const response = await ask(login, therapist, date);
  assert.equal(response.status, 201, response.text);
  const { id } = response.body.appointment;
  if (confirmed) assert.equal((await act(therapist, id, 'accept')).status, 200);
  return { id, date };
}

const row = async (id) => (await app.query('SELECT * FROM appointment_slots WHERE id = $1', [id]))[0];
const act = (login, id, action, body = {}) => app.call(login, 'PUT', `/api/therapist/appointments/${id}/${action}`, body);
const oversee = (login, id, action, body = {}) => app.call(login, 'PUT', `/api/org-appointments/${id}/${action}`, body);
const mine = async (login, id) => (await app.call(login, 'GET', '/api/appointments/parent')).body.appointments.find((one) => one.id === id);
const answer = (login, id, proposalId, approve) =>
  app.call(login, 'PUT', `/api/appointments/${id}/proposed-change`, { proposal_id: proposalId, approve });
const history = async (login, id) => (await app.call(login, 'GET', `/api/appointments/${id}/history`)).body.history.map((one) => [one.action, one.by]);
const age = (id, hours) => app.query(`UPDATE appointment_slots SET updated_at = NOW() - $2 * INTERVAL '1 hour' WHERE id = $1`, [id, hours]);
const messages = async (from, to) => (await app.query(
  'SELECT content FROM messages WHERE sender_id = $1 AND receiver_id = $2 ORDER BY id', [from.id, to.id])).map((m) => m.content);

before(async () => {
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};
  app = await startApp();
  emails = require('../services/emailService');
  a = await addOrganization('Alpha');
  b = await addOrganization('Beta');
  parent = await app.addUser('parent');
  admin = await app.addUser('admin');
});

afterEach(() => { delete process.env.BOOKING_REQUEST_EXPIRY_HOURS; });
after(() => app?.stop());

describe('deleting appointments', () => {
  test('is refused to everyone, and nothing is lost', async () => {
    const { id } = await book({ confirmed: true });
    await app.query(`UPDATE appointment_slots SET appointment_date = CURRENT_DATE - 2 WHERE id = $1`, [id]);
    await act(a.therapist, id, 'complete');
    await act(a.therapist, id, 'notes', { notes: 'THERAPY NOTE' });
    const before = [await row(id), await app.query('SELECT * FROM progress_notes WHERE appointment_id = $1', [id]), await history(parent, id)];
    assert.equal(before[1].length, 1);
    for (const [login, status] of [[a.owner, 403], [b.owner, 404], [a.therapist, 403], [parent, 403], [admin, 403], [null, 401]]) {
      assert.equal((await app.call(login, 'DELETE', `/api/org-appointments/${id}`)).status, status);
    }
    // This route is for the specialist directory; it must not reach these appointments.
    for (const login of [parent, a.therapist, a.owner, admin]) await app.call(login, 'DELETE', `/api/appointments/${id}`);
    for (const person of [parent, a.therapist]) {
      assert.equal((await app.call(admin, 'DELETE', `/api/admin/users/${person.id}/delete`)).status, 409);
    }
    assert.deepEqual([await row(id), await app.query('SELECT * FROM progress_notes WHERE appointment_id = $1', [id]), await history(parent, id)], before);
  });

  test('no route contains a statement that deletes appointments or notes', () => {
    const fs = require('node:fs');
    for (const folder of ['routes', 'lib']) {
      for (const file of fs.readdirSync(`${__dirname}/../${folder}`)) {
        assert.doesNotMatch(fs.readFileSync(`${__dirname}/../${folder}/${file}`, 'utf8'), /DELETE\s+FROM\s+(appointment_slots|progress_notes|audit_logs)/i, file);
      }
    }
  });

  test('cancelling keeps the appointment and its history', async () => {
    const { id } = await book({ confirmed: true });
    assert.equal((await oversee(a.owner, id, 'cancel', { reason: 'Closed' })).status, 200);
    assert.deepEqual(await history(parent, id), [['REQUESTED', 'parent'], ['ACCEPTED', 'therapist'], ['CANCELLED', 'organization']]);
    assert.equal((await app.query(`SELECT admin_id FROM audit_logs WHERE action = 'APPOINTMENT_CANCELLED' AND entity_id = $1`, [id]))[0].admin_id, a.owner.id);
  });

  test('a directory listing with bookings cannot be deleted', async () => {
    const [{ id }] = await app.query(`INSERT INTO specialists (name, type) VALUES ('Doctor', 'specialist') RETURNING id`);
    await app.call(parent, 'POST', '/api/appointments', { specialist_id: id, appointment_date: '2030-01-01', appointment_time: '10:30 AM' });
    assert.equal((await app.call(admin, 'DELETE', `/api/admin/therapists/${id}`)).status, 409);
    assert.ok((await app.call(parent, 'GET', '/api/appointments')).text.includes('Doctor'));
    const [{ id: unused }] = await app.query(`INSERT INTO specialists (name, type) VALUES ('Unused', 'specialist') RETURNING id`);
    assert.equal((await app.call(admin, 'DELETE', `/api/admin/therapists/${unused}`)).status, 200);
  });
});

describe('changes by an organization', () => {
  test('another time takes effect only when the parent approves', async () => {
    const { id, date } = await book({ confirmed: true });
    const before = await row(id);
    const target = { appointment_date: date, start_time: '15:00', end_time: '16:30' };
    const response = await oversee(a.owner, id, 'reschedule', target);
    assert.equal(response.status, 200, response.text);
    assert.match(response.body.message, /approval/);
    assert.deepEqual(await row(id), before);

    const { pending_change: change } = await mine(parent, id);
    assert.deepEqual([change.by, change.from.start, change.to.start, change.to.end, change.to.therapist_name],
      ['organization', '10:00', '15:00', '16:30', 'First Alpha']);
    for (const [login, status] of [[a.owner, 404], [a.therapist, 404], [b.owner, 404], [await app.addUser('parent'), 404], [null, 401]]) {
      assert.equal((await answer(login, id, change.id, true)).status, status);
    }
    for (const [proposal, approve] of [[change.id, 'true'], [change.id, undefined], ['x', true], [null, true]]) {
      assert.equal((await answer(parent, id, proposal, approve)).status, 400);
    }
    assert.equal((await answer(parent, id, change.id + 1000, true)).status, 409);
    assert.deepEqual(await row(id), before);

    assert.equal((await answer(parent, id, change.id, true)).status, 200);
    const after = await row(id);
    assert.deepEqual([after.status, after.start_time, after.end_time], ['confirmed', '15:00:00', '16:30:00']);
    assert.equal((await answer(parent, id, change.id, false)).status, 409, 'only once');
    assert.equal((await mine(parent, id)).pending_change, null);
    assert.deepEqual((await history(a.owner, id)).slice(-2), [['CHANGE_PROPOSED', 'organization'], ['CHANGE_APPROVED', 'parent']]);
    assert.match((await messages(parent, a.therapist)).at(-1), /moved to .*15:00.*organization/);
  });

  test('declining leaves everything as it was', async () => {
    const { id, date } = await book({ confirmed: true });
    const before = await row(id);
    await oversee(a.owner, id, 'reschedule', { appointment_date: date, start_time: '16:00' });
    assert.equal((await app.answerProposal(parent, id, false)).status, 200);
    assert.deepEqual(await row(id), before);
    assert.deepEqual((await history(parent, id)).at(-1), ['CHANGE_DECLINED', 'parent']);
  });

  test('another therapist needs the parent\'s approval and then their own', async () => {
    const { id } = await book({ confirmed: true });
    assert.equal((await oversee(a.owner, id, 'assign-therapist', { therapist_id: a.colleague.id })).status, 200);
    assert.equal((await row(id)).therapist_id, a.therapist.id);
    assert.equal((await act(a.colleague, id, 'accept')).status, 404);
    assert.equal((await mine(parent, id)).pending_change.to.therapist_name, 'Second Alpha');
    assert.equal((await app.answerProposal(parent, id)).status, 200);
    const after = await row(id);
    assert.deepEqual([after.therapist_id, after.status, after.organization_id], [a.colleague.id, 'requested', a.id]);
    assert.match((await messages(parent, a.therapist)).at(-1), /given to another therapist/);
    assert.match((await messages(parent, a.colleague)).at(-1), /Appointment request/);
    assert.equal((await act(a.colleague, id, 'accept')).status, 200);
  });

  test('a proposal ends with a newer one, a move or a cancellation, but not by accepting', async () => {
    const { id, date } = await book();
    const propose = async (start) => {
      assert.equal((await oversee(a.owner, id, 'reschedule', { appointment_date: date, start_time: start })).status, 200);
      return (await mine(parent, id)).pending_change.id;
    };
    const first = await propose('13:00');
    const second = await propose('14:00');
    assert.equal((await answer(parent, id, first, true)).status, 409);
    await act(a.therapist, id, 'accept');
    assert.equal((await mine(parent, id)).pending_change.id, second);
    await act(a.therapist, id, 'reschedule', { appointment_date: date, start_time: '11:00' });
    assert.equal((await answer(parent, id, second, true)).status, 409);
    const third = await propose('14:00');
    await oversee(a.owner, id, 'cancel');
    assert.equal((await answer(parent, id, third, true)).status, 409);
    assert.equal((await row(id)).status, 'cancelled');
  });

  test('the time is checked again when the parent approves', async () => {
    const { id, date } = await book({ confirmed: true });
    await oversee(a.owner, id, 'reschedule', { appointment_date: date, start_time: '15:00' });
    const other = await app.addUser('parent');
    assert.equal((await ask(other, a.therapist, date, '15:00')).status, 201);
    assert.equal((await app.answerProposal(parent, id)).status, 409);
    assert.equal((await row(id)).start_time, '10:00:00');
    assert.equal((await oversee(a.owner, id, 'reschedule', { appointment_date: date, start_time: '15:30' })).status, 409);

    // The same for a therapist who has lost their verification or left meanwhile.
    for (const sql of [`UPDATE therapist_profiles SET is_verified = FALSE WHERE user_id = $1`, 'UPDATE users SET organization_id = NULL WHERE id = $1']) {
      const recruit = await addTherapist(a);
      const next = await book();
      assert.equal((await oversee(a.owner, next.id, 'assign-therapist', { therapist_id: recruit.id })).status, 200);
      await app.query(sql, [recruit.id]);
      assert.ok([404, 409].includes((await app.answerProposal(parent, next.id)).status));
      assert.equal((await row(next.id)).therapist_id, a.therapist.id);
    }
  });

  test('approving and booking the same time at once never gives both', async () => {
    for (let round = 0; round < 6; round++) {
      const { id, date } = await book({ confirmed: true });
      await oversee(a.owner, id, 'reschedule', { appointment_date: date, start_time: '15:00' });
      const change = (await mine(parent, id)).pending_change.id;
      const others = await Promise.all([1, 2, 3].map(() => app.addUser('parent')));
      const results = await Promise.all([answer(parent, id, change, true), ...others.map((login) => ask(login, a.therapist, date, '15:00'))]);
      assert.equal(results.filter((r) => r.status < 300).length, 1, results.map((r) => r.status).join());
    }
  });
});

describe('changes by a therapist', () => {
  test('are told to the parent and stay on record', async () => {
    const { id, date } = await book({ confirmed: true });
    assert.equal((await act(a.therapist, id, 'reschedule', { appointment_date: date, start_time: '17:00' })).status, 200);
    const seen = await mine(parent, id);
    assert.deepEqual([seen.last_change.action, seen.last_change.by, seen.last_change.from.start, seen.last_change.to.start], ['MOVED', 'therapist', '10:00', '17:00']);
    assert.ok(seen.unread_messages >= 1);
    const notice = (await messages(a.therapist, parent)).at(-1);
    assert.match(notice, /10:00.*moved to .*17:00/);

    // The therapist cannot alter or remove that message, nor the parent's.
    const [{ id: message }] = await app.query('SELECT id FROM messages WHERE content = $1', [notice]);
    await app.call(parent, 'POST', '/api/messages/send', { receiver_id: a.therapist.id, content: 'I objected' });
    assert.equal((await app.call(a.therapist, 'PUT', `/api/therapists/messages/${message}/edit`, { subject: 'x', content: 'x' })).status, 404);
    assert.equal((await app.call(a.therapist, 'DELETE', `/api/therapists/messages/${message}`)).status, 404);
    await app.call(a.therapist, 'POST', '/api/messages/send', { receiver_id: parent.id, content: 'My own words' });
    assert.equal((await app.call(a.therapist, 'DELETE', `/api/therapists/messages/conversation/${parent.id}`)).status, 200);
    assert.ok((await messages(a.therapist, parent)).includes(notice) && !(await messages(a.therapist, parent)).includes('My own words'));
    assert.ok((await messages(parent, a.therapist)).includes('I objected'));
    // Nor write one that looks like it.
    assert.equal((await app.call(a.therapist, 'POST', '/api/therapists/messages/send',
      { parent_id: parent.id, message_type: 'appointment_notice', content: 'x' })).status, 400);
  });

  test('the history is only for the people in it and its organization', async () => {
    const { id } = await book();
    for (const login of [parent, a.therapist, a.owner]) assert.equal((await app.call(login, 'GET', `/api/appointments/${id}/history`)).status, 200);
    for (const login of [b.owner, b.therapist, a.colleague, await app.addUser('parent')]) {
      assert.equal((await app.call(login, 'GET', `/api/appointments/${id}/history`)).status, 404);
    }
  });
});

describe('unanswered requests', () => {
  const free = async (login, therapist, date) => (await app.call(login, 'GET', `/api/therapists/directory/${therapist.id}/slots?from=${date}&days=1`))
    .body.days[0].slots.some((slot) => slot.start_time === '10:00');

  test('expire after 48 hours, free the time, and can no longer be accepted', async () => {
    const other = await app.addUser('parent');
    const { id, date } = await book();
    await age(id, 47.9);
    assert.equal(await free(other, a.therapist, date), false);
    assert.equal((await ask(other, a.therapist, date)).status, 409);
    await age(id, 48.1);
    assert.equal(await free(other, a.therapist, date), true);
    assert.equal((await ask(other, a.therapist, date)).status, 201);
    const expired = await row(id);
    assert.deepEqual([expired.status, /Expired/.test(expired.cancellation_reason)], ['cancelled', true]);
    assert.deepEqual((await history(parent, id)).at(-1), ['EXPIRED', 'system']);
    assert.equal((await act(a.therapist, id, 'accept')).status, 409);
  });

  test('answering too late is refused and recorded', async () => {
    const { id } = await book();
    await age(id, 49);
    const late = await act(a.therapist, id, 'accept');
    assert.equal(late.status, 409);
    assert.match(late.body.error, /expired/);
    assert.equal((await row(id)).status, 'cancelled');
  });

  test('accepting and taking an expired time at once never gives both', async () => {
    for (let round = 0; round < 8; round++) {
      const { id, date } = await book();
      // Expires while these requests are running.
      await app.query(`UPDATE appointment_slots SET updated_at = NOW() - INTERVAL '48 hours' + $2 * INTERVAL '1 millisecond' WHERE id = $1`, [id, round * 4]);
      const others = await Promise.all([1, 2, 3].map(() => app.addUser('parent')));
      await Promise.all([act(a.therapist, id, 'accept'), ...others.map((login) => ask(login, a.therapist, date))]);
      const [{ count }] = await app.query(
        `SELECT COUNT(*)::int FROM appointment_slots WHERE therapist_id = $1 AND appointment_date = $2 AND status <> 'cancelled'`, [a.therapist.id, date]);
      assert.equal(count <= 1, true, `round ${round}: ${count}`);
    }
  });

  test('confirmed appointments never expire; a new time starts the wait again', async () => {
    const { id } = await book({ confirmed: true });
    await age(id, 1000);
    const { id: moved, date } = await book();
    await age(moved, 40);
    app.resetLimits(parent);
    assert.equal((await app.call(parent, 'PUT', `/api/appointments/${moved}/reschedule`, { new_date: date, new_start_time: '12:00' })).status, 200);
    await require('../lib/booking').expireOverdueRequests();
    assert.deepEqual([(await row(id)).status, (await row(moved)).status], ['confirmed', 'requested']);
    const left = new Date((await mine(parent, moved)).expires_at) - Date.now();
    assert.ok(left > 47.9 * 3600000 && left <= 48 * 3600000);
  });

  test('the regular sweep finds them without anyone asking', async () => {
    const { id } = await book();
    await age(id, 49);
    const { expireOverdueRequests } = require('../lib/booking');
    await Promise.all([expireOverdueRequests(), expireOverdueRequests()]);
    assert.equal((await row(id)).status, 'cancelled');
    assert.equal((await history(parent, id)).filter(([action]) => action === 'EXPIRED').length, 1);
  });

  test('the time limit can be set, and nonsense falls back to 48 hours', async () => {
    const { expireOverdueRequests } = require('../lib/booking');
    const { id } = await book();
    await age(id, 100);
    process.env.BOOKING_REQUEST_EXPIRY_HOURS = '0';
    await expireOverdueRequests();
    assert.equal((await row(id)).status, 'requested');
    await app.query(`UPDATE appointment_slots SET appointment_date = CURRENT_DATE - 2 WHERE id = $1`, [id]);
    await expireOverdueRequests();
    assert.equal((await row(id)).status, 'cancelled', 'its own time has passed');

    const { id: second } = await book();
    await age(second, 3);
    for (const value of ['-1', 'x', '99999', '', '1; DROP TABLE users', '4']) {
      process.env.BOOKING_REQUEST_EXPIRY_HOURS = value;
      await expireOverdueRequests();
      assert.equal((await row(second)).status, 'requested', value);
    }
    process.env.BOOKING_REQUEST_EXPIRY_HOURS = '2.5';
    await expireOverdueRequests();
    assert.equal((await row(second)).status, 'cancelled');
  });
});

describe('reminders', () => {
  const remind = (login, id) => app.call(login, 'POST', `/api/therapist/appointments/${id}/send-reminder`);

  test('reach the parent, and the answer says what was really sent', async () => {
    const original = emails.sendAppointmentReminder;
    try {
      const sent = [];
      emails.sendAppointmentReminder = async (...args) => { sent.push(args); return false; };
      const { id, date } = await book({ confirmed: true });
      assert.equal((await remind(b.therapist, id)).status, 404);
      const first = await remind(a.therapist, id);
      assert.deepEqual([first.status, first.body.emailed], [200, false]);
      assert.match(first.body.message, /No email/);
      assert.ok(!first.text.includes('@'));
      assert.match((await messages(a.therapist, parent)).at(-1), new RegExp(`Reminder: .*${date}`));
      assert.deepEqual([sent.length, sent[0][0]], [1, parent.email]);
      assert.equal((await remind(a.therapist, id)).status, 409, 'not again right away');
      assert.equal(sent.length, 1);

      emails.sendAppointmentReminder = async () => true;
      assert.match((await remind(a.therapist, (await book({ confirmed: true })).id)).body.message, /by email/);
      assert.equal((await remind(a.therapist, (await book()).id)).status, 409, 'not confirmed');
    } finally {
      emails.sendAppointmentReminder = original;
    }
  });

  test('the real email service reports failure without settings, and never uses names as HTML', async () => {
    const file = require.resolve('../services/emailService.js');
    const stub = require.cache[file];
    const nodemailer = require('nodemailer');
    const { createTransport } = nodemailer;
    const saved = [process.env.EMAIL_USER, process.env.EMAIL_PASSWORD];
    const outbox = [];
    try {
      nodemailer.createTransport = () => ({ sendMail: async (mail) => outbox.push(mail) });
      delete require.cache[file];
      const real = require(file);
      delete process.env.EMAIL_USER;
      assert.equal(await real.sendAppointmentReminder('p@example.test', 'P', 'T', 'D', 'H'), false);
      assert.equal(outbox.length, 0);
      Object.assign(process.env, { EMAIL_USER: 'x', EMAIL_PASSWORD: 'x' });
      assert.equal(await real.sendAppointmentReminder('p@example.test', '<a href="//evil">P</a>', 'T', 'D', 'H'), true);
      await real.sendWelcomeEmail('p@example.test', '<img src=x>');
      for (const mail of outbox) assert.doesNotMatch(mail.html, /<a |<img/);
    } finally {
      nodemailer.createTransport = createTransport;
      require.cache[file] = stub;
      ['EMAIL_USER', 'EMAIL_PASSWORD'].forEach((key, index) => {
        if (saved[index] === undefined) delete process.env[key]; else process.env[key] = saved[index];
      });
    }
  });
});

describe('after a therapist is verified', () => {
  const save = (login, body) => app.call(login, 'POST', '/api/therapists/profile',
    { bio: 'Hello', years_experience: 5, consultation_fee: 100, languages: 'Nepali', specializations: 'Speech', ...body });
  const approve = (id, body = {}) => app.call(admin, 'PUT', `/api/admin/therapist-verification/${id}/approve`, body);
  const add = (login, title) => app.call(login, 'POST', '/api/therapists/qualifications', { title, issue_date: '', expiry_date: '' });
  const shown = async (therapist) => {
    const response = await app.call(parent, 'GET', `/api/therapists/directory/${therapist.id}`);
    return response.status === 200 ? response.body.therapist.qualifications.map((q) => q.title) : response.status;
  };

  async function addVerified() {
    const therapist = await app.addUser('therapist');
    assert.equal((await save(therapist)).status, 200);
    assert.equal((await add(therapist, 'Old degree')).status, 201);
    assert.equal((await approve(therapist.id)).status, 200);
    return therapist;
  }

  test('a new qualification is hidden from parents until it is approved', async () => {
    const therapist = await addVerified();
    assert.deepEqual(await shown(therapist), ['Old degree']);
    await add(therapist, 'Invented PhD');
    assert.deepEqual(await shown(therapist), ['Old degree']);
    const own = (await app.call(therapist, 'GET', '/api/therapists/qualifications')).body.qualifications;
    assert.deepEqual(own.map((q) => [q.title, q.reviewed]).sort(), [['Invented PhD', false], ['Old degree', true]]);
    const list = (await app.call(admin, 'GET', '/api/admin/therapist-verification/applications?status=approved&limit=100')).body.applications;
    assert.equal(list.find((one) => one.id === therapist.id).new_qualification_count, 1);
    assert.equal((await approve(therapist.id)).status, 200);
    assert.deepEqual(await shown(therapist), ['Invented PhD', 'Old degree'].sort().reverse());
  });

  test('a verified qualification cannot be removed by the therapist, a new one can', async () => {
    const therapist = await addVerified();
    await add(therapist, 'Typo');
    const own = (await app.call(therapist, 'GET', '/api/therapists/qualifications')).body.qualifications;
    const remove = (title, login = therapist) => app.call(login, 'DELETE', `/api/therapists/qualifications/${own.find((q) => q.title === title).id}`);
    assert.equal((await remove('Typo', a.therapist)).status, 404);
    assert.equal((await remove('Old degree')).status, 409);
    assert.equal((await remove('Typo')).status, 200);
    await app.call(admin, 'PUT', `/api/admin/therapist-verification/${therapist.id}/revoke-verification`, {});
    assert.equal((await remove('Old degree')).status, 409, 'also after losing verification');
  });

  test('changing specializations or experience needs a new review', async () => {
    const therapist = await addVerified();
    for (const change of [{ specializations: 'Surgery' }, { years_experience: 40 }, { specializations: '' }]) {
      const refused = await save(therapist, change);
      assert.deepEqual([refused.status, refused.body.code], [409, 'REVIEW_REQUIRED']);
    }
    assert.equal((await save(therapist, { bio: 'New text', consultation_fee: 200 })).body.profile.is_verified, true);
    const { profile } = (await save(therapist, { specializations: 'Surgery', confirm_review: true })).body;
    assert.deepEqual([profile.is_verified, profile.verification_status, profile.specializations], [false, 'pending', 'Surgery']);
    assert.equal(await shown(therapist), 404);
    const [{ changes }] = await app.query(`SELECT changes FROM audit_logs WHERE action = 'CHANGE_VERIFIED_PROFILE' AND entity_id = $1`, [therapist.id]);
    assert.deepEqual([changes.from.specializations, changes.to.specializations], ['Speech', 'Surgery']);
    // A therapist cannot use the confirmation to verify themselves.
    assert.equal((await save(therapist, { confirm_review: true, is_verified: true, verification_status: 'approved' })).body.profile.is_verified, false);
  });

  test('the verified name cannot be changed', async () => {
    const therapist = await addVerified();
    assert.equal((await app.call(therapist, 'PUT', '/api/profile', { name: 'Dr. Someone Else' })).status, 409);
    assert.equal((await app.call(therapist, 'PUT', '/api/profile', { city: 'Pokhara' })).status, 200);
    assert.equal((await app.call(parent, 'PUT', '/api/profile', { name: 'New Name' })).status, 200);
  });

  test('an administrator does not approve what was added after they looked', async () => {
    const therapist = await app.addUser('therapist');
    await save(therapist);
    await add(therapist, 'Seen');
    const { profile, qualifications } = (await app.call(admin, 'GET', `/api/admin/therapist-verification/${therapist.id}/profile`)).body;
    const seen = { qualification_id: qualifications[0].id, specializations: profile.specializations, years_experience: profile.years_experience };
    await add(therapist, 'Slipped in');
    assert.equal((await approve(therapist.id, { seen })).status, 409);
    const slipped = (await app.query(`SELECT id FROM therapist_qualifications WHERE title = 'Slipped in'`))[0].id;
    await save(therapist, { specializations: 'Surgery' });
    assert.equal((await approve(therapist.id, { seen: { ...seen, qualification_id: slipped } })).status, 409);
    assert.equal((await approve(therapist.id, { seen: { ...seen, qualification_id: slipped, specializations: 'Surgery' } })).status, 200);
  });

  test('only therapists have a therapist profile', async () => {
    const other = await app.addUser('parent');
    assert.equal((await save(other)).status, 403);
    assert.equal((await add(other, 'x')).status, 403);
  });
});

describe('request limits', () => {
  test('stop one account from flooding bookings and messages, and nobody else', async () => {
    const eager = await app.addUser('parent');
    const { date } = { date: await day(5) };
    const booked = [];
    for (let i = 0; i < 22; i++) booked.push((await ask(eager, { id: 0 }, date)).status);
    assert.deepEqual([booked.filter((s) => s === 404).length, booked.at(-1)], [20, 429]);
    // The same count covers moving, and the answer explains it.
    const move = await app.call(eager, 'PUT', '/api/appointments/1/reschedule', {});
    assert.deepEqual([move.status, move.body.code], [429, 'RATE_LIMITED']);

    const talker = await app.addUser('parent');
    const texts = await Promise.all(Array.from({ length: 65 }, () =>
      app.call(talker, 'POST', '/api/messages/send', { receiver_id: a.therapist.id, content: 'x' })));
    assert.deepEqual([texts.filter((r) => r.status === 403).length, texts.filter((r) => r.status === 429).length], [60, 5]);

    const calm = await app.addUser('parent');
    assert.equal((await ask(calm, { id: 0 }, date)).status, 404);
    assert.equal((await app.call(eager, 'GET', '/api/appointments/parent')).status, 200, 'reading still works');
  });

  test('cover posting, and every change taken together', async () => {
    const eager = await app.addUser('parent');
    const posts = [];
    for (let i = 0; i < 21; i++) posts.push((await app.call(eager, 'POST', '/api/community/posts', { title: 'T', body: 'B' })).status);
    assert.deepEqual([posts[19], posts[20]], [200, 429]);
    const busy = await app.addUser('parent');
    const statuses = await Promise.all(Array.from({ length: 125 }, () => app.call(busy, 'PUT', '/api/profile', { city: 'X' })));
    assert.equal(statuses.filter((r) => r.status === 429).length, 5);
  });
});

describe('what is public', () => {
  test('generated picture links with email addresses are never sent out', async () => {
    const person = await app.addUser('therapist');
    await app.query('UPDATE users SET avatar_url = $1 WHERE id = $2', [`https://i.pravatar.cc/150?u=${encodeURIComponent(person.email)}`, person.id]);
    await app.makeBookable(person);
    await app.call(person, 'POST', '/api/community/posts', { title: 'T', body: 'B' });
    for (const url of ['/api/community/posts', `/api/therapists/${person.id}/profile`]) {
      const { status, text } = await app.call(null, 'GET', url);
      assert.equal(status, 200);
      assert.ok(!text.includes(person.email) && !text.includes(encodeURIComponent(person.email)), url);
    }
    await app.query(`UPDATE users SET avatar_url = '/uploads/a.webp' WHERE id = $1`, [person.id]);
    assert.ok((await app.call(null, 'GET', '/api/community/posts')).text.includes('/uploads/a.webp'));
  });

  test('the specialist directory hides reviewers\' notes and email addresses', async () => {
    const [{ id }] = await app.query(
      `INSERT INTO specialists (name, type, email, rejection_reason) VALUES ('Listed', 'specialist', 'private@example.test', 'PRIVATE') RETURNING id`);
    for (const url of ['/api/specialists', `/api/specialists/${id}`]) {
      const { text } = await app.call(null, 'GET', url);
      assert.ok(text.includes('Listed') && !/private/i.test(text), url);
    }
  });
});
