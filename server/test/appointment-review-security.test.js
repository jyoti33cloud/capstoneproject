// Who can decide which organization an appointment belongs to: nobody through the
// API, and only the postgres role in the database. Run with `npm test`.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { after, before, describe, test } = require('node:test');
const { Client, Pool } = require('pg');
const { SERVER, startApp } = require('./support/app');

const REVIEW = fs.readFileSync(path.join(SERVER, 'database/review_appointment_organizations.sql'), 'utf8');

let app;
let owner; // The postgres role, as in the Supabase SQL Editor
let parent;
let mainAdmin;
let superAdmin;
let moderator;
let a;
let b;

async function addOrganization(name) {
  const [{ id }] = await app.query(
    `INSERT INTO organizations (name, type) VALUES ($1, 'therapy_center') RETURNING id`, [name]
  );
  return { id, name, owner: await app.addUser('organization_admin', { organizationId: id }) };
}

async function addTherapist(organization) {
  const therapist = await app.addUser('therapist', { organizationId: organization?.id ?? null });
  if (organization) {
    await app.query('INSERT INTO organization_members (organization_id, user_id) VALUES ($1, $2)', [organization.id, therapist.id]);
  }
  return therapist;
}

let booked = 0; // Each on its own day, as the parent can be in one place only
async function book(therapist) {
  await app.makeBookable(therapist);
  const date = new Date(Date.UTC(2030, 0, 1 + booked++)).toISOString().slice(0, 10);
  const response = await app.call(parent, 'POST', '/api/appointments/request',
    { therapist_id: therapist.id, appointment_date: date, start_time: '10:00', end_time: '11:00' });
  assert.equal(response.status, 201, response.text);
  return response.body.appointment.id;
}

// An appointment waiting for review, as migration 011 leaves one.
async function addFlagged(therapist, reason = 'no_membership') {
  const id = await book(therapist);
  await owner.query('UPDATE appointment_slots SET organization_review = $1 WHERE id = $2', [reason, id]);
  return id;
}

const appointment = async (id) => (await app.query('SELECT * FROM appointment_slots WHERE id = $1', [id]))[0];
const ownership = async (id) => {
  const row = await appointment(id);
  return [row.organization_id, row.organization_review];
};
const seenBy = async (login) => {
  const response = await app.call(login, 'GET', '/api/org-appointments/all?limit=500');
  return response.status === 200 ? response.body.appointments.map((row) => row.id) : response.status;
};

before(async () => {
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};
  app = await startApp();
  owner = new Pool({ connectionString: app.databaseUrl.replace('asha_backend@', 'postgres@') });
  a = await addOrganization('Alpha');
  b = await addOrganization('Beta');
  parent = await app.addUser('parent');
  mainAdmin = await app.addUser('admin');
  superAdmin = await app.addUser('parent', { admin: { role: 'super_admin' } });
  moderator = await app.addUser('parent', { admin: { role: 'moderator', permissions: { user_manage: true } } });
});

after(async () => {
  await owner?.end();
  await app?.stop();
});

describe('assigning an organization through the API', () => {
  test('no route changes ownership, whoever sends it', async () => {
    const therapist = await addTherapist(null);
    const colleague = await addTherapist(a);
    const flagged = await addFlagged(therapist);
    const owned = await book(colleague);
    const everyone = [parent, therapist, colleague, a.owner, b.owner, moderator, mainAdmin, superAdmin];
    const extra = { organization_id: b.id, organizationId: b.id, organization_review: null };

    for (const id of [flagged, owned]) {
      const expected = await ownership(id);
      const requests = [
        ['PUT', `/api/appointments/${id}/status`, { status: 'confirmed' }],
        ['PUT', `/api/appointments/${id}/reschedule`, { new_date: '2030-02-01', new_start_time: '09:00', new_end_time: '10:00' }],
        ['POST', `/api/appointments/${id}/session-notes`, { session_notes: 'x', observations: 'x' }],
        ['PUT', `/api/therapist/appointments/${id}/accept`, {}],
        ['PUT', `/api/therapist/appointments/${id}/reschedule`, { appointment_date: '2030-02-01', start_time: '09:00', end_time: '10:00' }],
        ['PUT', `/api/therapist/appointments/${id}/notes`, { notes: 'x', progress_note_id: null }],
        ['PUT', `/api/therapist/appointments/${id}/complete`, {}],
        ['PUT', `/api/org-appointments/${id}/reschedule`, { appointment_date: '2030-02-01', start_time: '09:00', end_time: '10:00' }],
        ['PUT', `/api/org-appointments/${id}/mark-completed`, {}],
        ['PUT', `/api/org-appointments/${id}/assign-therapist`, { therapist_id: colleague.id }]
      ];
      for (const login of everyone) {
        for (const [method, url, body] of requests) {
          const response = await app.call(login, method, url, { ...body, ...extra });
          assert.ok(response.status < 500, `${method} ${url}: ${response.text}`);
          assert.deepEqual(await ownership(id), expected, `${method} ${url}`);
        }
      }
    }
    assert.ok(!(await seenBy(a.owner)).includes(flagged));
    assert.deepEqual(await seenBy(b.owner), []);
  });

  test('no backend code writes the ownership columns', () => {
    const files = ['routes', 'lib', 'middleware'].flatMap((folder) =>
      fs.readdirSync(path.join(SERVER, folder)).filter((file) => file.endsWith('.js')).map((file) => path.join(folder, file)));
    assert.ok(files.length > 20);
    for (const file of files) {
      const source = fs.readFileSync(path.join(SERVER, file), 'utf8');
      assert.ok(!source.includes('organization_review'), file);
      for (const [, set] of source.matchAll(/UPDATE\s+appointment_slots\s+SET([\s\S]*?)WHERE/g)) {
        assert.ok(!set.includes('organization_id') && !set.includes('${'), file);
      }
    }
  });
});

describe('direct database access', () => {
  let superuser;
  before(async () => {
    superuser = new Client({ connectionString: app.databaseUrl.replace('asha_backend@', 'supabase_admin@') });
    await superuser.connect();
  });
  after(() => superuser.end());

  const as = async (role, sql, prepare = '') => {
    await superuser.query('BEGIN');
    try {
      if (prepare) await superuser.query(prepare);
      await superuser.query(`SET LOCAL ROLE ${role}`);
      return await superuser.query(sql);
    } finally {
      await superuser.query('ROLLBACK');
    }
  };

  test('browser logins cannot read or change appointments', async () => {
    const id = await addFlagged(await addTherapist(null));
    for (const role of ['anon', 'authenticated']) {
      for (const sql of ['SELECT * FROM appointment_slots', `UPDATE appointment_slots SET organization_id = ${b.id} WHERE id = ${id}`,
        `INSERT INTO appointment_slots (therapist_id, parent_id, appointment_date, start_time, end_time) VALUES (1, 1, CURRENT_DATE, '10:00', '11:00')`,
        'DELETE FROM appointment_slots', 'SELECT * FROM progress_notes', `UPDATE users SET organization_id = ${b.id}`]) {
        await assert.rejects(as(role, sql), /permission denied/, `${role}: ${sql}`);
      }
      // Row-level security is a second barrier, should a grant ever be added by mistake.
      const grant = `GRANT USAGE ON SCHEMA public TO ${role}; GRANT ALL ON appointment_slots, users, organizations TO ${role}`;
      assert.equal((await as(role, 'SELECT * FROM appointment_slots', grant)).rowCount, 0);
      assert.equal((await as(role, `UPDATE appointment_slots SET organization_id = ${b.id}`, grant)).rowCount, 0);
    }
    assert.deepEqual(await ownership(id), [null, 'no_membership']);
  });

  test('the backend role cannot move an owned appointment or switch the protection off', async () => {
    const id = await book(await addTherapist(a));
    await assert.rejects(app.query('UPDATE appointment_slots SET organization_id = $1 WHERE id = $2', [b.id, id]), /cannot be changed/);
    for (const sql of ['ALTER TABLE appointment_slots DISABLE TRIGGER appointment_slots_set_organization',
      'DROP TRIGGER appointment_slots_set_organization ON appointment_slots',
      'ALTER TABLE appointment_slots DISABLE ROW LEVEL SECURITY', 'DROP FUNCTION set_appointment_organization()']) {
      await assert.rejects(app.query(sql), /must be owner/, sql);
    }
    await assert.rejects(app.query('SET session_replication_role = replica'), /permission denied/);
    await assert.rejects(app.query('SET ROLE postgres'), /permission denied/);
    assert.deepEqual(await ownership(id), [a.id, null]);
  });
});

describe('manual review in the SQL Editor', () => {
  // The statements exactly as written in the review file, with other numbers.
  const statement = (heading, { id, admin = mainAdmin.id, organization, name }) => {
    const section = REVIEW.split(`-- ${heading}`)[1];
    assert.ok(section, heading);
    const sql = section.slice(section.indexOf('\n'), section.indexOf(';') + 1).replaceAll(/^--/gm, '');
    return sql.replaceAll('345', id).replaceAll(/\b7\b/g, admin)
      .replaceAll(/\b12\b/g, organization).replaceAll("'Exact name'", `'${name}'`);
  };
  const audit = (id) => app.query(
    `SELECT admin_id, changes FROM audit_logs WHERE action = 'SETTLE_APPOINTMENT_ORGANIZATION' AND entity_id = $1`, [id]);

  test('assigns once, to an organization confirmed by name, and leaves a record', async () => {
    const id = await addFlagged(await addTherapist(null));
    const assign = async (organization, name) =>
      (await owner.query(statement('Booked under organization 12', { id, organization, name }))).rowCount;
    assert.equal(await assign(a.id, 'Beta'), 0, 'the number and the name must agree');
    assert.equal(await assign(999999, 'Alpha'), 0, 'the organization must exist');
    assert.deepEqual(await ownership(id), [null, 'no_membership']);
    assert.deepEqual(await audit(id), []);

    assert.equal(await assign(a.id, 'Alpha'), 1);
    assert.deepEqual(await ownership(id), [a.id, null]);
    assert.deepEqual(await audit(id), [{ admin_id: mainAdmin.id, changes: { organization_id: a.id, reason: 'no_membership' } }]);
    assert.ok((await seenBy(a.owner)).includes(id));
    assert.ok(!(await seenBy(b.owner)).includes(id));

    assert.equal(await assign(b.id, 'Beta'), 0, 'only once');
    assert.deepEqual(await ownership(id), [a.id, null]);
    assert.equal((await audit(id)).length, 1);
  });

  test('can record that the therapist was independent', async () => {
    const id = await addFlagged(await addTherapist(null));
    const settle = async () => (await owner.query(statement('Booked while the therapist was independent', { id }))).rowCount;
    assert.equal(await settle(), 1);
    assert.deepEqual(await ownership(id), [null, null]);
    assert.deepEqual(await audit(id), [{ admin_id: mainAdmin.id, changes: { organization_id: null, reason: 'no_membership' } }]);
    assert.equal(await settle(), 0);
    await assert.rejects(owner.query('UPDATE appointment_slots SET organization_id = $1 WHERE id = $2', [a.id, id]), /cannot be changed/);
  });

  test('an unknown organization is refused by the database itself', async () => {
    const id = await addFlagged(await addTherapist(null));
    await assert.rejects(owner.query('UPDATE appointment_slots SET organization_id = 999999 WHERE id = $1', [id]), /foreign key/);
    assert.deepEqual(await ownership(id), [null, 'no_membership']);
  });
});

describe('becoming the administrator of an organization', () => {
  const setRole = (login, person, role) => app.call(login, 'PUT', `/api/admin/users/${person.id}/role`, { role });

  test('a moderator cannot give someone an organization\'s appointments', async () => {
    const therapist = await addTherapist(a);
    assert.equal((await setRole(moderator, therapist, 'organization_admin')).status, 403);
    assert.equal(await seenBy(therapist), 403);
    // Not in two steps either.
    assert.equal((await setRole(moderator, therapist, 'parent')).status, 200);
    assert.equal((await setRole(moderator, therapist, 'organization_admin')).status, 403);
    assert.equal(await seenBy(therapist), 403);
    assert.equal((await app.getUser(therapist.id)).role, 'parent');
  });

  test('main administrators still can', async () => {
    for (const admin of [mainAdmin, superAdmin]) {
      const therapist = await addTherapist(a);
      const id = await book(therapist);
      assert.equal((await setRole(admin, therapist, 'organization_admin')).status, 200);
      assert.ok((await seenBy(therapist)).includes(id));
    }
  });

  test('a moderator can still do so for someone without an organization, which shows nothing', async () => {
    const person = await app.addUser('parent');
    assert.equal((await setRole(moderator, person, 'organization_admin')).status, 200);
    assert.deepEqual(await seenBy(person), []);
    assert.equal((await setRole(moderator, { id: 999999 }, 'organization_admin')).status, 404);
  });

  test('removing someone whose role was changed also ends the link', async () => {
    const therapist = await addTherapist(a);
    const during = await book(therapist);
    assert.equal((await setRole(moderator, therapist, 'parent')).status, 200);
    assert.equal((await app.call(a.owner, 'DELETE', `/api/org-dashboard/staff/${therapist.id}/remove`)).status, 200);
    assert.equal((await setRole(moderator, therapist, 'therapist')).status, 200);
    assert.deepEqual(await ownership(await book(therapist)), [null, null]);
    assert.deepEqual(await ownership(during), [a.id, null]);
  });
});

describe('deleting an organization', () => {
  const remove = (login, organization) =>
    app.call(login, 'DELETE', `/api/admin/organization-verification/${organization.id}/remove`);
  const exists = async ({ id }) => (await app.query('SELECT 1 FROM organizations WHERE id = $1', [id])).length === 1;

  test('only a main administrator can', async () => {
    const c = await addOrganization('Gamma');
    const id = await book(await addTherapist(c));
    for (const login of [parent, a.owner, c.owner, moderator]) assert.equal((await remove(login, c)).status, 403);
    assert.ok(await exists(c));
    assert.deepEqual(await ownership(id), [c.id, null]);
    assert.equal((await remove(superAdmin, c)).status, 200);
    assert.ok(!(await exists(c)));
    assert.equal((await remove(superAdmin, c)).status, 404);
  });

  test('keeps appointments and notes, hides them, and records which organization had them', async () => {
    const c = await addOrganization('Delta');
    const therapist = await addTherapist(c);
    const ids = [await book(therapist), await book(therapist)];
    await app.call(therapist, 'PUT', `/api/therapist/appointments/${ids[0]}/notes`, { notes: 'DELTA NOTE' });
    const untouched = await book(await addTherapist(a));
    const before = await Promise.all(ids.map(appointment));

    assert.equal((await remove(mainAdmin, c)).status, 200);
    for (const [index, id] of ids.entries()) {
      assert.deepEqual(await appointment(id), { ...before[index], organization_id: null, organization_review: 'organization_deleted' });
      for (const login of [a.owner, b.owner, c.owner]) assert.ok(!(await seenBy(login)).includes(id));
    }
    assert.deepEqual(await ownership(untouched), [a.id, null]);
    const notes = await app.query('SELECT observations FROM progress_notes WHERE appointment_id = $1', [ids[0]]);
    assert.deepEqual(notes, [{ observations: 'DELTA NOTE' }]);
    const mine = (await app.call(parent, 'GET', '/api/appointments/parent')).body.appointments.map((row) => row.id);
    assert.ok(ids.every((id) => mine.includes(id)));

    const [log] = await app.query(
      `SELECT admin_id, changes FROM audit_logs WHERE action = 'REMOVE_ORGANIZATION' AND entity_id = $1`, [c.id]);
    assert.deepEqual(log, { admin_id: mainAdmin.id, changes: { name: 'Delta', appointments_for_review: ids } });
    const listed = (await owner.query(REVIEW)).rows.filter((row) => ids.includes(row.appointment_id));
    assert.deepEqual(listed.map((row) => row.deleted_organization), ['Delta', 'Delta']);
    assert.ok(!JSON.stringify(listed).includes('@'));
  });

  test('changes nothing if any step fails', async () => {
    const c = await addOrganization('Epsilon');
    const id = await book(await addTherapist(c));
    await app.query('INSERT INTO organization_details (organization_id) VALUES ($1)', [c.id]);
    await owner.query(`
      CREATE FUNCTION refuse_delete() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RAISE EXCEPTION ''refused''; END';
      CREATE TRIGGER refuse BEFORE DELETE ON organizations FOR EACH ROW EXECUTE FUNCTION refuse_delete()`);
    try {
      assert.equal((await remove(mainAdmin, c)).status, 500);
    } finally {
      await owner.query('DROP TRIGGER refuse ON organizations; DROP FUNCTION refuse_delete()');
    }
    assert.equal((await app.query('SELECT 1 FROM organization_details WHERE organization_id = $1', [c.id])).length, 1);
    assert.deepEqual(await ownership(id), [c.id, null]);
    assert.equal((await remove(mainAdmin, c)).status, 200);
  });
});
