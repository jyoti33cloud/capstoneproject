// Names and emails are shown only to people who have a reason to see them, and
// messages go only between a therapist and a parent who share an appointment.
// Run with `npm test`.
const assert = require('node:assert/strict');
const { after, before, describe, test } = require('node:test');
const { startApp } = require('./support/app');

let app;
let a; // An organization with an owner, a therapist and a parent who booked the therapist
let b;
let stranger; // A parent with no appointments
let mainAdmin;
let moderator;
let victims;

const REFUSED = 'You can only message people you share an appointment with';

async function addNamed(name, role, options) {
  const person = await app.addUser(role, options);
  await app.query('UPDATE users SET name = $1 WHERE id = $2', [name, person.id]);
  return { ...person, name };
}

let booked = 0; // Each on its own day, so that no two are at the same time
const book = (login, therapistId, extra = {}) => app.call(login, 'POST', '/api/appointments/request',
  { therapist_id: therapistId, appointment_date: new Date(Date.UTC(2030, 0, 1 + booked++)).toISOString().slice(0, 10), start_time: '10:00', end_time: '11:00', ...extra });
const send = (login, receiverId, content = 'Hello') =>
  app.call(login, 'POST', '/api/messages/send', { receiver_id: receiverId, content });
const conversations = async (login) => (await app.call(login, 'GET', '/api/therapists/messages/conversations')).body.conversations;
// As left behind by earlier versions, which let anyone write to anyone.
const oldMessage = (from, to, content = 'OLD') =>
  app.query('INSERT INTO messages (sender_id, receiver_id, content) VALUES ($1, $2, $3)', [from.id, to.id, content]);

async function addOrganization(name) {
  const [{ id }] = await app.query(`INSERT INTO organizations (name, type) VALUES ($1, 'therapy_center') RETURNING id`, [name]);
  const owner = await addNamed(`Owner ${name}`, 'organization_admin', { organizationId: id });
  const therapist = await addNamed(`Therapist ${name}`, 'therapist', { organizationId: id });
  await app.query('INSERT INTO organization_members (organization_id, user_id) VALUES ($1, $2)', [id, therapist.id]);
  await app.makeBookable(therapist);
  const parent = await addNamed(`Parent ${name}`, 'parent');
  const booked = await book(parent, therapist.id);
  assert.equal(booked.status, 201, booked.text);
  return { id, owner, therapist, parent, appointment: booked.body.appointment.id };
}

before(async () => {
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};
  app = await startApp();
  a = await addOrganization('Alpha');
  b = await addOrganization('Beta');
  stranger = await addNamed('Stranger', 'parent');
  mainAdmin = await addNamed('Main Admin', 'admin');
  moderator = await addNamed('Moderator', 'parent', { admin: { role: 'moderator' } });
  victims = [a.parent, a.owner, b.parent, b.owner, mainAdmin, moderator];
});

after(() => app?.stop());

describe('booking', () => {
  test('refuses anyone who is not a therapist, with the same answer as for nobody', async () => {
    const nobody = await book(stranger, 999999);
    assert.equal(nobody.status, 404);
    for (const victim of victims) {
      const response = await book(stranger, victim.id);
      assert.equal(response.status, 404);
      assert.equal(response.text, nobody.text);
    }
    for (const id of ['x', -1, 1.5, '1 OR 1=1', 99999999999, [a.therapist.id], {}, true]) {
      assert.equal((await book(stranger, id)).status, 404, JSON.stringify(id));
    }
    const list = await app.call(stranger, 'GET', '/api/appointments/parent');
    assert.deepEqual(list.body.appointments, []);
  });

  test('refuses therapists whose account is off', async () => {
    for (const column of ['banned = TRUE', 'deactivated_at = NOW()']) {
      const therapist = await app.makeBookable(await app.addUser('therapist'));
      await app.query(`UPDATE users SET ${column} WHERE id = $1`, [therapist.id]);
      assert.equal((await book(stranger, therapist.id)).status, 404);
    }
  });

  test('is only for parents, and always in their own name', async () => {
    for (const login of [a.owner, b.therapist, mainAdmin]) assert.equal((await book(login, a.therapist.id)).status, 403);
    assert.equal((await book(null, a.therapist.id)).status, 401);
    const parent = await app.addUser('parent');
    const response = await book(parent, a.therapist.id, { parent_id: b.parent.id });
    assert.equal(response.status, 201);
    assert.equal(response.body.appointment.parent_id, parent.id);
  });

  test('gives the parent the therapist\'s name but not their email', async () => {
    const { appointments } = (await app.call(a.parent, 'GET', '/api/appointments/parent')).body;
    assert.deepEqual(appointments.map((row) => row.therapist_name), ['Therapist Alpha']);
    assert.ok(!JSON.stringify(appointments).includes('@'));
  });

  test('gives the therapist the name and email of parents who booked them, and of nobody else', async () => {
    const { appointments } = (await app.call(b.therapist, 'GET', '/api/appointments/therapist')).body;
    assert.deepEqual(appointments.map((row) => row.parent_email), [b.parent.email]);
  });
});

describe('messaging', () => {
  test('a parent and a therapist who share an appointment can write to each other', async () => {
    assert.equal((await send(a.parent, a.therapist.id, 'Question')).status, 201);
    assert.equal((await send(a.therapist, a.parent.id, 'Answer')).status, 201);
    for (const [path, body] of [
      ['send', { parent_id: a.parent.id, message_type: 'general', content: 'Plan' }],
      ['follow-up', { parent_id: a.parent.id, advice_subject: 'Advice', advice_content: 'Practise' }]
    ]) {
      assert.equal((await app.call(a.therapist, 'POST', `/api/therapists/messages/${path}`, body)).status, 201);
    }
    const inbox = (await app.call(a.parent, 'GET', '/api/messages/inbox')).body.messages;
    assert.deepEqual(inbox.map((row) => row.content).sort(), ['Answer', 'Plan', 'Practise']);
    assert.ok(inbox.every((row) => row.sender_name === 'Therapist Alpha'));
    const thread = (await app.call(a.parent, 'GET', `/api/messages/conversation/${a.therapist.id}`)).body.messages;
    assert.equal(thread.length, 5); // With the one sent by booking
    assert.ok(thread.every((row) => row.other_user_name));
    const [conversation] = await conversations(a.therapist);
    assert.deepEqual([conversation.id, conversation.name, conversation.email, Number(conversation.message_count)],
      [a.parent.id, 'Parent Alpha', a.parent.email, 5]);
  });

  test('nobody can write to anyone else, and cannot tell whether an account exists', async () => {
    const [{ count }] = await app.query('SELECT COUNT(*) FROM messages');
    const everyone = [stranger, a.parent, a.therapist, a.owner, mainAdmin, moderator];
    const targets = [b.parent, b.therapist, b.owner, mainAdmin, moderator, stranger];
    for (const login of everyone) {
      for (const target of [...targets, login, { id: 999999 }, { id: 'x' }, { id: [b.parent.id] }]) {
        const response = await send(login, target.id);
        assert.deepEqual([response.status, response.body], [403, { error: REFUSED }]);
      }
    }
    for (const target of [b.parent, stranger, { id: 999999 }]) {
      for (const [path, body] of [
        ['send', { parent_id: target.id, message_type: 'general', content: 'x' }],
        ['follow-up', { parent_id: target.id, advice_subject: 'x', advice_content: 'x' }]
      ]) {
        const response = await app.call(a.therapist, 'POST', `/api/therapists/messages/${path}`, body);
        assert.deepEqual([response.status, response.body], [403, { error: REFUSED }]);
      }
    }
    assert.equal((await app.query('SELECT COUNT(*) FROM messages'))[0].count, count);
  });

  test('the therapist messaging pages are for therapists', async () => {
    for (const login of [stranger, a.parent, a.owner, mainAdmin, moderator]) {
      assert.equal((await app.call(login, 'GET', '/api/therapists/messages/conversations')).status, 403);
      const message = { parent_id: a.parent.id, message_type: 'general', content: 'x' };
      assert.equal((await app.call(login, 'POST', '/api/therapists/messages/send', message)).status, 403);
    }
  });

  test('a message sent by an earlier version no longer reveals who received it', async () => {
    const attacker = await app.addUser('therapist');
    for (const victim of victims) await oldMessage(attacker, victim);
    assert.deepEqual(await conversations(attacker), []);
    const urls = ['/api/messages/sent', '/api/messages/inbox', ...victims.flatMap(({ id }) =>
      [`/api/messages/conversation/${id}`, `/api/therapists/messages/${id}`])];
    for (const url of urls) {
      const { status, text } = await app.call(attacker, 'GET', url);
      assert.equal(status, 200);
      for (const victim of victims) assert.ok(!text.includes(victim.name) && !text.includes(victim.email), url);
    }
    // Nor can it be reused to write something new.
    const [{ id }] = await app.query('SELECT id FROM messages WHERE sender_id = $1 LIMIT 1', [attacker.id]);
    const edit = await app.call(attacker, 'PUT', `/api/therapists/messages/${id}/edit`, { subject: 'x', content: 'NEW' });
    assert.equal(edit.status, 404);
  });

  test('earlier messages stay readable, without an email address', async () => {
    const therapist = await app.addUser('therapist');
    await oldMessage(stranger, therapist, 'Earlier question');
    const [conversation] = await conversations(therapist);
    assert.deepEqual([conversation.name, conversation.email], ['Stranger', null]);
    const thread = await app.call(therapist, 'GET', `/api/messages/conversation/${stranger.id}`);
    assert.ok(thread.text.includes('Earlier question') && thread.text.includes('Stranger'));
  });

  test('ends for a therapist whose appointment is given to a colleague', async () => {
    const parent = await app.addUser('parent');
    const id = (await book(parent, a.therapist.id)).body.appointment.id;
    const colleague = await app.makeBookable(await app.addUser('therapist', { organizationId: a.id }));
    assert.equal((await send(a.therapist, parent.id)).status, 201);
    const assign = await app.call(a.owner, 'PUT', `/api/org-appointments/${id}/assign-therapist`, { therapist_id: colleague.id });
    assert.equal(assign.status, 200);
    assert.equal((await send(colleague, parent.id)).status, 403, 'not before the parent agrees');
    assert.equal((await app.answerProposal(parent, id)).status, 200);
    assert.equal((await send(a.therapist, parent.id)).status, 403);
    assert.equal((await send(colleague, parent.id)).status, 201);
  });

  test('is not possible with an account that is off', async () => {
    const parent = await app.addUser('parent');
    await book(parent, a.therapist.id);
    await app.query('UPDATE users SET banned = TRUE WHERE id = $1', [parent.id]);
    assert.equal((await send(a.therapist, parent.id)).status, 403);
  });
});

describe('guessing IDs', () => {
  test('no endpoint reveals another person\'s name or email', async () => {
    const outsiders = [stranger, b.parent, b.therapist, b.owner];
    const secrets = [a.parent, a.owner, mainAdmin].flatMap(({ name, email }) => [name, email]);
    const urls = [a.parent, a.owner, a.therapist, mainAdmin].flatMap(({ id }) => [
      `/api/messages/conversation/${id}`, `/api/therapists/messages/${id}`, `/api/therapists/${id}/profile`,
      `/api/admin/users/${id}/profile`, `/api/org-dashboard/staff/${id}`
    ]).concat([
      `/api/appointments/${a.appointment}/progress-notes`, `/api/therapist/appointments/${a.appointment}/details`,
      `/api/organizations/${a.id}/appointments`, `/api/organizations/${a.id}/members`,
      '/api/messages/sent', '/api/messages/inbox', '/api/appointments/parent', '/api/appointments/therapist',
      '/api/org-appointments/all', '/api/admin/users', '/api/admin/users/all'
    ]);
    for (const login of outsiders) {
      for (const url of urls) {
        const { status, text } = await app.call(login, 'GET', url);
        assert.ok(status < 500, url);
        for (const secret of [...secrets, a.therapist.email]) assert.ok(!text.includes(secret), `${url} shows ${secret}`);
      }
    }
  });
});
