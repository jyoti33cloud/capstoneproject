const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const PICTURE_DIR = path.join(__dirname, '../uploads');
const MAX_PICTURE_BYTES = 5 * 1024 * 1024;
const MAX_PIXELS = 50 * 1000 * 1000; // Phone cameras fit; files made to fill the memory do not
const SIZE = 512;

const startsWith = (buffer, bytes, offset = 0) =>
  buffer.subarray(offset, offset + bytes.length).equals(Buffer.from(bytes));

// Checked before the decoder runs, so it only ever sees these three formats.
function isAllowedFormat(buffer) {
  return (
    startsWith(buffer, [0xff, 0xd8, 0xff]) || // JPEG
    startsWith(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) || // PNG
    (startsWith(buffer, Buffer.from('RIFF')) && startsWith(buffer, Buffer.from('WEBP'), 8))
  );
}

// Decodes the picture and makes a new one from its pixels. Nothing else in the file
// survives: no hidden scripts, and no record of where a photo was taken.
// Returns null if it is not a complete JPEG, PNG or WebP image.
async function cleanPicture(buffer) {
  if (!isAllowedFormat(buffer)) return null;
  try {
    return await sharp(buffer, { limitInputPixels: MAX_PIXELS, failOn: 'truncated' })
      .rotate() // Applies the camera's orientation, which is about to be removed
      .resize(SIZE, SIZE, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 85 })
      .toBuffer();
  } catch (_error) {
    return null;
  }
}

// The name comes from us, never from the upload. Returns the file name.
async function savePicture(userId, image) {
  await fs.promises.mkdir(PICTURE_DIR, { recursive: true });
  const name = `${userId}-${crypto.randomUUID()}.webp`;
  await fs.promises.writeFile(path.join(PICTURE_DIR, name), image, { flag: 'wx' });
  return name;
}

const deletePicture = (name) => fs.promises.rm(path.join(PICTURE_DIR, name), { force: true });

// Older versions stored files under the uploader's own extension, so the folder may
// hold pages or scripts. GIF is here for pictures uploaded before it was dropped.
function onlyPictures(req, res, next) {
  if (!/^\/[\w-]+\.(jpe?g|png|webp|gif)$/i.test(req.path)) return res.status(404).json({ error: 'Not found' });
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox"
  });
  return next();
}

module.exports = { MAX_PICTURE_BYTES, PICTURE_DIR, cleanPicture, deletePicture, onlyPictures, savePicture };
