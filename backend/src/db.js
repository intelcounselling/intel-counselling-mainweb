import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// ---------------------------------------------------------------------------
// Storage driver selection
//
//   production (Render):  DATABASE_URL is set → PostgreSQL (Supabase). Data
//                         persists across redeploys/restarts.
//   local dev / CI:       no DATABASE_URL → the original file-based SQLite
//                         (SQLITE_PATH override supported, used by tests).
//
// All queries are written once with `?` placeholders and translated to `$n`
// for Postgres, so every function below has a single SQL source of truth.
// ---------------------------------------------------------------------------
// Client data can live apart from the school portal's (which Prisma keeps on DATABASE_URL)
const DB_URL = process.env.CLIENT_DATABASE_URL || process.env.DATABASE_URL;
const USE_PG = !!DB_URL;

let pgPool = null;
let sqliteDb = null;
let readyPromise = null;

function pgSql(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

export function pgOptions(connectionString) {
  // With the provider's CA certificate (PEM) the server's identity is checked too, not only encrypted
  const ca = process.env.DATABASE_CA_CERT;
  if (ca) {
    const url = new URL(connectionString);
    url.searchParams.delete('sslmode'); // it would override the check below
    return { connectionString: url.toString(), ssl: { ca: ca.replace(/\\n/g, '\n'), rejectUnauthorized: true } };
  }
  let ssl;
  try {
    const host = new URL(connectionString).hostname;
    // Supabase poolers present certificates Node cannot verify against the
    // default CA bundle, so relax verification for non-local hosts.
    ssl = /localhost|127\.0\.0\.1|::1/.test(host)
      ? false
      : { rejectUnauthorized: false };
  } catch (_) {
    ssl = { rejectUnauthorized: false };
  }
  return { connectionString, ssl };
}

async function initPg() {
  const { default: pg } = await import('pg');
  pgPool = new pg.Pool(pgOptions(DB_URL));
  pgPool.on('error', (err) => console.error('Postgres pool error:', err.message));

  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      phone TEXT,
      created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
      otp_code TEXT,
      otp_expires_at TIMESTAMPTZ,
      otp_purpose TEXT,
      otp_last_sent_at TIMESTAMPTZ,
      otp_attempts INTEGER DEFAULT 0,
      token_version INTEGER DEFAULT 0,
      email_verified INTEGER
    )
  `);
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS assessment_results (
      id TEXT PRIMARY KEY,
      encrypted_answers TEXT NOT NULL,
      iv TEXT NOT NULL,
      user_id TEXT,
      test_id TEXT,
      registration TEXT,
      registration_iv TEXT,
      order_id TEXT,
      emailed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS orders (
      order_id TEXT PRIMARY KEY,
      service_id TEXT NOT NULL,
      amount DOUBLE PRECISION NOT NULL,
      status TEXT NOT NULL DEFAULT 'CREATED',
      result_id TEXT,
      created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ
    )
  `);
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS bookings (
      id TEXT PRIMARY KEY,
      order_id TEXT,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      service_name TEXT,
      session_mode TEXT,
      appointment_date TEXT,
      appointment_time TEXT,
      meet_link TEXT,
      is_free INTEGER DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    )
  `);
  // Intake profile (encrypted JSON) — added after launch, so ALTER for existing tables
  await pgPool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS profile TEXT');
  await pgPool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_iv TEXT');
  // Buyer of account-level purchases (Intel assessments) — keep in sync with prisma/schema.prisma
  await pgPool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS user_id TEXT');
  // Retention: when an inactive account was warned before deletion — keep in sync with prisma/schema.prisma
  await pgPool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS inactivity_warned_at TIMESTAMPTZ');
  // Consent log (DPDP Act): every consent given, append-only — keep in sync with prisma/schema.prisma
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS consents (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      version TEXT NOT NULL,
      meta TEXT,
      created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await pgPool.query('CREATE INDEX IF NOT EXISTS idx_consents_user ON consents(user_id)');

  // Payment gateway (Razorpay) order id — also declared in prisma/schema.prisma
  await pgPool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS gateway_order_id TEXT');
  await pgPool.query('CREATE INDEX IF NOT EXISTS idx_orders_gateway ON orders(gateway_order_id)');
  // Encrypted session booking, held from before payment until its emails are sent — keep in sync with prisma/schema.prisma
  await pgPool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS booking TEXT');
  await pgPool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS booking_iv TEXT');
  await pgPool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS details TEXT');
  await pgPool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS details_iv TEXT');
  // Bookable slots — keep in sync with prisma/schema.prisma
  await pgPool.query('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  for (const col of ['slot_date TEXT', 'slot_time TEXT', 'slot_holder TEXT', 'slot_held_until BIGINT']) {
    await pgPool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS ${col}`);
  }
  await pgPool.query('CREATE INDEX IF NOT EXISTS idx_results_user ON assessment_results(user_id)');
  await pgPool.query('CREATE INDEX IF NOT EXISTS idx_orders_created ON orders(created_at)');
  console.log('Connected to PostgreSQL database (persistent — survives redeploys)');
}

async function initSqlite() {
  const { default: sqlite3 } = await import('sqlite3');
  const DB_PATH = process.env.SQLITE_PATH || join(__dirname, '..', 'database.sqlite');
  sqliteDb = await new Promise((resolve, reject) => {
    const db = new sqlite3.Database(DB_PATH, (err) => (err ? reject(err) : resolve(db)));
  });
  console.log('Connected to SQLite database at', DB_PATH);

  const runSqlite = (sql, params = []) =>
    new Promise((resolve, reject) => {
      sqliteDb.run(sql, params, function (err) {
        if (err) reject(err);
        else resolve(this.changes);
      });
    });

  await runSqlite('PRAGMA journal_mode = WAL');
  await runSqlite(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      phone TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await runSqlite(`
    CREATE TABLE IF NOT EXISTS assessment_results (
      id TEXT PRIMARY KEY,
      encrypted_answers TEXT NOT NULL,
      iv TEXT NOT NULL,
      user_id TEXT,
      test_id TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await runSqlite(`
    CREATE TABLE IF NOT EXISTS orders (
      order_id TEXT PRIMARY KEY,
      service_id TEXT NOT NULL,
      amount REAL NOT NULL,
      status TEXT NOT NULL DEFAULT 'CREATED',
      result_id TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME
    )
  `);
  await runSqlite(`
    CREATE TABLE IF NOT EXISTS bookings (
      id TEXT PRIMARY KEY,
      order_id TEXT,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      service_name TEXT,
      session_mode TEXT,
      appointment_date TEXT,
      appointment_time TEXT,
      meet_link TEXT,
      is_free INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await runSqlite('CREATE INDEX IF NOT EXISTS idx_results_user ON assessment_results(user_id)');
  await runSqlite('CREATE INDEX IF NOT EXISTS idx_orders_created ON orders(created_at)');

  // Idempotent column migrations (SQLite has no ADD COLUMN IF NOT EXISTS)
  const addColumn = async (table, column, ddl) => {
    const cols = await new Promise((resolve, reject) => {
      sqliteDb.all(`PRAGMA table_info(${table})`, (err, rows) => (err ? reject(err) : resolve(rows || [])));
    });
    if (!cols.some((r) => r.name === column)) {
      await runSqlite(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
    }
  };
  await addColumn('users', 'otp_code', 'TEXT');
  await addColumn('users', 'otp_expires_at', 'DATETIME');
  await addColumn('users', 'otp_purpose', 'TEXT');
  await addColumn('users', 'otp_last_sent_at', 'DATETIME');
  await addColumn('users', 'otp_attempts', 'INTEGER DEFAULT 0');
  await addColumn('users', 'token_version', 'INTEGER DEFAULT 0');
  await addColumn('users', 'email_verified', 'INTEGER');
  await addColumn('assessment_results', 'registration', 'TEXT');
  await addColumn('assessment_results', 'registration_iv', 'TEXT');
  await addColumn('assessment_results', 'order_id', 'TEXT');
  await addColumn('assessment_results', 'emailed_at', 'DATETIME');
  await addColumn('users', 'profile', 'TEXT');
  await addColumn('users', 'profile_iv', 'TEXT');
  await addColumn('orders', 'user_id', 'TEXT');
  await addColumn('users', 'inactivity_warned_at', 'DATETIME');
  await runSqlite('CREATE TABLE IF NOT EXISTS consents (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL, version TEXT NOT NULL, meta TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)');
  await runSqlite('CREATE INDEX IF NOT EXISTS idx_consents_user ON consents(user_id)');
  await addColumn('orders', 'gateway_order_id', 'TEXT');
  await addColumn('orders', 'booking', 'TEXT');
  await addColumn('orders', 'booking_iv', 'TEXT');
  await runSqlite('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  await addColumn('orders', 'slot_date', 'TEXT');
  await addColumn('bookings', 'details', 'TEXT');
  await addColumn('bookings', 'details_iv', 'TEXT');
  await addColumn('orders', 'slot_time', 'TEXT');
  await addColumn('orders', 'slot_holder', 'TEXT');
  await addColumn('orders', 'slot_held_until', 'INTEGER');
  await runSqlite('CREATE INDEX IF NOT EXISTS idx_orders_gateway ON orders(gateway_order_id)');
}

function ready() {
  if (!readyPromise) {
    readyPromise = (USE_PG ? initPg() : initSqlite()).catch((err) => {
      readyPromise = null;
      throw err;
    });
  }
  return readyPromise;
}

// --- unified query helpers -------------------------------------------------

async function all(sql, params = []) {
  await ready();
  if (USE_PG) {
    const result = await pgPool.query(pgSql(sql), params);
    return result.rows;
  }
  return new Promise((resolve, reject) => {
    sqliteDb.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
  });
}

async function get(sql, params = []) {
  const rows = await all(sql, params);
  return rows[0] || null;
}

// Resolves with the number of affected rows (this.changes / rowCount).
async function run(sql, params = []) {
  await ready();
  if (USE_PG) {
    const result = await pgPool.query(pgSql(sql), params);
    return result.rowCount ?? 0;
  }
  return new Promise((resolve, reject) => {
    sqliteDb.run(sql, params, function (err) {
      if (err) reject(err);
      else resolve(this.changes);
    });
  });
}

// --- Users ------------------------------------------------------------------

export function createUser(id, name, email, password, phone) {
  return run(
    'INSERT INTO users (id, name, email, password, phone, email_verified) VALUES (?, ?, ?, ?, ?, 0)',
    [id, name, email, password, phone]
  ).then(() => id);
}

// Google sign-in: the email is already proven, so the account starts verified.
export function createVerifiedUser(id, name, email, password, phone = null) {
  return run(
    'INSERT INTO users (id, name, email, password, phone, email_verified) VALUES (?, ?, ?, ?, ?, 1)',
    [id, name, email, password, phone]
  ).then(() => id);
}

// Google proved ownership of an email whose password-registration was never
// verified: replace the unproven password and revoke any sessions it created.
export async function claimUnverifiedAccount(email, password) {
  const changes = await run(
    'UPDATE users SET email_verified = 1, password = ?, otp_code = NULL, otp_expires_at = NULL, otp_purpose = NULL, otp_attempts = 0, token_version = COALESCE(token_version, 0) + 1 WHERE email = ? AND email_verified = 0',
    [password, email]
  );
  return changes > 0;
}

export async function getAccountById(id) {
  return get('SELECT id, name, email, phone, profile, profile_iv FROM users WHERE id = ?', [id]);
}

export async function setUserProfile(id, name, phone, profile, profileIv) {
  const changes = await run(
    'UPDATE users SET name = ?, phone = ?, profile = ?, profile_iv = ? WHERE id = ?',
    [name, phone, profile, profileIv, id]
  );
  return changes > 0;
}

export async function getUserByEmail(email) {
  return get('SELECT * FROM users WHERE email = ?', [email]);
}

export async function getUserById(id) {
  return get('SELECT id, token_version FROM users WHERE id = ?', [id]);
}

// Invalidates every outstanding session token for a user (see token.js authenticateRequest)
export async function bumpTokenVersion(userId) {
  const changes = await run(
    'UPDATE users SET token_version = COALESCE(token_version, 0) + 1 WHERE id = ?',
    [userId]
  );
  return changes > 0;
}

export async function linkResultToUser(resultId, userId) {
  // Only claim unowned results — never re-assign a result that already belongs to a user
  const changes = await run(
    'UPDATE assessment_results SET user_id = ? WHERE id = ? AND user_id IS NULL',
    [userId, resultId]
  );
  return changes > 0;
}

export async function getUserResults(userId) {
  return all(
    'SELECT id, test_id, order_id, created_at FROM assessment_results WHERE user_id = ? ORDER BY created_at DESC',
    [userId]
  );
}

// A result with a linked order was paid (orders are only linked to results
// after the payment webhook verifies them). Counting these for a user gives
// their career-test purchase entitlement — retakes and result re-views are
// free once they own at least one paid career result.
export async function getPaidCareerResultCount(userId) {
  const row = await get(
    "SELECT COUNT(*) AS n FROM assessment_results WHERE user_id = ? AND test_id = 'career' AND order_id IS NOT NULL",
    [userId]
  );
  return row ? Number(row.n) : 0;
}

// Account-level purchases (Intel assessments): paid orders this user bought.
export async function countPaidOrders(userId, serviceId) {
  const row = await get(
    "SELECT COUNT(*) AS n FROM orders WHERE user_id = ? AND service_id = ? AND status IN ('PAID', 'USED')",
    [userId, serviceId]
  );
  return row ? Number(row.n) : 0;
}

// A user's results for the given tests, newest first, with the encrypted answers.
export async function getUserResultsByTests(userId, testIds) {
  if (!testIds.length) return [];
  return all(
    `SELECT id, test_id, encrypted_answers, iv, created_at FROM assessment_results WHERE user_id = ? AND test_id IN (${testIds.map(() => '?').join(', ')}) ORDER BY created_at DESC`,
    [userId, ...testIds]
  );
}

// Who holds a slot, without storing the address
export const holderId = (email) => crypto.createHash('sha256').update(String(email).trim().toLowerCase()).digest('hex');

// ── Data-subject rights (DPDP Act): export and erasure ──

export async function exportUserData(userId, email) {
  const [results, orders, bookings, consents] = await Promise.all([
    all('SELECT id, test_id, encrypted_answers, iv, created_at FROM assessment_results WHERE user_id = ? ORDER BY created_at', [userId]),
    all('SELECT order_id, service_id, amount, status, created_at FROM orders WHERE user_id = ? ORDER BY created_at', [userId]),
    all('SELECT service_name, session_mode, appointment_date, appointment_time, created_at FROM bookings WHERE email = ? ORDER BY created_at', [email]),
    all('SELECT kind, version, created_at FROM consents WHERE user_id = ? ORDER BY created_at', [userId]),
  ]);
  return { results, orders, bookings, consents };
}

// Deletes the account and its results. Payment records stay for tax law (unlinked
// from the person); booking rows lose name/email; the consent log is kept as proof of
// consent, keyed only by the now-deleted account id.
export async function eraseUser(userId, email) {
  await run('UPDATE orders SET booking = NULL, booking_iv = NULL, slot_holder = NULL WHERE slot_holder = ?', [holderId(email)]);
  await run('DELETE FROM assessment_results WHERE user_id = ?', [userId]);
  await run('UPDATE orders SET user_id = NULL WHERE user_id = ?', [userId]);
  await run("UPDATE bookings SET name = 'Deleted user', email = 'deleted', details = NULL, details_iv = NULL WHERE LOWER(email) = LOWER(?)", [email]);
  await run('DELETE FROM users WHERE id = ?', [userId]);
}

// ── Retention (see src/retention.js) ──

// Free screenings never claimed by an account, older than the cutoff
export async function countOrDeleteAnonymousResults(cutoffIso, apply) {
  const where = 'user_id IS NULL AND created_at < ?';
  if (!apply) return Number((await get(`SELECT COUNT(*) AS n FROM assessment_results WHERE ${where}`, [cutoffIso]))?.n || 0);
  return run(`DELETE FROM assessment_results WHERE ${where}`, [cutoffIso]);
}

// Accounts with no activity (sign-up, results, purchases) since the cutoff
export async function findInactiveUsers(cutoffIso) {
  return all(
    `SELECT u.id, u.name, u.email, u.inactivity_warned_at FROM users u
     WHERE u.created_at < ?
       AND NOT EXISTS (SELECT 1 FROM assessment_results r WHERE r.user_id = u.id AND r.created_at >= ?)
       AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id AND o.created_at >= ?)`,
    [cutoffIso, cutoffIso, cutoffIso]
  );
}

export async function markInactivityWarned(userId) {
  await run('UPDATE users SET inactivity_warned_at = CURRENT_TIMESTAMP WHERE id = ?', [userId]);
}

// Consent log (append-only): who agreed to what, which notice version, when.
export async function recordConsent(userId, kind, version, meta = null) {
  await run('INSERT INTO consents (id, user_id, kind, version, meta) VALUES (?, ?, ?, ?, ?)', [crypto.randomUUID(), userId, kind, version, meta ? JSON.stringify(meta) : null]);
}

export async function getConsents(userId) {
  return all('SELECT kind, version, meta, created_at FROM consents WHERE user_id = ? ORDER BY created_at', [userId]);
}

// Total registered accounts — diagnostic for the ephemeral-disk wipe issue.
export async function countUsers() {
  const row = await get('SELECT COUNT(*) AS n FROM users');
  return row ? Number(row.n) : 0;
}

export async function updateUserOTP(email, otpCode, expiresAt, purpose) {
  // Store otp_last_sent_at as an ISO-8601 string so the resend-cooldown math
  // is unambiguous in both drivers (SQLite has no native timezone type).
  await run(
    'UPDATE users SET otp_code = ?, otp_expires_at = ?, otp_purpose = ?, otp_last_sent_at = ?, otp_attempts = 0 WHERE email = ?',
    [otpCode, expiresAt, purpose, new Date().toISOString(), email]
  );
}

// Atomically spends one guess. Returns false when the attempt budget is gone.
// Increment-and-check in ONE statement (before comparing the code) means
// parallel requests can't each read "4 attempts used" and all get a try.
export async function claimOtpAttempt(email, max) {
  const changes = await run(
    'UPDATE users SET otp_attempts = COALESCE(otp_attempts, 0) + 1 WHERE email = ? AND COALESCE(otp_attempts, 0) < ?',
    [email, max]
  );
  return changes > 0;
}

export async function incrementOtpAttempts(email) {
  await run(
    'UPDATE users SET otp_attempts = COALESCE(otp_attempts, 0) + 1 WHERE email = ?',
    [email]
  );
  const row = await get('SELECT otp_attempts FROM users WHERE email = ?', [email]);
  return row ? row.otp_attempts : 0;
}

export async function clearUserOTP(email) {
  await run(
    'UPDATE users SET otp_code = NULL, otp_expires_at = NULL, otp_purpose = NULL, otp_attempts = 0 WHERE email = ?',
    [email]
  );
}

// Marks an account as email-verified and consumes any pending OTP.
export async function setUserEmailVerified(email) {
  const changes = await run(
    'UPDATE users SET email_verified = 1, otp_code = NULL, otp_expires_at = NULL, otp_purpose = NULL, otp_attempts = 0 WHERE email = ?',
    [email]
  );
  return changes > 0;
}

export async function updateUserPassword(email, newPasswordHash) {
  await run('UPDATE users SET password = ? WHERE email = ?', [newPasswordHash, email]);
}

export async function resetUserPassword(email, newPasswordHash) {
  await run(
    'UPDATE users SET password = ?, otp_code = NULL, otp_expires_at = NULL, otp_purpose = NULL, otp_attempts = 0 WHERE email = ?',
    [newPasswordHash, email]
  );
}

// --- Assessment results -----------------------------------------------------

export async function insertResult(id, encryptedAnswers, iv, userId = null, testId = null) {
  await run(
    'INSERT INTO assessment_results (id, encrypted_answers, iv, user_id, test_id) VALUES (?, ?, ?, ?, ?)',
    [id, encryptedAnswers, iv, userId, testId]
  );
  return id;
}

// --- Orders (payment status lives server-side, never trusted from the client) ---

export async function createOrder(orderId, serviceId, amount, userId = null) {
  await run(
    'INSERT INTO orders (order_id, service_id, amount, user_id) VALUES (?, ?, ?, ?)',
    [orderId, serviceId, amount, userId]
  );
  return orderId;
}

export async function getOrder(orderId) {
  return get('SELECT * FROM orders WHERE order_id = ?', [orderId]);
}

// Links our order to the payment gateway's order (Razorpay order_…), once.
export async function setOrderGatewayId(orderId, gatewayOrderId) {
  const changes = await run(
    'UPDATE orders SET gateway_order_id = ? WHERE order_id = ? AND gateway_order_id IS NULL',
    [gatewayOrderId, orderId]
  );
  return changes > 0;
}

export async function getOrderByGatewayId(gatewayOrderId) {
  return get('SELECT * FROM orders WHERE gateway_order_id = ?', [gatewayOrderId]);
}

// Only CREATED → PAID. Re-verifying an already consumed (USED) order must not
// flip it back to PAID, or one payment could confirm unlimited bookings.
export async function markOrderPaid(orderId) {
  const changes = await run(
    "UPDATE orders SET status = 'PAID', updated_at = CURRENT_TIMESTAMP WHERE order_id = ? AND status = 'CREATED'",
    [orderId]
  );
  return changes > 0;
}

export async function markOrderUsed(orderId) {
  // Only a PAID order can be consumed, and only once
  const changes = await run(
    "UPDATE orders SET status = 'USED', updated_at = CURRENT_TIMESTAMP WHERE order_id = ? AND status = 'PAID'",
    [orderId]
  );
  return changes > 0;
}

// Undo a markOrderUsed claim when the work it guarded (e.g. sending the
// booking emails) failed, so the customer can retry with the same payment.
export async function releaseOrder(orderId) {
  const changes = await run(
    "UPDATE orders SET status = 'PAID', updated_at = CURRENT_TIMESTAMP WHERE order_id = ? AND status = 'USED'",
    [orderId]
  );
  return changes > 0;
}

// Dismisses a paid session that has no booking. CANCELLED cannot be paid or used
// again and holds no time. It does not refund anything.
export async function cancelOrder(orderId) {
  const changes = await run(
    `UPDATE orders SET status = 'CANCELLED', updated_at = CURRENT_TIMESTAMP
     WHERE order_id = ? AND service_id LIKE 'session%' AND status IN ('PAID', 'USED')
       AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.order_id = orders.order_id)`,
    [orderId]
  );
  return changes > 0;
}

// Session booking saved before payment (encrypted); null clears it once sent.
export async function setOrderBooking(orderId, booking, iv) {
  await run('UPDATE orders SET booking = ?, booking_iv = ? WHERE order_id = ?', [booking, iv, orderId]);
}

export async function getUnsentBookingOrderIds() {
  const rows = await all("SELECT order_id FROM orders WHERE status = 'PAID' AND booking IS NOT NULL");
  return rows.map((r) => r.order_id);
}

// Checkouts still unconfirmed: the gateway may know they were paid
export async function getUnconfirmedBookingOrders() {
  return all("SELECT * FROM orders WHERE status = 'CREATED' AND booking IS NOT NULL AND gateway_order_id IS NOT NULL");
}

// Intake still waiting on an order, a year after its session
export async function purgeOldOrderBookings(cutoffDate) {
  return run('UPDATE orders SET booking = NULL, booking_iv = NULL WHERE booking IS NOT NULL AND slot_date < ?', [cutoffDate]);
}

// Intake of checkouts that were never paid must not linger
export async function purgeUnpaidBookings(cutoffIso) {
  return run("UPDATE orders SET booking = NULL, booking_iv = NULL WHERE status = 'CREATED' AND booking IS NOT NULL AND created_at < ?", [cutoffIso]);
}

export async function linkOrderToResult(orderId, resultId) {
  // Single-use: only claim an order not already linked to another result
  const claimed = await run(
    'UPDATE orders SET result_id = ?, updated_at = CURRENT_TIMESTAMP WHERE order_id = ? AND result_id IS NULL',
    [resultId, orderId]
  );
  if (claimed === 0) return false;
  await run(
    'UPDATE assessment_results SET order_id = ? WHERE id = ?',
    [orderId, resultId]
  );
  return true;
}

export async function saveResultRegistration(resultId, encryptedRegistration, iv) {
  const changes = await run(
    'UPDATE assessment_results SET registration = ?, registration_iv = ? WHERE id = ?',
    [encryptedRegistration, iv, resultId]
  );
  return changes > 0;
}

export async function getResultFull(id) {
  return get(
    'SELECT encrypted_answers, iv, user_id, test_id, order_id, registration, registration_iv, emailed_at FROM assessment_results WHERE id = ?',
    [id]
  );
}

export async function markResultEmailed(resultId) {
  const changes = await run(
    'UPDATE assessment_results SET emailed_at = CURRENT_TIMESTAMP WHERE id = ?',
    [resultId]
  );
  return changes > 0;
}

// --- Slots and settings --------------------------------------------------------

export async function setOrderSlot(orderId, date, time, holder, heldUntil) {
  await run('UPDATE orders SET slot_date = ?, slot_time = ?, slot_holder = ?, slot_held_until = ? WHERE order_id = ?', [date, time, holder, heldUntil, orderId]);
}

// Booked, paid for, or held by someone else who is paying right now
export async function getTakenTimes(date, now, holder) {
  const rows = await all(
    `SELECT appointment_time AS t FROM bookings WHERE appointment_date = ?
     UNION SELECT slot_time AS t FROM orders WHERE slot_date = ?
       AND (status IN ('PAID', 'USED') OR (status = 'CREATED' AND slot_held_until > ? AND COALESCE(slot_holder, '') <> ?))`,
    [date, date, now, holder || '-']
  );
  return rows.map((r) => r.t);
}

export async function getSetting(key) {
  return (await get('SELECT value FROM settings WHERE key = ?', [key]))?.value ?? null;
}

export async function setSetting(key, value) {
  await run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', [key, value]);
}

// --- Bookings (durable record — the confirmation emails alone are not one) ---

export async function createBooking(b) {
  await run(
    'INSERT INTO bookings (id, order_id, name, email, service_name, session_mode, appointment_date, appointment_time, meet_link, is_free, details, details_iv) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [b.id, b.orderId, b.name, b.email, b.serviceName, b.sessionMode, b.date, b.time, b.meetLink, b.isFree ? 1 : 0, b.details ?? null, b.detailsIv ?? null]
  );
  return b.id;
}

export async function listBookings() {
  return all('SELECT id, order_id, name, email, session_mode, appointment_date, appointment_time, is_free FROM bookings ORDER BY appointment_date DESC, appointment_time');
}

export async function getBooking(id) {
  return get('SELECT * FROM bookings WHERE id = ?', [id]);
}

// Intake of sessions before cutoffDate ('YYYY-MM-DD') is deleted; the rest of the record stays
export async function purgeOldBookingDetails(cutoffDate) {
  return run('UPDATE bookings SET details = NULL, details_iv = NULL WHERE details IS NOT NULL AND appointment_date < ?', [cutoffDate]);
}

export async function listSessionOrdersWithoutEmails() {
  return all(
    `SELECT order_id, amount, created_at, booking, booking_iv FROM orders o WHERE service_id LIKE 'session%'
       AND (status = 'PAID' OR (status = 'USED' AND booking IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.order_id = o.order_id)))
     ORDER BY created_at DESC`
  );
}

export async function listOrders() {
  return all('SELECT order_id, service_id, amount, status, created_at FROM orders ORDER BY created_at DESC, order_id LIMIT 500');
}

export async function getBookingsByOrder(orderId) {
  return all('SELECT * FROM bookings WHERE order_id = ?', [orderId]);
}

// Initialize DB on module load
ready().catch((err) => console.error('Database initialization failed:', err.message));
