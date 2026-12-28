// Runs the real Express app against a temporary PostgreSQL server that is created
// for the test run and deleted afterwards. It listens only on a private socket.
// DATABASE_URL and Supabase settings from .env are never used.
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SERVER = path.join(__dirname, '..', '..');
const ROLE_PASSWORD_PLACEHOLDER = 'REPLACE_WITH_A_STRONG_UNIQUE_PASSWORD';

function startDatabase() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'asha-'));
  const data = path.join(directory, 'data');
  const run = (command, args) => execFileSync(command, args, { stdio: ['ignore', 'ignore', 'inherit'] });
  const sql = (...args) =>
    run('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-h', directory, '-U', ...args]);

  run('initdb', ['-D', data, '-U', 'supabase_admin', '-A', 'trust', '--no-sync']);
  run('pg_ctl', ['-D', data, '-w', '-l', path.join(directory, 'log'),
    '-o', `-c listen_addresses='' -c fsync=off -k ${directory}`, 'start']);
  const stop = () => {
    run('pg_ctl', ['-D', data, '-m', 'immediate', 'stop']);
    fs.rmSync(directory, { recursive: true, force: true });
  };

  try {
    // The roles Supabase provides, then the project's own setup files.
    sql('supabase_admin', '-d', 'postgres', '-c',
      `CREATE ROLE postgres LOGIN CREATEROLE CREATEDB BYPASSRLS; CREATE ROLE anon; CREATE ROLE authenticated;
       CREATE ROLE service_role BYPASSRLS`);
    sql('supabase_admin', '-d', 'postgres', '-c', 'CREATE DATABASE asha OWNER postgres');
    const role = fs.readFileSync(path.join(SERVER, 'database/asha_backend_role_supabase.sql'), 'utf8');
    const roleFile = path.join(directory, 'role.sql');
    fs.writeFileSync(roleFile, role.replaceAll(ROLE_PASSWORD_PLACEHOLDER, crypto.randomUUID()));
    sql('postgres', '-d', 'asha', '-f', roleFile);
    sql('postgres', '-d', 'asha', '-f', path.join(SERVER, 'fresh_supabase_schema.sql'));
  } catch (error) {
    stop();
    throw error;
  }
  return { url: `postgres://asha_backend@localhost/asha?host=${encodeURIComponent(directory)}`, stop };
}

function replaceModule(file, exports) {
  const id = require.resolve(path.join(SERVER, file));
  require.cache[id] = { id, filename: id, loaded: true, exports, children: [], paths: [] };
}

async function startApp() {
  const database = startDatabase();
  process.env.DATABASE_URL = database.url;

  // Stand-in for Supabase Auth: the access token is the login's UID.
  const logins = new Map();
  replaceModule('lib/supabase.js', {
    getSupabaseAuthClient: () => ({
      auth: {
        getUser: async (token) =>
          logins.has(token)
            ? { data: { user: logins.get(token) }, error: null }
            : { data: { user: null }, error: new Error('invalid token') }
      }
    }),
    getSupabaseAdminClient: () => {
      throw new Error('Supabase is not available in tests');
    }
  });
  replaceModule('services/emailService.js', {
    sendWelcomeEmail: async () => true,
    sendAppointmentReminder: async () => true
  });

  const pool = require('../../db');
  const server = require('../../index').listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const query = async (text, values) => (await pool.query(text, values)).rows;

  async function call(login, method, url, body) {
    const isForm = body instanceof FormData;
    const response = await fetch(base + url, {
      method,
      headers: {
        ...(login && { Authorization: `Bearer ${login.uid}` }),
        ...(body && !isForm && { 'Content-Type': 'application/json' })
      },
      body: body && !isForm ? JSON.stringify(body) : body,
      signal: AbortSignal.timeout(5000) // A route that never answers is a failure.
    });
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text) };
  }

  let count = 0;
  // A Supabase login with no Asha account yet.
  function addLogin({ email = `person${++count}@example.test`, confirmed = true } = {}) {
    const uid = crypto.randomUUID();
    logins.set(uid, {
      id: uid, email, email_confirmed_at: confirmed ? '2026-01-01T00:00:00Z' : null, user_metadata: {}
    });
    return { uid, email };
  }

  // A login with an Asha account.
  async function addUser(role = 'parent', { organizationId = null, admin = null } = {}) {
    const login = addLogin();
    const [{ id }] = await query(
      `INSERT INTO users (name, email, supabase_uid, role, role_selected, organization_id)
       VALUES ('Test', $1, $2, $3, TRUE, $4) RETURNING id`,
      [login.email, login.uid, role, organizationId]
    );
    if (admin) {
      await query('INSERT INTO admin_users (user_id, role, permissions) VALUES ($1, $2, $3)',
        [id, admin.role, { therapist_verify: false, ...admin.permissions }]);
    }
    return { ...login, id };
  }

  // Approves a therapist and opens their calendar, by default all day every day.
  async function makeBookable(therapist, { days = [0, 1, 2, 3, 4, 5, 6], start = '00:00', end = '23:00' } = {}) {
    await query(
      `INSERT INTO therapist_profiles (user_id, is_verified, verification_status, verified_at) VALUES ($1, TRUE, 'approved', NOW())
       ON CONFLICT (user_id) DO UPDATE SET is_verified = TRUE, verification_status = 'approved', verified_at = NOW()`, [therapist.id]);
    await query(
      `INSERT INTO therapist_availability (user_id, day_of_week, start_time, end_time)
       SELECT $1, day, $3, $4 FROM UNNEST($2::int[]) day ON CONFLICT DO NOTHING`, [therapist.id, days, start, end]);
    return therapist;
  }

  // Answers the change an organization has proposed for an appointment.
  async function answerProposal(parent, appointmentId, approve = true) {
    const { appointments } = (await call(parent, 'GET', '/api/appointments/parent')).body;
    const change = appointments.find((one) => one.id === appointmentId)?.pending_change;
    return call(parent, 'PUT', `/api/appointments/${appointmentId}/proposed-change`, { proposal_id: change?.id ?? 0, approve });
  }

  // Lets one account go on after many requests in a short time.
  const resetLimits = (login) => Object.values(require('../../lib/rateLimits'))
    .forEach((limiter) => limiter.resetKey?.(String(login.id)));

  const getUser = async (id) => (await query('SELECT * FROM users WHERE id = $1', [id]))[0];

  async function stop() {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await pool.end();
    database.stop();
  }

  return { addLogin, addUser, base, call, databaseUrl: database.url, answerProposal, getUser, makeBookable, query, resetLimits, stop };
}

module.exports = { SERVER, startApp };
