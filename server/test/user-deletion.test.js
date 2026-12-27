// Only a main administrator can delete a user for good, and nobody can delete one who has
// appointments or therapy notes. Run with `npm test`.
const assert = require('node:assert/strict');
const { after, before, describe, test } = require('node:test');
const { startApp } = require('./support/app');

let app;
let mainAdmin; // users.role = 'admin'
let superAdmin; // admin_users.role = 'super_admin'
let moderator; // every moderator permission

const ALL_PERMISSIONS = { therapist_verify: true, content_moderate: true, user_manage: true };
const remove = (login, person) => app.call(login, 'DELETE', `/api/admin/users/${person.id}/delete`);
const count = async (table, column, id) =>
  Number((await app.query(`SELECT COUNT(*) FROM ${table} WHERE ${column} = $1`, [id]))[0].count);

// An organization's therapist and a parent, with a session, a note, a message and a post.
async function addRecords() {
  const [{ id: organizationId }] = await app.query(
    `INSERT INTO organizations (name, type) VALUES ('Centre', 'therapy_center') RETURNING id`);
  const owner = await app.addUser('organization_admin', { organizationId });
  const therapist = await app.addUser('therapist', { organizationId });
  const parent = await app.addUser('parent');
  await app.query('INSERT INTO organization_members (organization_id, user_id) VALUES ($1, $2)', [organizationId, therapist.id]);
  await app.query('INSERT INTO therapist_profiles (user_id) VALUES ($1)', [therapist.id]);
  const [{ id: appointmentId }] = await app.query(
    `INSERT INTO appointment_slots (therapist_id, parent_id, appointment_date, start_time, end_time, status)
     VALUES ($1, $2, CURRENT_DATE, '10:00', '11:00', 'completed') RETURNING id`, [therapist.id, parent.id]);
  await app.query(
    `INSERT INTO progress_notes (appointment_id, therapist_id, parent_id, session_date, observations)
     VALUES ($1, $2, $3, CURRENT_DATE, 'NOTE')`, [appointmentId, therapist.id, parent.id]);
  await app.query(`INSERT INTO messages (sender_id, receiver_id, content) VALUES ($1, $2, 'Hello')`, [parent.id, therapist.id]);
  const history = async () => (await app.call(owner, 'GET', '/api/org-appointments/history')).body.history.length;
  const remaining = async () => [
    await count('appointment_slots', 'id', appointmentId),
    await count('progress_notes', 'appointment_id', appointmentId),
    await count('messages', 'sender_id', parent.id),
    await history()
  ];
  return { owner, therapist, parent, remaining };
}

before(async () => {
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};
  app = await startApp();
  mainAdmin = await app.addUser('admin');
  superAdmin = await app.addUser('parent', { admin: { role: 'super_admin' } });
  moderator = await app.addUser('parent', { admin: { role: 'moderator', permissions: ALL_PERMISSIONS } });
});

after(() => app?.stop());

describe('deleting a user', () => {
  test('is refused to everyone but a main administrator, and nothing is lost', async () => {
    const { owner, therapist, parent, remaining } = await addRecords();
    const bannedAdmin = await app.addUser('admin');
    await app.query('UPDATE users SET banned = TRUE WHERE id = $1', [bannedAdmin.id]);
    const otherModerator = await app.addUser('parent', { admin: { role: 'moderator', permissions: ALL_PERMISSIONS } });
    const before = await app.query('SELECT * FROM users ORDER BY id');

    for (const login of [moderator, owner, therapist, parent, bannedAdmin]) {
      for (const target of [therapist, parent, owner, mainAdmin, superAdmin, otherModerator, login]) {
        assert.equal((await remove(login, target)).status, 403);
      }
    }
    assert.equal((await remove(null, parent)).status, 401);
    assert.deepEqual(await app.query('SELECT * FROM users ORDER BY id'), before);
    assert.deepEqual(await remaining(), [1, 1, 1, 1]);
    assert.equal((await app.query(`SELECT 1 FROM audit_logs WHERE action = 'DELETE_USER'`)).length, 0);
    // The reply does not say whether an account exists.
    assert.equal((await remove(moderator, { id: 999999 })).status, 403);
  });

  test('a moderator has no other way to delete an account', async () => {
    const { therapist, parent, remaining } = await addRecords();
    // Calls every administrator route that deletes something, on both accounts.
    const paths = ['users', 'therapists', 'therapist-verification', 'organization-verification', 'posts', 'comments']
      .flatMap((area) => ['', '/delete', '/remove', '/remove-listing'].map((action) => [area, action]));
    for (const person of [therapist, parent]) {
      for (const [area, action] of paths) {
        const response = await app.call(moderator, 'DELETE', `/api/admin/${area}/${person.id}${action}`);
        assert.ok(response.status < 500, response.text);
      }
      assert.ok(await app.getUser(person.id));
    }
    assert.deepEqual(await remaining(), [1, 1, 1, 1]);
  });

  for (const [who, login] of [['an admin', () => mainAdmin], ['a super admin', () => superAdmin]]) {
    test(`${who} cannot delete someone with sessions or notes`, async () => {
      const records = await addRecords();
      for (const person of [records.therapist, records.parent]) {
        assert.equal((await remove(login(), person)).status, 409);
        assert.ok(await app.getUser(person.id));
      }
      assert.deepEqual(await records.remaining(), [1, 1, 1, 1]);
      assert.equal((await app.query(`SELECT 1 FROM audit_logs WHERE action = 'DELETE_USER' AND entity_id = ANY($1::int[])`,
        [[records.therapist.id, records.parent.id]])).length, 0);
    });

    test(`${who} can delete an account without any`, async () => {
      const person = await app.addUser('parent');
      assert.equal((await remove(login(), person)).status, 200);
      assert.equal(await app.getUser(person.id), undefined);
      const [log] = await app.query(`SELECT admin_id FROM audit_logs WHERE action = 'DELETE_USER' AND entity_id = $1`, [person.id]);
      assert.equal(log.admin_id, login().id);
      assert.equal((await remove(login(), person)).status, 404);
    });
  }
});

describe('what moderators can still do', () => {
  const act = (method, person, action, body) =>
    app.call(moderator, method, `/api/admin/users/${person.id}/${action}`, body);
  const canLogIn = async (person) => (await app.call(person, 'GET', '/api/appointments/parent')).status === 200;

  test('block and restore an account in each way, keeping its records', async () => {
    const { parent, remaining } = await addRecords();
    for (const [method, block, restoreMethod, restore] of [
      ['PUT', 'soft-delete', 'PUT', 'activate'], ['PUT', 'deactivate', 'PUT', 'activate'],
      ['PUT', 'suspend', 'PUT', 'activate'], ['PUT', 'ban', 'POST', 'unban'], ['POST', 'ban', 'POST', 'unban']
    ]) {
      assert.equal((await act(method, parent, block, {})).status, 200, block);
      assert.ok(!(await canLogIn(parent)), block);
      assert.deepEqual(await remaining(), [1, 1, 1, 1]);
      assert.equal((await act(restoreMethod, parent, restore, {})).status, 200, restore);
      assert.ok(await canLogIn(parent), restore);
    }
  });

  test('list and edit users, and remove posts', async () => {
    const { parent } = await addRecords();
    assert.equal((await app.call(moderator, 'GET', '/api/admin/users/all')).status, 200);
    assert.equal((await act('PUT', parent, 'update', { name: 'Renamed' })).status, 200);
    const [post] = await app.query(`INSERT INTO posts (user_id, title, body) VALUES ($1, 'T', 'B') RETURNING id`, [parent.id]);
    assert.equal((await app.call(moderator, 'DELETE', `/api/admin/posts/${post.id}`)).status, 200);
    assert.equal(await count('posts', 'id', post.id), 0);
  });
});
