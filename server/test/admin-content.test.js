// Moderation, learning resources, monthly figures and platform settings. Run with `npm test`.
const assert = require('node:assert/strict');
const { after, before, beforeEach, describe, test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { SERVER, startApp } = require('./support/app');

let app;
let admin;
let moderator;
let limited; // An administrator without the moderation permission
let parent;

const addPost = async () => (await app.call(parent, 'POST', '/api/community/posts', { title: 'Hello', body: 'Text' })).body.id;
const listed = async (view) =>
  (await app.call(moderator, 'GET', `/api/admin/content/posts?view=${view}`)).body.posts;

before(async () => {
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};
  app = await startApp();
  admin = await app.addUser('admin');
  moderator = await app.addUser('parent', { admin: { role: 'moderator', permissions: { content_moderate: true } } });
  limited = await app.addUser('parent', { admin: { role: 'moderator', permissions: { content_moderate: false } } });
  parent = await app.addUser('parent');
});
beforeEach(() => app.resetLimits(parent));
after(() => app?.stop());

describe('moderation', () => {
  test('a reported post is listed once per reporter until it is kept', async () => {
    const id = await addPost();
    const report = (body) => app.call(parent, 'POST', `/api/community/posts/${id}/report`, body);
    assert.equal((await report({ reason: 'nonsense' })).status, 400);
    assert.equal((await report({ reason: 'spam' })).status, 201);
    assert.equal((await report({ reason: 'abuse' })).status, 201);
    const post = (await listed('reported')).find((one) => one.id === id);
    assert.deepEqual(post.reports.map((one) => one.reason), ['spam']);

    const other = await app.addUser('parent');
    await app.call(other, 'POST', `/api/community/posts/${id}/report`, { reason: 'privacy' });
    const keep = (ids) => app.call(moderator, 'PUT', `/api/admin/content/posts/${id}/keep`, { report_ids: ids });
    assert.equal((await keep(post.reports.map((one) => one.id))).status, 200);
    const left = (await listed('reported')).find((one) => one.id === id);
    assert.deepEqual(left.reports.map((one) => one.reason), ['privacy'], 'a report nobody has seen stays open');
    await keep(left.reports.map((one) => one.id));
    assert.ok(!(await listed('reported')).some((one) => one.id === id));
    assert.ok((await listed('all')).some((one) => one.id === id));
  });

  test('deleting needs a reason and is recorded', async () => {
    const id = await addPost();
    const remove = (body) => app.call(moderator, 'DELETE', `/api/admin/content/posts/${id}`, body);
    assert.equal((await remove({})).status, 400);
    assert.equal((await remove({ reason: 'Advertising' })).status, 200);
    assert.equal((await remove({ reason: 'Advertising' })).status, 404);
    assert.equal((await app.query(`SELECT 1 FROM audit_logs WHERE action = 'DELETE_POST' AND entity_id = $1`, [id])).length, 1);
    assert.equal((await app.query('SELECT 1 FROM deleted_content WHERE content_id = $1', [id])).length, 1);
  });

  test('needs the permission', async () => {
    for (const login of [parent, limited]) {
      for (const url of ['posts', 'resources']) {
        assert.equal((await app.call(login, 'GET', `/api/admin/content/${url}`)).status, 403);
      }
      assert.equal((await app.call(login, 'POST', '/api/admin/content/resources', { title: 'A', content: 'B' })).status, 403);
    }
  });
});

describe('resources', () => {
  const save = (body) => app.call(moderator, 'POST', '/api/admin/content/resources', body);
  const published = async () => (await app.call(parent, 'GET', '/api/resources')).body.resources.map((one) => one.id);

  test('are shown to users only while published', async () => {
    const { status, body: { resource } } = await save({ title: 'Guide', content: 'Text' });
    assert.equal(status, 201);
    assert.ok(!(await published()).includes(resource.id));
    const url = `/api/admin/content/resources/${resource.id}`;
    assert.equal((await app.call(moderator, 'PUT', url, { ...resource, is_published: true })).status, 200);
    assert.ok((await published()).includes(resource.id));
    assert.equal((await app.call(moderator, 'DELETE', url)).status, 200);
    assert.ok(!(await published()).includes(resource.id));
  });

  test('refuse missing text and unsafe links', async () => {
    for (const body of [{}, { title: 'A' }, { title: 'A', resource_url: 'javascript:alert(1)' }, { title: 'A', resource_url: 'nowhere' }]) {
      assert.equal((await save(body)).status, 400);
    }
    assert.equal((await save({ title: 'A', resource_type: 'link', resource_url: 'https://example.org' })).status, 201);
  });
});

test('monthly figures cover six months and include this one', async () => {
  const { months } = (await app.call(admin, 'GET', '/api/admin/dashboard/monthly')).body;
  assert.equal(months.length, 6);
  assert.ok(months[5].users >= 4);
  assert.equal((await app.call(parent, 'GET', '/api/admin/dashboard/monthly')).status, 403);
});

describe('settings', () => {
  const put = (login, body) => app.call(login, 'PUT', '/api/settings', body);

  test('are changed only by a main administrator, with valid values', async () => {
    for (const login of [parent, moderator]) assert.equal((await put(login, { bookings_open: false })).status, 403);
    for (const body of [{}, { other: true }, { bookings_open: 'no' }, { announcement: 'x'.repeat(301) }]) {
      assert.equal((await put(admin, body)).status, 400);
    }
    assert.equal((await put(admin, { announcement: ' Closed on Friday ' })).body.settings.announcement, 'Closed on Friday');
    assert.equal((await app.call(parent, 'GET', '/api/settings')).body.settings.announcement, 'Closed on Friday');
  });

  test('pause bookings and posts', async () => {
    await put(admin, { bookings_open: false, community_posting: false });
    for (const url of ['/api/appointments', '/api/appointments/request', '/api/community/posts']) {
      assert.equal((await app.call(parent, 'POST', url, {})).status, 403, url);
    }
    await put(admin, { bookings_open: true, community_posting: true });
    assert.equal((await app.call(parent, 'POST', '/api/community/posts', { title: 'A', body: 'B' })).status, 200);
  });

  test('fall back to the defaults before migration 012, which can be run twice', async () => {
    const { Client } = require('pg');
    const url = new URL(app.databaseUrl);
    const client = new Client({ host: url.searchParams.get('host'), user: 'postgres', database: 'asha' });
    await client.connect();
    try {
      await client.query('DROP TABLE platform_settings');
      assert.equal((await app.call(parent, 'GET', '/api/settings')).body.settings.bookings_open, true);
      assert.equal((await put(admin, { bookings_open: false })).status, 503);
      const migration = fs.readFileSync(path.join(SERVER, 'migrations/012_platform_settings.sql'), 'utf8');
      await client.query(migration);
      await client.query(migration);
      assert.equal((await put(admin, { bookings_open: true })).status, 200);
    } finally {
      await client.end();
    }
  });
});
