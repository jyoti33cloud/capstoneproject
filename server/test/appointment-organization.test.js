// Tests for migration 011 and for appointments staying with the organization they
// were booked under. The database is first taken back to how it was before the
// migration, and filled with old appointments. Run with `npm test`.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { after, before, describe, test } = require('node:test');
const { Client, Pool } = require('pg');
const { SERVER, startApp } = require('./support/app');

const read = (file) => fs.readFileSync(path.join(SERVER, file), 'utf8');
const MIGRATION = read('migrations/011_appointment_organization.sql');
const PREVIEW = read('database/preview_appointment_organizations.sql');
const REVIEW = read('database/review_appointment_organizations.sql');

let app;
let owner; // The postgres role, as in the Supabase SQL Editor
let parent;
let a;
let b;
const old = {}; // Appointments from before the migration, by name
let originals;

const asOwner = async (sql, values) => (await owner.query(sql, values)).rows;

async function addOrganization(name) {
  const [{ id }] = await app.query(
    `INSERT INTO organizations (name, type) VALUES ($1, 'therapy_center') RETURNING id`, [name]
  );
  return { id, owner: await app.addUser('organization_admin', { organizationId: id }) };
}

async function addTherapist(accountOrganization, memberships = {}) {
  const therapist = await app.addUser('therapist', { organizationId: accountOrganization });
  for (const [organization, daysAgo] of Object.entries(memberships)) {
    await app.query(
      `INSERT INTO organization_members (organization_id, user_id, joined_at) VALUES ($1, $2, NOW() - $3 * INTERVAL '1 day')`,
      [organization, therapist.id, daysAgo]
    );
  }
  return therapist;
}

// Straight into the table, `bookedDaysAgo` and taking place `day` days from today.
async function addOld(therapist, bookedDaysAgo, day, status = 'completed') {
  const [{ id }] = await app.query(
    `INSERT INTO appointment_slots (therapist_id, parent_id, appointment_date, start_time, end_time, status, created_at, updated_at)
     VALUES ($1, $2, CURRENT_DATE + $3::int, '10:00', '11:00', $4, NOW() - $5 * INTERVAL '1 day', NOW() - $5 * INTERVAL '1 day')
     RETURNING id`,
    [therapist.id, parent.id, day, status, bookedDaysAgo]
  );
  await app.query(
    `INSERT INTO progress_notes (appointment_id, therapist_id, parent_id, session_date, observations)
     VALUES ($1, $2, $3, CURRENT_DATE, $4)`, [id, therapist.id, parent.id, `NOTE-${id}-END`]
  );
  return id;
}

const appointment = async (id) => (await app.query('SELECT * FROM appointment_slots WHERE id = $1', [id]))[0];

// Leaves the therapist's appointments, notes and any membership behind. Foreign keys
// normally prevent this, so it takes a superuser with their triggers switched off.
async function deleteAccountOnly(therapist) {
  const superuser = new Client({ connectionString: app.databaseUrl.replace('asha_backend@', 'supabase_admin@') });
  await superuser.connect();
  try {
    await superuser.query('SET session_replication_role = replica');
    await superuser.query('DELETE FROM public.users WHERE id = $1', [therapist.id]);
  } finally {
    await superuser.end();
  }
}

async function invite(organization, person) {
  await app.call(organization.owner, 'POST', '/api/org-dashboard/staff/add-therapist', { email: person.email });
  const { invitations } = (await app.call(person, 'GET', '/api/invitations')).body;
  assert.equal((await app.call(person, 'POST', `/api/invitations/${invitations[0].id}/accept`)).status, 200);
}

// A negative day is a confirmed session in the past. It cannot be booked, so it is moved there.
async function book(client, therapist, day, extra = {}) {
  await app.makeBookable(therapist);
  if (day < 0) {
    const id = await book(client, therapist, 60 - day, extra);
    await app.query(`UPDATE appointment_slots SET appointment_date = CURRENT_DATE + $1::int, status = 'confirmed' WHERE id = $2`, [day, id]);
    return id;
  }
  const [{ date }] = await app.query(`SELECT TO_CHAR(CURRENT_DATE + $1::int, 'YYYY-MM-DD') AS date`, [day]);
  const response = await app.call(client, 'POST', '/api/appointments/request',
    { therapist_id: therapist.id, appointment_date: date, start_time: '14:00', end_time: '15:00', ...extra });
  assert.equal(response.status, 201, response.text);
  return response.body.appointment.id;
}

// Everything an organization's admin can read about appointments, as one text.
async function everythingSeenBy(organization) {
  const urls = ['/api/org-appointments/all?limit=500', '/api/org-appointments/history',
    '/api/org-appointments/therapist-schedules', `/api/organizations/${organization.id}/appointments`,
    '/api/org-dashboard/overview', ...['overview', 'clients', 'therapist-performance', 'monthly-trends', 'revenue']
      .map((name) => `/api/org-reports/${name}`)];
  const responses = await Promise.all(urls.map((url) => app.call(organization.owner, 'GET', url)));
  responses.forEach((response, index) => assert.equal(response.status, 200, urls[index]));
  return responses.map((response) => response.text).join('\n');
}

const appointmentIds = async (organization) =>
  (await app.call(organization.owner, 'GET', '/api/org-appointments/all?limit=500')).body.appointments.map((row) => row.id);

before(async () => {
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};
  app = await startApp();
  owner = new Pool({ connectionString: app.databaseUrl.replace('asha_backend@', 'postgres@') });

  // Back to a database that has had migrations 007 to 010 only.
  await owner.query(`
    DROP TRIGGER appointment_slots_set_organization ON appointment_slots;
    DROP FUNCTION set_appointment_organization();
    ALTER TABLE appointment_slots DROP COLUMN organization_id, DROP COLUMN organization_review;`);

  a = await addOrganization('Alpha');
  b = await addOrganization('Beta');
  parent = await app.addUser('parent');

  const steady = await addTherapist(a.id, { [a.id]: 100 });
  old.assigned = await addOld(steady, 50, -40);
  old.assignedUpcoming = await addOld(steady, 5, 20, 'confirmed');
  old.beforeJoining = await addOld(steady, 150, -140);
  old.beforeJoiningUpcoming = await addOld(steady, 101, 30, 'confirmed');
  old.independent = await addOld(await addTherapist(null), 20, -10);
  old.twoMemberships = await addOld(await addTherapist(b.id, { [a.id]: 100, [b.id]: 50 }), 10, -5);
  old.noMembershipRecord = await addOld(await addTherapist(b.id), 10, -5);
  old.otherMembership = await addOld(await addTherapist(b.id, { [a.id]: 100 }), 10, -5);
  const formerTherapist = await addTherapist(b.id, { [b.id]: 100 });
  old.notATherapist = await addOld(formerTherapist, 10, -5);
  await app.query(`UPDATE users SET role = 'parent' WHERE id = $1`, [formerTherapist.id]);
  const missing = await addTherapist(null);
  old.missingTherapist = await addOld(missing, 10, -5);
  await deleteAccountOnly(missing);
  const missingMember = await addTherapist(a.id, { [a.id]: 100 });
  old.missingTherapistWithMembership = await addOld(missingMember, 10, 15, 'confirmed');
  await deleteAccountOnly(missingMember);

  originals = await app.query('SELECT * FROM appointment_slots ORDER BY id');
});

after(async () => {
  await owner?.end();
  await app?.stop();
});

describe('migration 011 on existing appointments', () => {
  const EXPECTED = {
    assigned: ['a', null],
    assignedUpcoming: ['a', null],
    beforeJoining: [null, 'booked_before_joining'],
    beforeJoiningUpcoming: [null, 'booked_before_joining'],
    independent: [null, 'no_membership'],
    twoMemberships: [null, 'membership_conflict'],
    noMembershipRecord: [null, 'membership_conflict'],
    otherMembership: [null, 'membership_conflict'],
    notATherapist: [null, 'membership_conflict'],
    missingTherapist: [null, 'membership_conflict'],
    missingTherapistWithMembership: [null, 'membership_conflict']
  };
  const expected = () => Object.fromEntries(Object.entries(EXPECTED).map(([name, [organization, review]]) =>
    [old[name], [organization && a.id, review]]));

  test('the preview and the migration use the same rule', () => {
    const rule = (sql) => [/FROM public\.appointment_slots a\s[\s\S]*?(?=GROUP BY)/, /CASE\s+WHEN account_id[\s\S]*?END(?= AS review)/]
      .map((part) => sql.match(part)[0].replace(/\s+/g, ' ').trim());
    assert.deepEqual(rule(PREVIEW), rule(MIGRATION));
  });

  test('the test data really has appointments without a therapist account', async () => {
    const rows = await app.query(`SELECT a.id FROM appointment_slots a
      WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = a.therapist_id) ORDER BY a.id`);
    assert.deepEqual(rows.map((row) => row.id), [old.missingTherapist, old.missingTherapistWithMembership]);
  });

  test('the preview changes nothing and says what will happen', async () => {
    const preview = await asOwner(PREVIEW);
    assert.deepEqual(Object.fromEntries(preview.map((row) => [row.appointment_id, [row.organization_id, row.review_reason]])), expected());
    assert.deepEqual(await app.query('SELECT * FROM appointment_slots ORDER BY id'), originals);
    assert.ok(!JSON.stringify(preview).includes('@'), 'no email addresses');
  });

  test('assigns only what is certain, and changes nothing else', async () => {
    await owner.query(MIGRATION);
    const rows = await app.query('SELECT * FROM appointment_slots ORDER BY id');
    assert.deepEqual(Object.fromEntries(rows.map((row) => [row.id, [row.organization_id, row.organization_review]])), expected());
    assert.deepEqual(rows.map(({ organization_id, organization_review, ...row }) => row), originals);
    assert.equal((await app.query('SELECT 1 FROM progress_notes')).length, originals.length);
  });

  test('the review list has exactly the uncertain appointments', async () => {
    const review = await asOwner(REVIEW);
    assert.deepEqual(review.map((row) => row.appointment_id).sort((x, y) => x - y),
      Object.keys(EXPECTED).filter((name) => EXPECTED[name][1]).map((name) => old[name]).sort((x, y) => x - y));
    assert.ok(!JSON.stringify(review).includes('@'), 'no email addresses');
  });

  test('running it again assigns nothing more, even after a therapist joins', async () => {
    const [{ therapist_id: id }] = await app.query('SELECT therapist_id FROM appointment_slots WHERE id = $1', [old.independent]);
    await app.query('UPDATE users SET organization_id = $1 WHERE id = $2', [b.id, id]);
    await app.query(`INSERT INTO organization_members (organization_id, user_id, joined_at) VALUES ($1, $2, NOW() - INTERVAL '90 days')`, [b.id, id]);
    const rows = await app.query('SELECT * FROM appointment_slots ORDER BY id');
    await owner.query(MIGRATION);
    assert.deepEqual(await app.query('SELECT * FROM appointment_slots ORDER BY id'), rows);
  });

  test('uncertain appointments are hidden from every organization but not from the people in them', async () => {
    assert.deepEqual((await appointmentIds(a)).sort(), [old.assigned, old.assignedUpcoming].sort());
    assert.deepEqual(await appointmentIds(b), []);
    const seen = await everythingSeenBy(a) + await everythingSeenBy(b);
    for (const [name, [, review]] of Object.entries(EXPECTED)) {
      if (review) assert.ok(!seen.includes(`NOTE-${old[name]}-END`), name);
    }
    assert.ok(seen.includes(`NOTE-${old.assigned}-END`));
    const mine = (await app.call(parent, 'GET', '/api/appointments/parent')).body.appointments;
    // The parent's list shows the therapist's name, so it leaves out missing therapists.
    const withTherapist = Object.keys(EXPECTED).filter((name) => !name.startsWith('missingTherapist'));
    for (const name of withTherapist) assert.ok(mine.some((row) => row.id === old[name]), name);
  });

  test('a reviewed appointment can be settled once', async () => {
    const settle = (id, organization) => asOwner(
      'UPDATE appointment_slots SET organization_id = $1 WHERE id = $2 AND organization_review IS NOT NULL RETURNING organization_id, organization_review',
      [organization, id]);
    assert.deepEqual(await settle(old.beforeJoining, a.id), [{ organization_id: a.id, organization_review: null }]);
    assert.deepEqual(await settle(old.beforeJoining, b.id), []);
    assert.ok((await appointmentIds(a)).includes(old.beforeJoining));
    await asOwner('UPDATE appointment_slots SET organization_review = NULL WHERE id = $1', [old.beforeJoiningUpcoming]);
    await assert.rejects(asOwner('UPDATE appointment_slots SET organization_id = $1 WHERE id = $2', [a.id, old.beforeJoiningUpcoming]), /cannot be changed/);

    // Also when the therapist's account is missing.
    assert.deepEqual(await settle(old.missingTherapist, a.id), [{ organization_id: a.id, organization_review: null }]);
    await assert.rejects(asOwner('UPDATE appointment_slots SET organization_id = $1 WHERE id = $2', [b.id, old.missingTherapist]), /cannot be changed/);
  });
});

describe('appointments stay with the organization they were booked under', () => {
  let therapist;
  let past;
  let upcoming;

  before(async () => {
    therapist = await app.addUser('therapist');
    await invite(a, therapist);
    past = await book(parent, therapist, -1);
    upcoming = await book(parent, therapist, 30);
    assert.equal((await app.call(therapist, 'PUT', `/api/therapist/appointments/${past}/complete`)).status, 200);
    await app.call(therapist, 'PUT', `/api/therapist/appointments/${past}/notes`, { notes: 'ALPHA NOTE' });
  });

  test('booking records the organization, whatever the request says', async () => {
    assert.equal((await appointment(past)).organization_id, a.id);
    const forged = await book(parent, therapist, 3, { organization_id: b.id, organization_review: 'no_membership' });
    const row = await appointment(forged);
    assert.deepEqual([row.organization_id, row.organization_review], [a.id, null]);
    const [direct] = await app.query(
      `INSERT INTO appointment_slots (therapist_id, parent_id, appointment_date, start_time, end_time, organization_id)
       VALUES ($1, $2, CURRENT_DATE, '10:00', '11:00', $3) RETURNING organization_id`, [therapist.id, parent.id, b.id]);
    assert.equal(direct.organization_id, a.id);
  });

  test('after moving, old and upcoming appointments and notes stay behind', async () => {
    const before = (await appointmentIds(a)).sort();
    await invite(b, therapist);
    assert.deepEqual((await appointmentIds(a)).sort(), before);
    assert.ok((await everythingSeenBy(a)).includes('ALPHA NOTE'));

    const seenByB = await everythingSeenBy(b);
    assert.ok(!seenByB.includes('ALPHA NOTE') && !seenByB.includes(parent.email));
    assert.deepEqual(await appointmentIds(b), []);

    // A note written after the move still belongs with the appointment.
    await app.call(therapist, 'PUT', `/api/therapist/appointments/${past}/notes`, { notes: 'ALPHA NOTE, UPDATED' });
    assert.ok((await everythingSeenBy(a)).includes('ALPHA NOTE, UPDATED'));
    assert.ok(!(await everythingSeenBy(b)).includes('ALPHA NOTE'));
  });

  test('neither organization can change the other\'s appointments', async () => {
    const client = await app.addUser('parent');
    const atB = await book(client, therapist, 5);
    assert.equal((await appointment(atB)).organization_id, b.id);
    assert.ok(!(await everythingSeenBy(a)).includes(client.email));
    assert.ok((await everythingSeenBy(b)).includes(client.email));

    const ownTherapist = await addTherapist(a.id, { [a.id]: 1 });
    const colleague = { [a.id]: ownTherapist, [b.id]: therapist };
    for (const [organization, id] of [[b, past], [b, upcoming], [a, atB], [b, old.independent], [a, old.independent]]) {
      const row = await appointment(id);
      const url = `/api/org-appointments/${id}`;
      const requests = [
        ['PUT', `${url}/reschedule`, { appointment_date: '2030-01-01', start_time: '09:00', end_time: '10:00' }],
        ['PUT', `${url}/assign-therapist`, { therapist_id: colleague[organization.id].id }],
        ['PUT', `${url}/mark-completed`], ['PUT', `${url}/cancel`, {}], ['DELETE', url]
      ];
      for (const [method, address, body] of requests) {
        assert.equal((await app.call(organization.owner, method, address, body)).status, 404, `${method} ${address}`);
      }
      assert.deepEqual(await appointment(id), row);
    }
    const url = `/api/organizations/${a.id}/appointments`;
    assert.equal((await app.call(b.owner, 'GET', url)).status, 403);
  });

  test('the old organization can hand an upcoming appointment to its own staff only', async () => {
    const colleague = await app.makeBookable(await addTherapist(a.id, { [a.id]: 0 }));
    const url = `/api/org-appointments/${upcoming}/assign-therapist`;
    assert.equal((await app.call(a.owner, 'PUT', url, { therapist_id: therapist.id })).status, 404);
    assert.equal((await app.call(a.owner, 'PUT', url, { therapist_id: colleague.id })).status, 200);
    assert.equal((await appointment(upcoming)).therapist_id, therapist.id, 'only proposed');
    assert.equal((await app.answerProposal(parent, upcoming)).status, 200);
    const row = await appointment(upcoming);
    assert.deepEqual([row.therapist_id, row.organization_id], [colleague.id, a.id]);
  });

  test('the therapist and the parent keep their own access', async () => {
    const details = await app.call(therapist, 'GET', `/api/therapist/appointments/${past}/details`);
    assert.equal(details.body.notes.observations, 'ALPHA NOTE, UPDATED');
    const mine = (await app.call(parent, 'GET', '/api/appointments/parent')).body.appointments;
    assert.ok(mine.some((row) => row.id === past));
    const status = await app.call(parent, 'PUT', `/api/appointments/${upcoming}/status`, { status: 'cancelled' });
    assert.equal(status.status, 200);
    assert.equal((await appointment(upcoming)).organization_id, a.id);
  });

  test('removing a therapist also leaves appointments where they are', async () => {
    const leaver = await app.addUser('therapist');
    await invite(a, leaver);
    const during = await book(parent, leaver, 10);
    assert.equal((await app.call(a.owner, 'DELETE', `/api/org-dashboard/staff/${leaver.id}/remove`)).status, 200);
    const independent = await book(parent, leaver, 11);
    const seen = await appointmentIds(a);
    assert.ok(seen.includes(during) && !seen.includes(independent));

    // Work done independently is not handed to the next organization.
    await invite(b, leaver);
    assert.ok(!(await appointmentIds(b)).includes(independent));
    const row = await appointment(independent);
    assert.deepEqual([row.organization_id, row.organization_review], [null, null]);
  });

  test('the database refuses to move an appointment', async () => {
    for (const value of [b.id, null]) {
      await assert.rejects(app.query('UPDATE appointment_slots SET organization_id = $1 WHERE id = $2', [value, past]), /cannot be changed/);
    }
    await assert.rejects(app.query(`UPDATE appointment_slots SET organization_review = 'no_membership' WHERE id = $1`, [past]), /review_check/);
  });

  test('deleting an organization keeps its appointments and marks them for review', async () => {
    const c = await addOrganization('Closing');
    const person = await app.addUser('therapist');
    await invite(c, person);
    const id = await book(parent, person, 4);
    const admin = await app.addUser('admin');
    const removed = await app.call(admin, 'DELETE', `/api/admin/organization-verification/${c.id}/remove`);
    assert.equal(removed.status, 200, removed.text);
    const row = await appointment(id);
    assert.deepEqual([row.organization_id, row.organization_review], [null, 'organization_deleted']);
    assert.ok((await asOwner(REVIEW)).some((item) => item.appointment_id === id));
  });
});
