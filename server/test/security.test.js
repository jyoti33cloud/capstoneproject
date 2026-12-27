// Regression tests for the access-control problems found in the December 2026 audit.
// Run with `npm test`. Needs PostgreSQL's initdb, pg_ctl and psql on the PATH.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { after, before, describe, test } = require('node:test');
const { SERVER, startApp } = require('./support/app');

let app;
let admin; // users.role = 'admin'
let superAdmin; // admin_users.role = 'super_admin'
let moderator; // user_manage, but no therapist_verify
let verifier; // moderator with therapist_verify

const SECRET = 'PRIVATE THERAPY NOTE';

before(async () => {
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};
  app = await startApp();
  admin = await app.addUser('admin');
  superAdmin = await app.addUser('parent', { admin: { role: 'super_admin' } });
  moderator = await app.addUser('parent', { admin: { role: 'moderator', permissions: { user_manage: true } } });
  verifier = await app.addUser('parent', { admin: { role: 'moderator', permissions: { therapist_verify: true } } });
});

after(() => app?.stop());

// An organization with an admin, a therapist, and a completed appointment with notes.
async function addOrganization() {
  const [{ id }] = await app.query(
    `INSERT INTO organizations (name, type) VALUES ('Centre', 'therapy_center') RETURNING id`
  );
  const owner = await app.addUser('organization_admin', { organizationId: id });
  const therapist = await app.addUser('therapist', { organizationId: id });
  const parent = await app.addUser('parent');
  await app.query('INSERT INTO organization_members (organization_id, user_id) VALUES ($1, $2)', [id, therapist.id]);
  const [appointment] = await app.query(
    `INSERT INTO appointment_slots (therapist_id, parent_id, appointment_date, start_time, end_time, status, session_notes)
     VALUES ($1, $2, CURRENT_DATE, '10:00', '11:00', 'completed', $3) RETURNING id`,
    [therapist.id, parent.id, SECRET]
  );
  await app.query(
    `INSERT INTO progress_notes (appointment_id, therapist_id, parent_id, session_date, observations)
     VALUES ($1, $2, $3, CURRENT_DATE, $4)`,
    [appointment.id, therapist.id, parent.id, SECRET]
  );
  return { id, owner, therapist, parent };
}

async function seesNotes(login) {
  const { text } = await app.call(login, 'GET', '/api/org-appointments/history');
  return text.includes(SECRET);
}

describe('1. organization appointments and therapy notes', () => {
  test('only that organization\'s admin can read them', async () => {
    const org = await addOrganization();
    const other = await addOrganization();
    const url = `/api/organizations/${org.id}/appointments`;

    assert.equal((await app.call(null, 'GET', url)).status, 401);
    for (const login of [org.parent, org.therapist, other.owner, other.therapist, moderator]) {
      const response = await app.call(login, 'GET', url);
      assert.equal(response.status, 403);
      assert.ok(!response.text.includes(SECRET));
    }
    const allowed = await app.call(org.owner, 'GET', url);
    assert.equal(allowed.status, 200);
    assert.ok(allowed.text.includes(SECRET));
  });

  test('removing a therapist keeps their appointments there, but not later ones', async () => {
    const org = await addOrganization();
    assert.equal(await seesNotes(org.owner), true);
    assert.equal((await app.call(org.owner, 'DELETE', `/api/org-dashboard/staff/${org.therapist.id}/remove`)).status, 200);
    assert.equal(await seesNotes(org.owner), true);
    assert.equal((await app.getUser(org.therapist.id)).organization_id, null);
    await app.makeBookable(org.therapist);
    const later = await app.call(org.parent, 'POST', '/api/appointments/request',
      { therapist_id: org.therapist.id, appointment_date: '2030-01-01', start_time: '10:00' });
    const { text } = await app.call(org.owner, 'GET', '/api/org-appointments/all');
    assert.ok(!text.includes(`"id":${later.body.appointment.id},`));
  });

  test('removing someone from another organization changes nothing', async () => {
    const org = await addOrganization();
    const other = await addOrganization();
    const url = `/api/org-dashboard/staff/${org.therapist.id}/remove`;
    assert.equal((await app.call(other.owner, 'DELETE', url)).status, 404);
    assert.equal((await app.getUser(org.therapist.id)).organization_id, org.id);
  });

  test('staff names and emails are visible only inside the organization', async () => {
    const org = await addOrganization();
    const other = await addOrganization();
    const url = `/api/organizations/${org.id}/members`;
    assert.equal((await app.call(null, 'GET', url)).status, 401);
    for (const login of [org.parent, other.owner, other.therapist]) {
      assert.equal((await app.call(login, 'GET', url)).status, 403);
    }
    for (const login of [org.owner, org.therapist]) {
      const response = await app.call(login, 'GET', url);
      assert.equal(response.status, 200);
      assert.equal(response.body.members[0].email, org.therapist.email);
    }
  });
});

describe('2. joining organizations and choosing a role', () => {
  const select = (login, body) => app.call(login, 'POST', '/api/auth/select-role', body);

  test('the original takeover no longer works', async () => {
    const org = await addOrganization();
    const attacker = app.addLogin();
    assert.equal((await select(attacker, { role: 'therapist', organizationId: org.id })).status, 403);
    assert.equal((await select(attacker, { role: 'therapist' })).status, 200);
    assert.equal((await select(attacker, { role: 'organization_admin' })).status, 403);
    assert.equal(await seesNotes(attacker), false);
  });

  test('choosing organization admin never grants an existing organization', async () => {
    const org = await addOrganization();
    const login = app.addLogin();
    const { user } = (await app.call(login, 'GET', '/api/auth/me')).body;
    await app.query('UPDATE users SET organization_id = $1 WHERE id = $2', [org.id, user.id]);
    const response = await select(login, { role: 'organization_admin', organizationId: org.id });
    assert.equal(response.body.user.organization_id, null);
    assert.equal(await seesNotes(login), false);
  });

  test('a therapist in an organization cannot become its admin', async () => {
    const org = await addOrganization();
    assert.equal((await select(org.therapist, { role: 'organization_admin' })).status, 403);
    assert.equal((await app.getUser(org.therapist.id)).role, 'therapist');
  });

  test('nobody can choose platform admin', async () => {
    assert.equal((await select(app.addLogin(), { role: 'admin' })).status, 400);
  });

  test('parallel choices leave exactly one role', async () => {
    const login = app.addLogin();
    await app.call(login, 'GET', '/api/auth/me');
    const replies = await Promise.all(
      ['parent', 'therapist', 'organization_admin'].map((role) => select(login, { role }))
    );
    assert.equal(replies.filter((reply) => reply.status === 200).length, 1);
  });

  test('registration still works for each role', async () => {
    for (const role of ['parent', 'therapist']) {
      const login = app.addLogin();
      assert.equal((await app.call(login, 'GET', '/api/auth/me')).body.needsRoleSelection, true);
      assert.equal((await select(login, { role })).body.user.role, role);
      assert.equal((await select(login, { role })).status, 200, 'repeating the same choice is harmless');
      assert.equal((await app.call(login, 'GET', '/api/auth/me')).body.needsRoleSelection, false);
    }
    // The website creates the organization, then selects the role.
    const founder = app.addLogin();
    const created = await app.call(founder, 'POST', '/api/organizations/create', { name: 'New', type: 'therapy_center' });
    assert.equal(created.status, 201);
    const chosen = await select(founder, { role: 'organization_admin', organizationId: created.body.organization.id });
    assert.equal(chosen.body.user.organization_id, created.body.organization.id);
  });

  test('people who already have a role cannot switch by creating an organization', async () => {
    const org = await addOrganization();
    for (const login of [org.owner, org.therapist, org.parent, admin]) {
      const response = await app.call(login, 'POST', '/api/organizations/create', { name: 'X', type: 'therapy_center' });
      assert.equal(response.status, 403);
    }
    assert.equal((await app.getUser(admin.id)).role, 'admin');
    assert.equal((await app.query(`SELECT 1 FROM organizations WHERE name = 'X'`)).length, 0);
  });
});

describe('3. malformed IDs', () => {
  test('every route with an ID answers 404 and the server keeps running', async () => {
    const org = await addOrganization();
    const callers = [null, admin, org.owner, org.therapist, org.parent];
    const mounts = fs.readFileSync(path.join(SERVER, 'index.js'), 'utf8')
      .matchAll(/app\.use\('([^']+)', require\('\.\/(routes\/[^']+)'\)\)/g);
    let checked = 0;
    for (const [, mount, file] of mounts) {
      for (const layer of require(path.join(SERVER, file)).stack) {
        if (!/:(id|user_id|parent_id|documentId)\b/.test(layer.route.path)) continue;
        const method = Object.keys(layer.route.methods)[0].toUpperCase();
        for (const id of ['abc', '1.5', '-1', '99999999999', '2147483648', '%27', '1%20OR%201=1']) {
          const url = mount + layer.route.path.replace(/:\w+/g, id);
          const login = callers[checked++ % callers.length];
          const { status } = await app.call(login, method, url, method === 'GET' ? undefined : {});
          assert.equal(status, 404, `${method} ${url} returned ${status}`);
        }
      }
    }
    assert.ok(checked > 500, `only ${checked} requests were made`);
    assert.equal((await app.call(null, 'GET', '/api/health')).status, 200);
  });

  test('a database error in a route is an error response, not a crash', async () => {
    const login = await app.addUser();
    const reply = await app.call(login, 'POST', '/api/community/posts/2147483647/replies', { body: 'no such post' });
    assert.equal(reply.status, 500);
    assert.equal(reply.body.error, 'Server error');
  });

  test('the real server process survives the requests that used to stop it', async () => {
    const probe = net.createServer().listen(0, '127.0.0.1');
    await new Promise((resolve) => probe.once('listening', resolve));
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));

    const child = spawn(process.execPath, ['index.js'], {
      cwd: SERVER,
      stdio: 'ignore',
      env: { PATH: process.env.PATH, PORT: String(port), DATABASE_URL: app.databaseUrl,
        SUPABASE_URL: '', SUPABASE_ANON_KEY: '', SUPABASE_SERVICE_ROLE_KEY: '' }
    });
    const get = (url) => fetch(`http://127.0.0.1:${port}${url}`).then((r) => r.status, () => null);
    try {
      for (let i = 0; i < 100 && (await get('/api/health')) !== 200; i++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      for (const url of ['/api/specialists/abc', '/api/community/posts/abc/replies']) {
        assert.equal(await get(url), 404);
        assert.equal(await get('/api/health'), 200, `server stopped after ${url}`);
      }
      assert.equal(child.exitCode, null);
    } finally {
      child.kill();
    }
  });
});

describe('4. adding people by email', () => {
  const STAFF_ROUTES = ['add-therapist', 'add-psychologist', 'add-educator', 'add-counselor', 'add-member'];
  const invitationsFor = async (login) => (await app.call(login, 'GET', '/api/invitations')).body.invitations;

  test('inviting an existing person changes nothing about their account', async () => {
    const org = await addOrganization();
    const attacker = (await addOrganization()).owner;
    for (const route of STAFF_ROUTES) {
      for (const target of [org.therapist, org.parent]) {
        const before = await app.getUser(target.id);
        const response = await app.call(attacker, 'POST', `/api/org-dashboard/staff/${route}`,
          { name: 'x', email: target.email.toUpperCase(), position: 'Helper' });
        assert.equal(response.status, 201);
        assert.deepEqual(await app.getUser(target.id), before);
      }
    }
    const { text } = await app.call(attacker, 'GET', '/api/org-appointments/history');
    assert.equal(text.split(SECRET).length - 1, 1, 'the attacker sees only their own organization\'s note');
  });

  test('the reply does not reveal whether an email has an account', async () => {
    const { owner } = await addOrganization();
    const known = await app.addUser();
    const ask = (email) => app.call(owner, 'POST', '/api/org-dashboard/staff/add-therapist', { email });
    const a = await ask(known.email);
    const b = await ask('nobody@example.test');
    assert.equal(a.status, b.status);
    assert.equal(a.body.message.replace(known.email, ''), b.body.message.replace('nobody@example.test', ''));
    assert.equal((await app.query(`SELECT 1 FROM users WHERE email = 'nobody@example.test'`)).length, 0);
  });

  test('invitations go by email, only from the organization\'s own admin', async () => {
    const org = await addOrganization();
    const other = await addOrganization();
    const url = `/api/organizations/${org.id}/invite-therapist`;
    assert.equal((await app.call(other.owner, 'POST', url, { email: 'a@example.test' })).status, 403);
    assert.equal((await app.call(org.owner, 'POST', url, { therapistId: other.therapist.id })).status, 400);
    assert.equal((await app.call(org.owner, 'POST', url, { email: 'a@example.test' })).status, 201);
    assert.equal((await app.getUser(other.therapist.id)).organization_id, other.id);
  });

  test('only the invited person can accept, and joins on accepting', async () => {
    const org = await addOrganization();
    const invited = await app.addUser('parent');
    const stranger = await app.addUser('parent');
    await app.call(org.owner, 'POST', '/api/org-dashboard/staff/add-counselor', { email: invited.email });
    const [invitation] = await invitationsFor(invited);
    assert.equal(invitation.organization_name, 'Centre');
    assert.deepEqual(await invitationsFor(stranger), []);

    for (const login of [stranger, org.owner]) {
      assert.equal((await app.call(login, 'POST', `/api/invitations/${invitation.id}/accept`)).status, 404);
      assert.equal((await app.call(login, 'POST', `/api/invitations/${invitation.id}/decline`)).status, 404);
    }
    assert.equal((await app.call(invited, 'POST', `/api/invitations/${invitation.id}/accept`)).status, 200);
    const user = await app.getUser(invited.id);
    assert.deepEqual([user.role, user.organization_id], ['therapist', org.id]);
    const { staff } = (await app.call(org.owner, 'GET', '/api/org-dashboard/staff/all')).body;
    assert.equal(staff.find((person) => person.id === invited.id).position, 'Counselor');
    assert.equal((await app.call(invited, 'POST', `/api/invitations/${invitation.id}/accept`)).status, 404);
  });

  test('an unconfirmed email address sees and accepts nothing', async () => {
    const org = await addOrganization();
    const login = app.addLogin({ confirmed: false });
    await app.call(org.owner, 'POST', '/api/org-dashboard/staff/add-therapist', { email: login.email });
    const [{ id }] = await app.query('SELECT id FROM organization_invitations WHERE email = $1', [login.email]);
    assert.deepEqual(await invitationsFor(login), []);
    assert.equal((await app.call(login, 'POST', `/api/invitations/${id}/accept`)).status, 404);
  });

  test('accepting a new organization leaves appointments and notes with the old one', async () => {
    const from = await addOrganization();
    const to = await addOrganization();
    await app.call(to.owner, 'POST', '/api/org-dashboard/staff/add-therapist', { email: from.therapist.email });
    const [{ id }] = await invitationsFor(from.therapist);
    assert.equal((await app.call(from.therapist, 'POST', `/api/invitations/${id}/accept`)).status, 200);
    assert.equal(await seesNotes(from.owner), true);
    const { text } = await app.call(to.owner, 'GET', '/api/org-appointments/history');
    assert.equal(text.split(SECRET).length - 1, 1, 'the new organization sees only its own note');
    const members = await app.query('SELECT organization_id FROM organization_members WHERE user_id = $1', [from.therapist.id]);
    assert.deepEqual(members, [{ organization_id: to.id }]);
  });

  test('administrators cannot be turned into staff', async () => {
    const org = await addOrganization();
    const other = await addOrganization();
    for (const target of [admin, other.owner]) {
      const before = await app.getUser(target.id);
      await app.call(org.owner, 'POST', '/api/org-dashboard/staff/add-therapist', { email: target.email });
      const [{ id }] = await invitationsFor(target);
      assert.equal((await app.call(target, 'POST', `/api/invitations/${id}/accept`)).status, 409);
      assert.deepEqual(await app.getUser(target.id), before);
      assert.equal((await app.call(target, 'POST', `/api/invitations/${id}/decline`)).status, 200);
      assert.deepEqual(await invitationsFor(target), []);
    }
  });

  test('an organization can see and cancel only its own invitations', async () => {
    const org = await addOrganization();
    const other = await addOrganization();
    await app.call(org.owner, 'POST', '/api/org-dashboard/staff/add-therapist', { email: 'cancel@example.test' });
    const list = async (login) => (await app.call(login, 'GET', '/api/org-dashboard/invitations')).body.invitations;
    const [invitation] = await list(org.owner);
    assert.deepEqual(await list(other.owner), []);
    const url = `/api/org-dashboard/invitations/${invitation.id}`;
    assert.equal((await app.call(other.owner, 'DELETE', url)).status, 404);
    assert.equal((await app.call(org.owner, 'DELETE', url)).status, 200);
    assert.deepEqual(await list(org.owner), []);
  });

  test('bad input and existing members are refused', async () => {
    const org = await addOrganization();
    const add = (body) => app.call(org.owner, 'POST', '/api/org-dashboard/staff/add-member', body);
    for (const email of [undefined, '', 'nope', { a: 1 }, `${'a'.repeat(160)}@x.test`]) {
      assert.equal((await add({ email })).status, 400);
    }
    assert.equal((await add({ email: 'a@example.test', position: 'x'.repeat(101) })).status, 400);
    assert.equal((await add({ email: org.therapist.email })).status, 409);
  });
});

describe('5. administrator accounts', () => {
  const ACTIONS = [
    ['PUT', 'role', { role: 'parent' }], ['PUT', 'update', { name: 'Hacked' }], ['PUT', 'deactivate'],
    ['PUT', 'activate'], ['PUT', 'soft-delete'], ['PUT', 'suspend', {}], ['PUT', 'ban', {}],
    ['POST', 'ban', {}], ['POST', 'unban', {}], ['DELETE', 'delete']
  ];

  test('moderators cannot change any administrator', async () => {
    const otherModerator = await app.addUser('parent', { admin: { role: 'moderator' } });
    for (const target of [admin, superAdmin, otherModerator]) {
      const before = await app.getUser(target.id);
      for (const [method, action, body] of ACTIONS) {
        const response = await app.call(moderator, method, `/api/admin/users/${target.id}/${action}`, body);
        assert.equal(response.status, 403, `${method} ${action} returned ${response.status}`);
      }
      assert.deepEqual(await app.getUser(target.id), before);
    }
  });

  test('a disabled main administrator is still protected', async () => {
    const target = await app.addUser('admin');
    await app.query('UPDATE users SET banned = TRUE WHERE id = $1', [target.id]);
    assert.equal((await app.call(moderator, 'DELETE', `/api/admin/users/${target.id}/delete`)).status, 403);
  });

  test('moderators cannot change their own role', async () => {
    const url = `/api/admin/users/${moderator.id}/role`;
    assert.equal((await app.call(moderator, 'PUT', url, { role: 'organization_admin' })).status, 403);
  });

  test('ordinary user management still works', async () => {
    const user = await app.addUser();
    const act = (login, method, action, body, target = user) =>
      app.call(login, method, `/api/admin/users/${target.id}/${action}`, body);
    assert.equal((await act(moderator, 'PUT', 'role', { role: 'therapist' })).status, 200);
    assert.equal((await act(moderator, 'PUT', 'update', { name: 'Renamed' })).status, 200);
    assert.equal((await act(moderator, 'PUT', 'update', { name: 'Me' }, moderator)).status, 200);
    assert.equal((await act(moderator, 'PUT', 'soft-delete')).status, 200);
    assert.equal((await act(moderator, 'DELETE', 'delete')).status, 403);
    const oldAdmin = await app.addUser('admin');
    assert.equal((await act(admin, 'PUT', 'role', { role: 'parent' }, oldAdmin)).status, 200);
    assert.equal((await act(superAdmin, 'DELETE', 'delete', undefined, oldAdmin)).status, 200);
  });
});

describe('6. therapist_verify', () => {
  const VERIFICATION = '/api/admin/therapist-verification';
  const DECISIONS = [
    ['PUT', 'approve', {}], ['PUT', 'reject', { reason: 'x' }], ['PUT', 'request-documents', { document_types: ['license'] }],
    ['PUT', 'status', { status: 'pending' }], ['PUT', 'revoke-verification', {}], ['DELETE', 'remove-listing']
  ];

  test('is needed for every verification decision', async () => {
    const therapist = await app.addUser('therapist');
    await app.query('INSERT INTO therapist_profiles (user_id) VALUES ($1)', [therapist.id]);
    const profile = async () => (await app.query('SELECT * FROM therapist_profiles WHERE user_id = $1', [therapist.id]))[0];
    const before = await profile();
    for (const [method, action, body] of DECISIONS) {
      const response = await app.call(moderator, method, `${VERIFICATION}/${therapist.id}/${action}`, body);
      assert.equal(response.status, 403, `${action} returned ${response.status}`);
    }
    const manual = { name: 'x', email: 'manual@example.test', specializations: 'x' };
    assert.equal((await app.call(moderator, 'POST', `${VERIFICATION}/add-manually`, manual)).status, 403);
    assert.deepEqual(await profile(), before);

    for (const login of [verifier, admin, superAdmin]) {
      for (const [method, action, body] of DECISIONS.slice(0, -1)) {
        const response = await app.call(login, method, `${VERIFICATION}/${therapist.id}/${action}`, body);
        assert.equal(response.status, 200, `${action} returned ${response.status}`);
      }
    }
    await app.call(verifier, 'PUT', `${VERIFICATION}/${therapist.id}/approve`, {});
    assert.equal((await profile()).is_verified, true);
  });

  test('is needed for the specialist directory', async () => {
    const [{ id }] = await app.query(`INSERT INTO specialists (name, type) VALUES ('S', 'specialist') RETURNING id`);
    for (const [method, suffix] of [['POST', '/verify'], ['POST', '/reject'], ['DELETE', '']]) {
      assert.equal((await app.call(moderator, method, `/api/admin/therapists/${id}${suffix}`)).status, 403);
    }
    assert.equal((await app.call(verifier, 'POST', `/api/admin/therapists/${id}/verify`)).status, 200);
  });
});

describe('7. banned and deactivated accounts', () => {
  const DISABLE = [
    ['PUT', 'deactivate'], ['PUT', 'soft-delete'], ['PUT', 'suspend', {}], ['PUT', 'ban', {}], ['POST', 'ban', {}]
  ];

  test('each way of disabling an account blocks it, and it can be restored', async () => {
    for (const [method, action, body] of DISABLE) {
      const user = await app.addUser();
      const manage = (m, a, b) => app.call(admin, m, `/api/admin/users/${user.id}/${a}`, b);
      assert.equal((await app.call(user, 'GET', '/api/auth/me')).status, 200);
      assert.equal((await manage(method, action, body)).status, 200);
      const blocked = await app.call(user, 'GET', '/api/auth/me');
      assert.equal(blocked.status, 403, `${method} ${action}`);
      assert.equal(blocked.body.code, 'ACCOUNT_DISABLED');
      await (action === 'ban' ? manage('POST', 'unban', {}) : manage('PUT', 'activate'));
      assert.equal((await app.call(user, 'GET', '/api/auth/me')).status, 200, `restore after ${action}`);
    }
  });

  test('every endpoint that needs a login refuses them', async () => {
    const org = await addOrganization();
    const logins = {
      parent: org.parent, therapist: org.therapist, owner: org.owner,
      admin: await app.addUser('admin'),
      superAdmin: await app.addUser('parent', { admin: { role: 'super_admin' } })
    };
    const mounts = [...fs.readFileSync(path.join(SERVER, 'index.js'), 'utf8')
      .matchAll(/app\.use\('([^']+)', require\('\.\/(routes\/[^']+)'\)\)/g)];
    const isPublic = new Set();
    let checked = 0;
    for (const column of ['banned = TRUE, deactivated_at = NULL', 'banned = FALSE, deactivated_at = NOW()']) {
      await app.query(`UPDATE users SET ${column} WHERE id = ANY($1)`, [Object.values(logins).map((l) => l.id)]);
      for (const [, mount, file] of mounts) {
        for (const { route } of require(path.join(SERVER, file)).stack) {
          const method = Object.keys(route.methods)[0].toUpperCase();
          const url = mount + route.path.replace(/:\w+/g, '1');
          const body = method === 'GET' ? undefined : {};
          if ((await app.call(null, method, url, body)).status !== 401) {
            isPublic.add(`${method} ${mount}${route.path}`);
            continue;
          }
          for (const [name, login] of Object.entries(logins)) {
            const reply = await app.call(login, method, url, body);
            assert.equal(reply.body.code, 'ACCOUNT_DISABLED', `${name} ${method} ${url} returned ${reply.status}`);
            checked++;
          }
        }
      }
    }
    assert.ok(checked > 1000, `only ${checked} requests were made`);
    // Anything new on this list must be meant to be public.
    assert.deepEqual([...isPublic].sort(), [
      'GET /api/community/posts',
      'GET /api/community/posts/:id/replies',
      'GET /api/organizations/:id',
      'GET /api/organizations/:id/details',
      'GET /api/organizations/:id/events',
      'GET /api/organizations/:id/services',
      'GET /api/specialists/',
      'GET /api/specialists/:id',
      'GET /api/therapists/:id/profile'
    ]);
  });

  test('administrators cannot disable themselves', async () => {
    for (const [method, action, body] of DISABLE) {
      assert.equal((await app.call(admin, method, `/api/admin/users/${admin.id}/${action}`, body)).status, 400);
    }
    assert.equal((await app.call(admin, 'GET', '/api/auth/me')).status, 200);
  });

  test('disabled state is shown to administrators, not to the user', async () => {
    const user = await app.addUser();
    assert.ok(!('banned' in (await app.call(user, 'GET', '/api/auth/me')).body.user));
    await app.call(admin, 'PUT', `/api/admin/users/${user.id}/deactivate`);
    const { users } = (await app.call(admin, 'GET', `/api/admin/users/all?search=${user.email}`)).body;
    assert.ok(users[0].deactivated_at);
    assert.equal((await app.call(admin, 'PUT', '/api/admin/users/2147483647/deactivate')).status, 404);
  });
});

describe('8. changing an organization', () => {
  const EVENT = { title: 'Fake', event_date: '2030-01-01', start_time: '10:00', end_time: '11:00', event_type: 'workshop', capacity: 5 };

  test('only its own admin can change details, services, events or the organization', async () => {
    const org = await addOrganization();
    const other = await addOrganization();
    const requests = [
      ['POST', '/details', { about_us: 'Changed' }], ['POST', '/events', EVENT],
      ['POST', '/services', { service_name: 'Speech' }], ['PUT', '', { name: 'Renamed' }]
    ];
    for (const [method, suffix, body] of requests) {
      const url = `/api/organizations/${org.id}${suffix}`;
      assert.equal((await app.call(null, method, url, body)).status, 401);
      for (const login of [org.parent, org.therapist, other.owner]) {
        assert.equal((await app.call(login, method, url, body)).status, 403, `${method} ${suffix}`);
      }
    }
    assert.equal((await app.query('SELECT 1 FROM organization_details WHERE organization_id = $1', [org.id])).length, 0);
    assert.equal((await app.query('SELECT 1 FROM events WHERE organization_id = $1', [org.id])).length, 0);
    for (const [method, suffix, body] of requests) {
      const { status } = await app.call(org.owner, method, `/api/organizations/${org.id}${suffix}`, body);
      assert.ok([200, 201].includes(status), `${method} ${suffix} returned ${status}`);
    }
  });

  test('public details leave out private review notes', async () => {
    const org = await addOrganization();
    await app.query(
      `INSERT INTO organization_details (organization_id, about_us, approval_notes, rejection_reason, registration_number)
       VALUES ($1, 'Hello', 'SECRET', 'SECRET', 'SECRET')`,
      [org.id]
    );
    const response = await app.call(null, 'GET', `/api/organizations/${org.id}/details`);
    assert.equal(response.body.details.about_us, 'Hello');
    assert.ok(!response.text.includes('SECRET'));
  });
});

describe('9. event registrations', () => {
  test('another organization cannot delete an event or its registrations', async () => {
    const org = await addOrganization();
    const other = await addOrganization();
    const [{ id }] = await app.query(
      `INSERT INTO events (organization_id, title, event_date, event_type) VALUES ($1, 'Real', '2030-01-01', 'workshop') RETURNING id`,
      [org.id]
    );
    await app.query('INSERT INTO event_registrations (event_id, user_id) VALUES ($1, $2)', [id, org.parent.id]);
    const count = async (table, column) =>
      (await app.query(`SELECT 1 FROM ${table} WHERE ${column} = $1`, [id])).length;

    assert.equal((await app.call(other.owner, 'DELETE', `/api/org-events/${id}`)).status, 404);
    assert.equal((await app.call(org.parent, 'DELETE', `/api/org-events/${id}`)).status, 403);
    assert.equal((await app.call(other.owner, 'GET', `/api/org-events/${id}/registrations`)).status, 404);
    assert.deepEqual([await count('events', 'id'), await count('event_registrations', 'event_id')], [1, 1]);

    assert.equal((await app.call(org.owner, 'DELETE', `/api/org-events/${id}`)).status, 200);
    assert.deepEqual([await count('events', 'id'), await count('event_registrations', 'event_id')], [0, 0]);
  });
});

describe('10. verification document uploads', () => {
  test('files over 10 MB are refused, and exactly 10 MB is not too large', async () => {
    const therapist = await app.addUser('therapist');
    const upload = (size) => {
      const form = new FormData();
      form.append('document_type', 'license');
      form.append('file', new Blob([Buffer.alloc(size)]), 'license.pdf');
      return app.call(therapist, 'POST', '/api/verification/upload', form);
    };
    const limit = 10 * 1024 * 1024;

    assert.equal((await upload(limit + 1)).status, 413);
    // A blank file of the allowed size gets as far as the check of its contents.
    const allowed = await upload(limit);
    assert.equal(allowed.status, 400);
    assert.match(allowed.body.error, /genuine PDF/);
  });
});
