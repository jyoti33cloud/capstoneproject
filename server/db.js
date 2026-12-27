require('dotenv').config();
const fs = require('fs');
const { Pool } = require('pg');

const rawConnectionString = process.env.DATABASE_URL;

if (!rawConnectionString) {
  throw new Error('DATABASE_URL is required. Set it to a local PostgreSQL URI or a Supabase pooler URI.');
}

// SSL-related URI parameters. node-postgres lets these override the `ssl`
// option passed to Pool, so they are removed and SSL is configured only here.
const SSL_URI_PARAMETERS = [
  'ssl',
  'sslmode',
  'sslcert',
  'sslkey',
  'sslrootcert',
  'sslpassword',
  'sslnegotiation',
  'uselibpqcompat'
];

let databaseUrl;
try {
  databaseUrl = new URL(rawConnectionString);
} catch (_error) {
  throw new Error('DATABASE_URL must be a valid PostgreSQL connection URI.');
}

// Resolve the host the way node-postgres does: a `host` query parameter
// overrides the URI host, and an empty host falls back to PGHOST or localhost.
const hostname = (
  databaseUrl.searchParams.getAll('host').pop() ||
  decodeURIComponent(databaseUrl.hostname) ||
  process.env.PGHOST ||
  'localhost'
).toLowerCase();
const isUnixSocket = hostname.startsWith('/');
const isLocalDatabase =
  isUnixSocket || hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
const isSupabaseHost = hostname.endsWith('.supabase.com') || hostname.endsWith('.supabase.co');

const ignoredSslParameters = SSL_URI_PARAMETERS.filter((name) => databaseUrl.searchParams.has(name));
ignoredSslParameters.forEach((name) => databaseUrl.searchParams.delete(name));
if (ignoredSslParameters.length > 0) {
  console.warn(
    `DATABASE_URL SSL parameters ignored (${ignoredSslParameters.join(', ')}); ` +
      'SSL is configured by server/db.js. Use DATABASE_CA_CERT or DATABASE_CA_CERT_PATH for the CA certificate.'
  );
}

// Loads the CA certificate in PEM format from DATABASE_CA_CERT (contents) or
// DATABASE_CA_CERT_PATH (file path). Certificate contents are never logged.
function loadCaCertificate() {
  const inlineCertificate = process.env.DATABASE_CA_CERT;
  const certificatePath = process.env.DATABASE_CA_CERT_PATH;

  if (inlineCertificate && certificatePath) {
    throw new Error('Set only one of DATABASE_CA_CERT or DATABASE_CA_CERT_PATH.');
  }

  let certificate;
  if (inlineCertificate) {
    // Hosting dashboards often store multi-line values with literal "\n".
    certificate = inlineCertificate.replace(/\\n/g, '\n');
  } else if (certificatePath) {
    try {
      certificate = fs.readFileSync(certificatePath, 'utf8');
    } catch (error) {
      const reasons = {
        ENOENT: 'the file does not exist',
        EACCES: 'permission was denied',
        EPERM: 'permission was denied',
        EISDIR: 'the path is a directory, not a file'
      };
      const reason = reasons[error.code] || `the file could not be read (${error.code || 'unknown error'})`;
      throw new Error(`Could not load the certificate from DATABASE_CA_CERT_PATH: ${reason}.`);
    }
  } else {
    return undefined;
  }

  if (!certificate.includes('-----BEGIN CERTIFICATE-----')) {
    throw new Error('The database CA certificate must be a PEM certificate (-----BEGIN CERTIFICATE-----).');
  }
  return certificate;
}

let ssl = false;
if (!isLocalDatabase) {
  const ca = loadCaCertificate();
  if (!ca && isSupabaseHost) {
    console.warn(
      'No database CA certificate configured. Supabase certificates are issued by the Supabase root CA, ' +
        'so TLS verification will fail unless DATABASE_CA_CERT or DATABASE_CA_CERT_PATH is set.'
    );
  }
  ssl = ca ? { rejectUnauthorized: true, ca } : { rejectUnauthorized: true };
}

const pool = new Pool({
  connectionString: ignoredSslParameters.length > 0 ? databaseUrl.toString() : rawConnectionString,
  ssl
});

pool.on('error', (err) => {
  // Do not log `err` itself: pg attaches the client to it, which includes
  // connection details and the CA certificate.
  console.error(`Unexpected error on idle PostgreSQL client: ${err.message} (code: ${err.code || 'none'})`);
  process.exit(-1);
});

module.exports = pool;
