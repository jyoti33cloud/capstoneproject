// Who can export or list people's details. PDF and Excel reports are made in the
// browser from /api/org-reports, so protecting that data protects the files.
// Run with `npm test`.
const assert = require('node:assert/strict');
const { after, before, describe, test } = require('node:test');
const { startApp } = require('./support/app');

const EXPORT = '/api/admin/dashboard/export';
const REPORTS = ['overview', 'clients', 'therapist-performance', 'monthly-trends', 'revenue'].map((name) => `/api/org-reports/${name}`);

let app;
let a;
let b;
let parent;
let therapist;
let mainAdmin;
let superAdmin;
let fullModerator; // Every moderator permission
let bareModerator; // None

async function addOrganization(name) {
  const [{ id }] = await app.query(`INSERT INTO organizations (name, type) VALUES ($1, 'therapy_center') RETURNING id`, [name]);
  const owner = await app.addUser('organization_admin', { organizationId: id });
  const staff = await app.addUser('therapist', { organizationId: id });
  const client = await app.addUser('parent');
  await app.query('UPDATE users SET name = $1 WHERE id = $2', [`Client ${name}`, client.id]);
  await app.query('UPDATE users SET name = $1 WHERE id = $2', [`Staff ${name}`, staff.id]);
  await app.query(
    `INSERT INTO appointment_slots (therapist_id, parent_id, appointment_date, start_time, end_time, status)
     VALUES ($1, $2, CURRENT_DATE, '10:00', '11:00', 'completed')`, [staff.id, client.id]);
  return { id, name, owner, staff, client };
}

const moderatorWith = (permissions) => app.addUser('parent', { admin: { role: 'moderator', permissions } });

before(async () => {
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};
  app = await startApp();
  a = await addOrganization('Alpha');
  b = await addOrganization('Beta');
  parent = await app.addUser('parent');
  therapist = await app.addUser('therapist');
  mainAdmin = await app.addUser('admin');
  superAdmin = await app.addUser('parent', { admin: { role: 'super_admin' } });
  fullModerator = await moderatorWith({ therapist_verify: true, content_moderate: true, user_manage: true });
  bareModerator = await moderatorWith({ therapist_verify: false, content_moderate: false, user_manage: false });
});

after(() => app?.stop());

describe('platform export', () => {
  const TYPES = ['full', 'users', 'therapists', 'organizations', 'appointments'];

  test('is refused to everyone but a main administrator, whatever is asked for', async () => {
    for (const login of [parent, therapist, a.owner, a.staff, bareModerator, fullModerator]) {
      for (const query of ['', ...TYPES.map((type) => `?type=${type}`)]) {
        const response = await app.call(login, 'GET', EXPORT + query);
        assert.equal(response.status, 403, query);
        assert.deepEqual(Object.keys(response.body), ['error']);
      }
    }
    assert.equal((await app.call(null, 'GET', EXPORT)).status, 401);
    const banned = await app.addUser('admin');
    await app.query('UPDATE users SET banned = TRUE WHERE id = $1', [banned.id]);
    assert.equal((await app.call(banned, 'GET', EXPORT)).status, 403);
    assert.equal((await app.query(`SELECT 1 FROM audit_logs WHERE action = 'EXPORT_DATA'`)).length, 0);
  });

  test('works for main administrators and is recorded', async () => {
    for (const login of [mainAdmin, superAdmin]) {
      for (const type of TYPES) {
        const response = await app.call(login, 'GET', `${EXPORT}?type=${type}`);
        assert.equal(response.status, 200);
        assert.deepEqual(Object.keys(response.body.export), type === 'full' ? TYPES.slice(1) : [type]);
      }
      const logs = await app.query(
        `SELECT changes FROM audit_logs WHERE action = 'EXPORT_DATA' AND admin_id = $1 ORDER BY id`, [login.id]);
      assert.deepEqual(logs.map((log) => log.changes.type), TYPES);
    }
    assert.equal((await app.call(mainAdmin, 'GET', `${EXPORT}?type=passwords`)).status, 400);
  });
});

describe('organization reports, the source of the PDF and Excel files', () => {
  test('are refused to everyone but organization administrators', async () => {
    for (const login of [parent, therapist, a.staff, bareModerator, fullModerator, mainAdmin]) {
      for (const url of REPORTS) assert.equal((await app.call(login, 'GET', url)).status, 403, url);
    }
    for (const url of REPORTS) assert.equal((await app.call(null, 'GET', url)).status, 401);
  });

  test('contain only the administrator\'s own organization, whatever is asked for', async () => {
    for (const [own, other] of [[a, b], [b, a]]) {
      let seen = '';
      for (const url of REPORTS) {
        for (const query of ['', `?organization_id=${other.id}&organizationId=${other.id}&org_id=${other.id}`]) {
          const response = await app.call(own.owner, 'GET', url + query);
          assert.equal(response.status, 200, url);
          seen += response.text;
        }
      }
      assert.ok(seen.includes(own.client.name ?? `Client ${own.name}`));
      for (const secret of [`Client ${other.name}`, `Staff ${other.name}`, other.client.email, other.staff.email]) {
        assert.ok(!seen.includes(secret), secret);
      }
    }
  });
});

describe('lists of people for moderators', () => {
  const USERS = ['/api/admin/users', '/api/admin/users/all'];

  test('each list needs its own permission', async () => {
    await app.query('INSERT INTO therapist_profiles (user_id) VALUES ($1)', [a.staff.id]);
    const lists = {
      user_manage: [...USERS, `/api/admin/users/${parent.id}/profile`],
      therapist_verify: ['/api/admin/therapist-verification', '/api/admin/therapist-verification/applications',
        `/api/admin/therapist-verification/${a.staff.id}/profile`, `/api/admin/therapist-verification/${a.staff.id}/qualifications`],
      content_moderate: ['/api/admin/posts', '/api/admin/posts/flagged', '/api/admin/comments/flagged']
    };
    const permissions = Object.keys(lists);
    for (const granted of permissions) {
      const login = await moderatorWith(Object.fromEntries(permissions.map((name) => [name, name === granted])));
      for (const [needed, urls] of Object.entries(lists)) {
        for (const url of urls) {
          assert.equal((await app.call(login, 'GET', url)).status, needed === granted ? 200 : 403, `${granted}: ${url}`);
        }
      }
    }
    for (const url of Object.values(lists).flat()) {
      for (const login of [fullModerator, mainAdmin, superAdmin]) assert.equal((await app.call(login, 'GET', url)).status, 200, url);
      assert.equal((await app.call(bareModerator, 'GET', url)).status, 403, url);
    }
  });

  test('user changes need user_manage, because the reply shows the email', async () => {
    const before = await app.getUser(parent.id);
    for (const [method, action, body] of [
      ['PUT', 'update', { city: 'X' }], ['PUT', 'role', { role: 'therapist' }], ['PUT', 'deactivate'], ['PUT', 'activate'],
      ['PUT', 'soft-delete'], ['PUT', 'suspend', {}], ['PUT', 'ban', {}], ['POST', 'ban', {}], ['POST', 'unban', {}]
    ]) {
      const response = await app.call(bareModerator, method, `/api/admin/users/${parent.id}/${action}`, body);
      assert.equal(response.status, 403, action);
      assert.ok(!response.text.includes('@'));
    }
    const account = { name: 'x', email: 'x@example.test', password: 'secret1', role: 'parent' };
    assert.equal((await app.call(bareModerator, 'POST', '/api/admin/users/create', account)).status, 403);
    assert.deepEqual(await app.getUser(parent.id), before);
  });

  test('user lists come at most 100 at a time', async () => {
    await app.query(`INSERT INTO users (name, email) SELECT 'Filler', 'filler' || i || '@example.test' FROM generate_series(1, 120) i`);
    for (const limit of ['100000', '-1', 'x', '100']) {
      const response = await app.call(mainAdmin, 'GET', `/api/admin/users/all?limit=${limit}`);
      assert.equal(response.status, 200, limit);
      assert.ok(response.body.users.length <= 100, limit);
    }
    const second = await app.call(mainAdmin, 'GET', '/api/admin/users/all?limit=100&offset=100');
    assert.ok(second.body.users.length > 0);
  });

  test('audit details, which can include emails, are for main administrators', async () => {
    await app.call(mainAdmin, 'PUT', `/api/admin/users/${parent.id}/update`, { email: 'logged@example.test' });
    await app.query(`INSERT INTO audit_logs (admin_id, action, changes) VALUES ($1, 'UPDATE_USER', '{"email": "logged@example.test"}')`, [mainAdmin.id]);
    for (const url of ['/api/admin/audit-logs', '/api/admin/dashboard/overview', '/api/admin/dashboard/recent-activities']) {
      assert.ok((await app.call(mainAdmin, 'GET', url)).text.includes('logged@example.test'), url);
      for (const login of [fullModerator, bareModerator]) {
        const response = await app.call(login, 'GET', url);
        assert.equal(response.status, 200, url);
        assert.ok(response.text.includes('UPDATE_USER') && !response.text.includes('logged@example.test'), url);
      }
    }
  });
});
