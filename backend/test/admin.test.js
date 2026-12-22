// Admin API: access control, bookings, resending, payments, availability.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';

process.env.ENCRYPTION_KEY = 'test-encryption-key';
process.env.RAZORPAY_KEY_ID = 'rzp_test_key';
process.env.RAZORPAY_KEY_SECRET = 'test-razorpay-secret';
process.env.BREVO_API_KEY = 'test';
delete process.env.DATABASE_URL;
delete process.env.CLIENT_DATABASE_URL;
const TMP_DB = path.join(os.tmpdir(), `intel-admin-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`);
process.env.SQLITE_PATH = TMP_DB;

const express = (await import('express')).default;
const db = await import('../src/db.js');
const { encrypt } = await import('../src/encryption.js');
const { createAdminRouter } = await import('../src/routes/admin.js');
const apiRouter = (await import('../src/routes/api.js')).default;
const { verifyToken, requireRole } = createRequire(import.meta.url)('../src/mindbridge/middleware/auth.middleware.js');

const as = (role) => (req, res, next) => { req.user = { id: 'u1', role }; next(); };
let server, base;
let mails = [];
let paidAtGateway = false;
const realFetch = globalThis.fetch;

before(async () => {
  globalThis.fetch = (url, opts = {}) => {
    const u = String(url);
    const json = (body, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));
    if (u.includes('api.brevo.com')) { mails.push(JSON.parse(opts.body)); return json({}, 201); }
    if (u.includes('api.razorpay.com')) return json({ items: paidAtGateway ? [{ id: 'pay_a', order_id: 'order_A1', amount: 160000, currency: 'INR', status: 'captured' }] : [] });
    return realFetch(url, opts);
  };
  const app = express();
  app.use(express.json());
  app.use('/api/admin', createAdminRouter([as('SUPER_ADMIN'), requireRole('SUPER_ADMIN')]));
  app.use('/no-token', createAdminRouter([verifyToken, requireRole('SUPER_ADMIN')]));
  app.use('/school-admin', createAdminRouter([as('SCHOOL_ADMIN'), requireRole('SUPER_ADMIN')]));
  app.use('/api', apiRouter);
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
  await db.countUsers();
  const kept = encrypt(JSON.stringify({
    toName: 'Asha', customerEmail: 'asha@example.com', sessionMode: 'Online (Virtual)', appointmentDate: '2030-03-04',
    appointmentTime: '09:00 AM', serviceName: 'Stress', fullDetails: { name: 'Asha', briefDetails: 'private words' },
  }));
  await db.createBooking({ id: 'bk1', orderId: 'o1', name: 'Asha', email: 'asha@example.com', serviceName: 'Stress', sessionMode: 'online', date: '2030-03-04', time: '09:00 AM', meetLink: 'https://meet.google.com/abc', details: kept.encrypted, detailsIv: kept.iv });
  await db.createBooking({ id: 'bk2', orderId: 'o2', name: 'Ravi', email: 'ravi@example.com', sessionMode: 'inperson', date: '2030-03-04', time: '09:00 AM' });
});

after(async () => {
  globalThis.fetch = realFetch;
  await new Promise((r) => server.close(r));
  for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(TMP_DB + s); } catch {} }
});

const call = async (method, p, body) => {
  const res = await realFetch(base + p, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  return { status: res.status, data: await res.json().catch(() => null) };
};

test('no token is refused 401; a non-super-admin is refused 403', async () => {
  assert.equal((await call('GET', '/no-token/bookings')).status, 401);
  assert.equal((await call('GET', '/school-admin/bookings')).status, 403);
});

test('list and detail return the booking with decrypted intake', async () => {
  const list = await call('GET', '/api/admin/bookings');
  assert.equal(list.status, 200);
  assert.ok(list.data.bookings.every((b) => b.clash), 'two bookings share a slot');
  assert.ok(!JSON.stringify(list.data).includes('private words'), 'the list carries no intake');
  const one = await call('GET', '/api/admin/bookings/bk1');
  assert.equal(one.data.details.fullDetails.briefDetails, 'private words');
  assert.equal(one.data.meetLink, 'https://meet.google.com/abc');
  assert.equal((await call('GET', '/api/admin/bookings/bk2')).data.details, null);
  assert.equal((await call('GET', '/api/admin/bookings/nope')).status, 404);
});

test('resend to client sends one email to the client with the same Meet link', async () => {
  mails = [];
  assert.equal((await call('POST', '/api/admin/bookings/bk1/resend', { to: 'client' })).status, 200);
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to[0].email, 'asha@example.com');
  assert.ok(mails[0].htmlContent.includes('https://meet.google.com/abc'));
});

test('resend to admin attaches the intake PDF, and needs the intake', async () => {
  mails = [];
  assert.equal((await call('POST', '/api/admin/bookings/bk1/resend', { to: 'admin' })).status, 200);
  assert.equal(mails[0].to[0].email, 'intelcounselling@gmail.com');
  assert.match(mails[0].attachment[0].name, /Intake_Form\.pdf$/);
  assert.equal((await call('POST', '/api/admin/bookings/bk2/resend', { to: 'admin' })).status, 409);
});

test('check settles a paid order, and a paid order with no emails is listed', async () => {
  const orderId = 'ORDER_' + crypto.randomBytes(8).toString('hex');
  await db.createOrder(orderId, 'session_online', 1600);
  await db.setOrderGatewayId(orderId, 'order_A1');
  assert.equal((await call('POST', `/api/admin/payments/${orderId}/check`)).data.status, 'CREATED');
  paidAtGateway = true;
  assert.equal((await call('POST', `/api/admin/payments/${orderId}/check`)).data.status, 'PAID');
  const { data } = await call('GET', '/api/admin/bookings');
  assert.equal(data.unsent[0].orderId, orderId);
  assert.equal((await call('GET', '/api/admin/payments')).data.orders[0].orderId, orderId);
});

test('send delivers a paid booking left stuck part-way', async () => {
  const orderId = 'ORDER_' + crypto.randomBytes(8).toString('hex');
  await db.createOrder(orderId, 'session_online', 1600);
  const saved = encrypt(JSON.stringify({ toName: 'Stuck', customerEmail: 'stuck@example.com', sessionMode: 'In-Person', appointmentDate: '2030-05-06', appointmentTime: '10:30 AM', orderId }));
  await db.setOrderBooking(orderId, saved.encrypted, saved.iv);
  await db.markOrderPaid(orderId);
  await db.markOrderUsed(orderId); // the server died between claiming and sending
  mails = [];
  assert.equal((await call('POST', `/api/admin/unsent/${orderId}/send`)).data.success, true);
  assert.equal(mails.length, 2);
});

test('saved availability changes what the public route offers', async () => {
  const current = (await call('GET', '/api/admin/availability')).data;
  const put = await call('PUT', '/api/admin/availability', { ...current, blocked: ['2030-04-01'] });
  assert.equal(put.status, 200);
  assert.deepEqual((await call('GET', '/api/availability?date=2030-04-01')).data.times, []);
  assert.equal((await call('PUT', '/api/admin/availability', { days: [9] })).status, 400);
});
