// Regressions for the security review: account takeover, leaked hashes, school isolation.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';

Object.assign(process.env, {
  ENCRYPTION_KEY: 'test-encryption-key', AUTH_TOKEN_SECRET: 'test-token-secret',
  JWT_ACCESS_SECRET: 'test-access', JWT_REFRESH_SECRET: 'test-refresh', BREVO_API_KEY: 'test',
});
delete process.env.DATABASE_URL;
delete process.env.CLIENT_DATABASE_URL;
const TMP_DB = path.join(os.tmpdir(), `intel-sec-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`);
process.env.SQLITE_PATH = TMP_DB;

const require = createRequire(import.meta.url);
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const stub = (file, exports) => {
  const id = require.resolve(file);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};

// The portal database and Firebase, as small stand-ins that record what they were asked
const SCHOOL = '11111111-1111-4111-8111-111111111111';
const people = {
  boss: { id: 'boss', email: 'boss@example.com', role: 'SUPER_ADMIN' },
  head: { id: 'head', email: 'head@example.com', role: 'SCHOOL_ADMIN', schoolId: SCHOOL },
  kid: { id: 'kid', email: 'kid@example.com', role: 'STUDENT', schoolId: SCHOOL },
  other: { id: 'other', email: 'other@example.com', role: 'STUDENT', schoolId: 'another-school' },
};
for (const p of Object.values(people)) {
  Object.assign(p, { firstName: 'A', lastName: 'B', isActive: true, mustResetPassword: false, passwordHash: 'HASH', otpCode: 'OTPHASH' });
}
const calls = [];
const model = (name, methods = {}) => new Proxy(methods, {
  get: (t, op) => async (args) => {
    calls.push({ name, op, args });
    if (t[op]) return t[op](args);
    return op === 'count' ? 0 : op === 'findMany' ? [] : {};
  },
});
const findPerson = ({ where }) => Object.values(people).find((p) =>
  (where.id === undefined || p.id === where.id) && (where.email === undefined || p.email === where.email) &&
  (where.schoolId === undefined || p.schoolId === where.schoolId)) || null;
const models = {
  user: model('user', { findUnique: findPerson, findFirst: findPerson, update: ({ where }) => findPerson({ where }) }),
};
stub('../src/mindbridge/prisma.js', new Proxy({}, { get: (t, name) => (models[name] ||= model(name)) }));
const firebase = {};
stub('../src/mindbridge/config/firebaseAdmin.js', {
  initialized: true,
  admin: { auth: () => ({ verifyIdToken: async (t) => { if (!firebase[t]) throw new Error('not firebase'); return firebase[t]; } }) },
});

const express = (await import('express')).default;
const db = await import('../src/db.js');
const { hashOtp, OTP_PURPOSE, sendOtpEmail } = await import('../src/otp.js');
const { default: apiRouter } = await import('../src/routes/api.js');

const realFetch = globalThis.fetch;
let server, base, mail;
before(async () => {
  globalThis.fetch = async (url, opts) => {
    if (!String(url).includes('api.brevo.com')) return realFetch(url, opts);
    mail = JSON.parse(opts.body);
    return new Response('{}', { status: 201 });
  };
  const app = express();
  app.set('trust proxy', 1); // as in server.js
  app.use(express.json());
  app.use('/api', apiRouter);
  app.use('/api/portal', require('../src/mindbridge/app.js'));
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}/api`;
});
after(async () => {
  globalThis.fetch = realFetch;
  await new Promise((r) => server.close(r));
  for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(TMP_DB + s); } catch {} }
});

const call = async (method, url, body, token, ip = '192.0.2.1') => {
  const res = await realFetch(base + url, {
    method, body: body && JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip, ...(token && { Authorization: `Bearer ${token}` }) },
  });
  return { status: res.status, text: await res.text() };
};
const as = (id) => jwt.sign({ userId: id }, process.env.JWT_ACCESS_SECRET);
const portal = (method, url, who, body) => call(method, '/portal/api' + url, body, who);

test('knowing the email of a verified account does not sign you in', async () => {
  await db.createVerifiedUser('v1', 'Victim', 'victim@example.com', '!google');
  const res = await call('POST', '/verify-email', { email: 'victim@example.com', otp: '000000' });
  assert.equal(res.status, 409);
  assert.ok(!res.text.includes('token'));
});

test('one account cannot be guessed at from many addresses', async () => {
  const guess = async (email, ip) => (await call('POST', '/login', { email, password: 'wrong-guess' }, null, ip)).status;
  for (let i = 0; i < 30; i++) assert.notEqual(await guess('target@example.com', `198.51.100.${i}`), 429);
  assert.equal(await guess('target@example.com', '203.0.113.1'), 429);
  assert.notEqual(await guess('someone@example.com', '203.0.113.1'), 429);
});

test('a name cannot put HTML in our emails', async () => {
  await sendOtpEmail({ to: 'x@example.com', name: '<a/href=//evil.example>Click</a>', childName: '<img src=x>', otp: '1', purpose: OTP_PURPOSE.GUARDIAN_CONSENT });
  assert.ok(!/<a\/href|<img src=x/.test(mail.htmlContent));
});

test('portal responses never carry password or code hashes', async () => {
  const res = await portal('GET', '/student/dashboard', as('kid'));
  assert.equal(res.status, 200);
  assert.match(res.text, /kid@example.com/);
  assert.ok(!/HASH/.test(res.text), res.text);
});

test('Firebase opens the portal only through a verified Google sign-in', async () => {
  const claim = (provider, verified) => ({ email: 'kid@example.com', email_verified: verified, firebase: { sign_in_provider: provider } });
  Object.assign(firebase, { selfmade: claim('password', false), stale: claim('password', true), unproven: claim('google.com', false), google: claim('google.com', true) });
  assert.equal((await portal('GET', '/auth/me', 'selfmade')).status, 401);
  assert.equal((await portal('GET', '/auth/me', 'stale')).status, 401);
  assert.equal((await portal('GET', '/auth/me', 'unproven')).status, 401);
  assert.equal((await portal('GET', '/auth/me', 'google')).status, 200);
});

test('a school admin only reaches their own school', async () => {
  calls.length = 0;
  await portal('GET', '/admin/schools', as('head'));
  assert.equal(calls.find((c) => c.name === 'school' && c.op === 'findMany').args.where?.id, SCHOOL);

  calls.length = 0;
  await portal('GET', '/admin/dashboard', as('head'));
  assert.deepEqual(calls.find((c) => c.name === 'alert' && c.op === 'findMany').args.where, { id: { in: [] } });
  assert.ok(calls.filter((c) => c.name === 'user' && c.op === 'count').every((c) => c.args.where.schoolId === SCHOOL));

  calls.length = 0;
  await portal('GET', '/admin/appointments', as('head'));
  const { include } = calls.find((c) => c.name === 'appointment' && c.op === 'findMany').args;
  assert.deepEqual(include.results.where, { id: { in: [] } });
  assert.deepEqual(include.patient.select.alerts.where.id, { in: [] });

  const body = { slot: '2030-01-01T10:00:00Z', resultIds: ['r1'] };
  assert.equal((await portal('POST', '/admin/appointments', as('head'), { ...body, patientId: 'other' })).status, 404);
  calls.length = 0;
  assert.equal((await portal('POST', '/admin/appointments', as('head'), { ...body, patientId: 'kid' })).status, 201);
  assert.equal(calls.find((c) => c.name === 'appointment' && c.op === 'create').args.data.results, undefined);
});

test('changing a password signs out other sessions, and needs the old one', async () => {
  assert.equal((await portal('POST', '/auth/reset-password', as('kid'), { newPassword: 'brand-new-pass' })).status, 403);
  people.kid.passwordHash = bcrypt.hashSync('current-pass', 4);
  calls.length = 0;
  assert.equal((await portal('PUT', '/auth/change-password', as('kid'), { currentPassword: 'current-pass', newPassword: 'brand-new-pass' })).status, 200);
  assert.ok(calls.some((c) => c.name === 'refreshToken' && c.op === 'deleteMany' && c.args.where.userId === 'kid'));
});

test('with a CA certificate the database server must prove who it is', () => {
  process.env.DATABASE_CA_CERT = 'line1\\nline2';
  const { connectionString, ssl } = db.pgOptions('postgresql://u:p@db.example.com/x?sslmode=require');
  delete process.env.DATABASE_CA_CERT;
  assert.deepEqual(ssl, { ca: 'line1\nline2', rejectUnauthorized: true });
  assert.ok(!connectionString.includes('sslmode'));
});

test('a portal sign-in code cannot be guessed from many addresses', async () => {
  const mfaToken = jwt.sign({ userId: 'boss', purpose: 'admin-mfa' }, process.env.JWT_ACCESS_SECRET);
  const { accountKey } = require('../src/mindbridge/middleware/rateLimit.middleware.js');
  assert.equal(accountKey({ body: { mfaToken } }), 'boss');
  assert.equal(accountKey({ body: { email: ' Kid@Example.com ' } }), 'kid@example.com');
  // neither a decoy email nor a made-up token moves the count somewhere else
  assert.equal(accountKey({ body: { mfaToken, email: 'decoy@example.com' } }), 'boss');
  const forged = jwt.sign({ userId: 'boss', purpose: 'admin-mfa' }, 'not-our-secret');
  assert.equal(accountKey({ body: { mfaToken: forged, email: 'kid@example.com' } }), 'kid@example.com');
});
