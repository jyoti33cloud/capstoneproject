// Profile pictures: only real JPEG, PNG and WebP images are accepted, and what is
// stored is always a new image made from them. Run with `npm test`.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { after, before, describe, test } = require('node:test');
const sharp = require('sharp');
const { SERVER, startApp } = require('./support/app');

const FOLDER = path.join(SERVER, 'uploads');
const SCRIPT = '<script>alert(1)</script>';

let app;
let user;
let existing; // Files that were in the folder before the tests

const picture = (width = 40, height = 30) =>
  sharp({ create: { width, height, channels: 3, background: { r: 200, g: 30, b: 30 } } });
const added = () => fs.readdirSync(FOLDER).filter((file) => !existing.has(file));
const fetchRaw = (url) => fetch(app.base + url);

function upload(content, name, type, { login = user, field = 'picture' } = {}) {
  const form = new FormData();
  form.append(field, new Blob([content], { type }), name);
  return app.call(login, 'POST', '/api/profile/upload-picture', form);
}

before(async () => {
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};
  existing = new Set(fs.existsSync(FOLDER) ? fs.readdirSync(FOLDER) : []);
  app = await startApp();
  user = await app.addUser('parent');
});

after(async () => {
  if (existing) for (const file of added()) fs.rmSync(path.join(FOLDER, file));
  await app?.stop();
});

describe('uploading a profile picture', () => {
  test('works for every role with JPEG, PNG and WebP', async () => {
    const formats = [['jpeg', 'a.jpg'], ['jpeg', 'a.JPEG'], ['png', 'a.png'], ['webp', 'a.webp']];
    for (const role of ['parent', 'therapist', 'organization_admin', 'admin']) {
      const login = await app.addUser(role);
      for (const [format, name] of formats) {
        const response = await upload(await picture().toFormat(format).toBuffer(), name, `image/${format}`, { login });
        assert.equal(response.status, 200, response.text);
        assert.match(response.body.avatar_url, new RegExp(`^/uploads/${login.id}-[0-9a-f-]{36}\\.webp$`));
        assert.equal((await app.getUser(login.id)).avatar_url, response.body.avatar_url);
        const served = await fetchRaw(response.body.avatar_url);
        assert.equal(served.status, 200);
        assert.equal(served.headers.get('content-type'), 'image/webp');
        assert.equal(served.headers.get('x-content-type-options'), 'nosniff');
        assert.match(served.headers.get('content-security-policy'), /default-src 'none'.*sandbox/);
        const { format: stored } = await sharp(Buffer.from(await served.arrayBuffer())).metadata();
        assert.equal(stored, 'webp');
      }
    }
    assert.equal((await upload(await picture().png().toBuffer(), 'a.png', 'image/png', { login: null })).status, 401);
  });

  test('refuses anything that is not one of those images, whatever it claims to be', async () => {
    const png = await picture().png().toBuffer();
    const jpeg = await picture().jpeg().toBuffer();
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9">${SCRIPT}</svg>`;
    const cases = {
      'HTML as PNG': [SCRIPT, 'x.html', 'image/png'],
      'HTML named .png': [`<!DOCTYPE html>${SCRIPT}`, 'x.png', 'image/png'],
      SVG: [svg, 'x.svg', 'image/svg+xml'],
      'SVG as PNG': [svg, 'x.png', 'image/png'],
      'Windows program': [Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200)]), 'x.png', 'image/png'],
      'Linux program': [Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(200)]), 'x.jpg', 'image/jpeg'],
      'shell script': ['#!/bin/sh\necho x', 'x.jpg', 'image/jpeg'],
      PDF: ['%PDF-1.4\n%%EOF', 'x.png', 'image/png'],
      GIF: [await picture().gif().toBuffer(), 'x.gif', 'image/gif'],
      TIFF: [await picture().tiff().toBuffer(), 'x.png', 'image/png'],
      'PNG signature, then HTML': [Buffer.concat([png.subarray(0, 8), Buffer.from(SCRIPT)]), 'x.png', 'image/png'],
      'JPEG signature, then HTML': [Buffer.concat([jpeg.subarray(0, 4), Buffer.from(SCRIPT)]), 'x.jpg', 'image/jpeg'],
      'half a PNG': [png.subarray(0, Math.floor(png.length / 2)), 'x.png', 'image/png'],
      'empty file': [Buffer.alloc(0), 'x.png', 'image/png']
    };
    const before = added();
    const avatar = (await app.getUser(user.id)).avatar_url;
    for (const [name, args] of Object.entries(cases)) {
      const response = await upload(...args);
      assert.equal(response.status, 400, `${name}: ${response.status} ${response.text}`);
      assert.ok(response.body.error, name);
    }
    assert.deepEqual(added(), before, 'nothing is stored');
    assert.equal((await app.getUser(user.id)).avatar_url, avatar);
  });

  test('removes anything hidden in a real image, including where it was taken', async () => {
    const jpeg = await picture().withExif({ IFD0: { Copyright: `HIDDEN ${SCRIPT}` }, IFD3: { GPSLatitude: '27/1 42/1 0/1' } }).jpeg().toBuffer();
    assert.ok((await sharp(jpeg).metadata()).exif);
    const response = await upload(Buffer.concat([jpeg, Buffer.from(SCRIPT)]), 'x.php.html', 'text/html');
    assert.equal(response.status, 200, response.text);
    const stored = fs.readFileSync(path.join(FOLDER, path.basename(response.body.avatar_url)));
    assert.ok(!stored.includes('script') && !stored.includes('HIDDEN'));
    assert.equal((await sharp(stored).metadata()).exif, undefined);
  });

  test('limits the size of the file and of the image', async () => {
    const large = await upload(Buffer.alloc(5 * 1024 * 1024 + 1), 'x.png', 'image/png');
    assert.equal(large.status, 413);
    // A small file that would unpack to 100 million pixels.
    const bomb = await picture(10000, 10000).png().toBuffer();
    assert.ok(bomb.length < 5 * 1024 * 1024);
    assert.equal((await upload(bomb, 'x.png', 'image/png')).status, 400);
    const wide = await upload(await picture(2000, 1000).jpeg().toBuffer(), 'x.jpg', 'image/jpeg');
    const { width, height } = await sharp(path.join(FOLDER, path.basename(wide.body.avatar_url))).metadata();
    assert.deepEqual([width, height], [512, 256]);
  });

  test('refuses malformed requests with a clear answer', async () => {
    assert.equal((await upload(await picture().png().toBuffer(), 'x.png', 'image/png', { field: 'other' })).status, 400);
    assert.equal((await app.call(user, 'POST', '/api/profile/upload-picture', { picture: 'x' })).status, 400);
  });
});

describe('files already in the uploads folder', () => {
  test('are served only if they are pictures, and never as a page', async () => {
    const write = (name, content) => fs.writeFileSync(path.join(FOLDER, name), content);
    const bad = ['zz-test.html', 'zz-test.svg', 'zz-test.js', 'zz-test.png.html', 'zz-test'];
    bad.forEach((name) => write(name, SCRIPT));
    for (const name of [...bad, 'zz-test%2ehtml', '..%2findex.js', '../index.js']) {
      assert.equal((await fetchRaw(`/uploads/${name}`)).status, 404, name);
    }
    write('zz-old.png', SCRIPT);
    const old = await fetchRaw('/uploads/zz-old.png');
    assert.equal(old.status, 200);
    assert.equal(old.headers.get('content-type'), 'image/png');
    assert.equal(old.headers.get('x-content-type-options'), 'nosniff');
  });
});
