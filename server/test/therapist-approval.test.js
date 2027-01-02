// A therapist who has not saved "My Profile" can still be found and approved. Run with `npm test`.
const assert = require('node:assert/strict');
const { after, before, test } = require('node:test');
const { startApp } = require('./support/app');

let app;
before(async () => {
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};
  app = await startApp();
});
after(() => app?.stop());

test('a therapist without a profile is pending, and parents can book them once approved', async () => {
  const admin = await app.addUser('admin');
  const parent = await app.addUser('parent');
  const therapist = await app.addUser('therapist');
  const added = await app.call(therapist, 'POST', '/api/therapists/qualifications', { qualification_type: 'degree', title: 'Speech Therapy' });
  assert.equal(added.status, 201);

  const { applications, status_counts: counts } =
    (await app.call(admin, 'GET', '/api/admin/therapist-verification/applications?status=pending')).body;
  assert.deepEqual(applications.map((one) => one.id), [therapist.id]);
  assert.equal(counts.pending, 1);

  const url = `/api/admin/therapist-verification/${therapist.id}`;
  const { profile, qualifications } = (await app.call(admin, 'GET', `${url}/profile`)).body;
  const seen = { qualification_id: qualifications[0].id, specializations: profile?.specializations, years_experience: profile?.years_experience };
  assert.equal((await app.call(admin, 'PUT', `${url}/approve`, { seen })).status, 200);

  const listed = (await app.call(parent, 'GET', '/api/therapists/directory')).body.therapists;
  assert.deepEqual(listed.map((one) => one.id), [therapist.id]);
  const shown = (await app.call(parent, 'GET', `/api/therapists/directory/${therapist.id}`)).body.therapist;
  assert.deepEqual(shown.qualifications.map((one) => one.title), ['Speech Therapy']);

  assert.equal((await app.call(admin, 'PUT', `/api/admin/therapist-verification/${parent.id}/approve`, {})).status, 404,
    'an account that is not a therapist is never given a profile');
});
