// Regressions from the pre-launch review of the booking and admin changes.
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
process.env.JWT_ACCESS_SECRET = 'test-access-secret';
process.env.BREVO_API_KEY = 'test';
delete process.env.DATABASE_URL;
delete process.env.CLIENT_DATABASE_URL;
const TMP_DB = path.join(os.tmpdir(), `intel-review-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`);
process.env.SQLITE_PATH = TMP_DB;

const require = createRequire(import.meta.url);
const express = (await import('express')).default;
const sqlite3 = require('sqlite3');
const db = await import('../src/db.js');
const { encrypt, decrypt } = await import('../src/encryption.js');
const { holderId } = await import('../src/availability.js');
const { createAdminRouter } = await import('../src/routes/admin.js');
const { deliverBooking, retryUnsentBookings } = await import('../src/api/send-booking-email.js');
const apiRouter = (await import('../src/routes/api.js')).default;
const { verifyToken } = require('../src/mindbridge/middleware/auth.middleware.js');

const realFetch = globalThis.fetch;
let mails, signals, brevo, razorpayItems, server, base, raw;

before(async () => {
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    if (u.includes('api.brevo.com')) {
      const mail = JSON.parse(opts.body);
      const status = await brevo(mail.to[0].email);
      if (status === 201) mails.push(mail);
      return json({}, status);
    }
    if (u.includes('api.razorpay.com')) {
      signals.push(opts.signal);
      return json(opts.method === 'POST' ? { id: 'order_R' + signals.length, amount: 160000, currency: 'INR' } : { items: razorpayItems });
    }
    return realFetch(url, opts);
  };
  const app = express();
  app.use(express.json());
  app.use('/api/admin', createAdminRouter([(req, res, next) => next()]));
  app.get('/guarded', verifyToken, (req, res) => res.json({ ok: true }));
  app.use('/api', apiRouter);
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
  await db.countUsers();
  raw = new sqlite3.Database(TMP_DB);
});

after(async () => {
  globalThis.fetch = realFetch;
  await new Promise((r) => raw.close(r));
  await new Promise((r) => server.close(r));
  for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(TMP_DB + s); } catch {} }
});

const reset = () => { mails = []; signals = []; razorpayItems = []; brevo = async () => 201; };
const sql = (q, p = []) => new Promise((res, rej) => raw.run(q, p, (e) => (e ? rej(e) : res())));
const post = async (p, body) => {
  const res = await realFetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, data: await res.json().catch(() => null) };
};
const intake = (email, date = '2030-06-03') => ({
  toName: 'Asha', customerEmail: email, sessionMode: 'In-Person', appointmentDate: date, appointmentTime: '10:30 AM',
  fullDetails: { name: 'Asha', phone: '9999999999' },
});
async function paidOrder(email, date) {
  const id = 'ORDER_' + crypto.randomBytes(8).toString('hex');
  await db.createOrder(id, 'session_online', 1600);
  const saved = encrypt(JSON.stringify({ ...intake(email, date), orderId: id }));
  await db.setOrderBooking(id, saved.encrypted, saved.iv);
  await db.setOrderSlot(id, date, '10:30 AM', holderId(email), Date.now());
  await db.markOrderPaid(id);
  return id;
}

test('the token issued before the emailed code is not a sign-in', async () => {
  const jwt = require('jsonwebtoken');
  const mfaToken = jwt.sign({ userId: 'u1', purpose: 'admin-mfa' }, process.env.JWT_ACCESS_SECRET);
  const res = await realFetch(base + '/guarded', { headers: { Authorization: `Bearer ${mfaToken}` } });
  assert.equal(res.status, 401);
});

test('a booking that fails to save keeps its details, and recovery sends nothing twice', async () => {
  reset();
  const id = await paidOrder('save@example.com', '2030-06-04');
  await sql("CREATE TRIGGER block_bookings BEFORE INSERT ON bookings BEGIN SELECT RAISE(ABORT, 'down'); END");
  await deliverBooking(id);
  await sql('DROP TRIGGER block_bookings');
  assert.ok((await db.getOrder(id)).booking, 'details are still there');
  assert.equal((await post(`/api/admin/unsent/${id}/send`, {})).data.success, true);
  assert.equal((await db.getBookingsByOrder(id)).length, 1);
  assert.equal(mails.length, 2);
});

test('a rejected client address still reaches the owner and records the booking', async () => {
  reset();
  brevo = async (to) => (to === 'bad@example.com' ? 400 : 201);
  const id = await paidOrder('bad@example.com', '2030-06-05');
  await deliverBooking(id);
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to[0].email, 'intelcounselling@gmail.com');
  assert.match(mails[0].subject, /CLIENT EMAIL FAILED/);
  assert.equal((await db.getBookingsByOrder(id)).length, 1);
});

test('an address without a domain ending is refused before payment', async () => {
  reset();
  const res = await post('/api/create-payment-order', { serviceId: 'session_online', booking: intake('asha@gmail', '2030-06-06') });
  assert.equal(res.status, 400);
  assert.equal(signals.length, 0);
});

test('the unsent list says who paid', async () => {
  reset();
  const id = await paidOrder('who@example.com', '2030-06-07');
  const res = await (await realFetch(base + '/api/admin/bookings')).json();
  const row = res.unsent.find((u) => u.orderId === id);
  assert.deepEqual([row.name, row.email, row.phone, row.date, row.time], ['Asha', 'who@example.com', '9999999999', '2030-06-07', '10:30 AM']);
  await db.setOrderBooking(id, null, null);
});

test('pressing send while a send is running does not free the payment', async () => {
  reset();
  let release;
  const gate = new Promise((r) => { release = r; });
  brevo = async () => { await gate; return 201; };
  const id = await paidOrder('busy@example.com', '2030-06-10');
  const first = deliverBooking(id);
  await new Promise((r) => setTimeout(r, 50));
  const second = post(`/api/admin/unsent/${id}/send`, {});
  await new Promise((r) => setTimeout(r, 50));
  release();
  await Promise.all([first, second]);
  assert.equal((await db.getOrder(id)).status, 'USED');
  assert.equal((await db.getBookingsByOrder(id)).length, 1);
});

test('erasing an account clears intake whatever the letter case, on orders too', async () => {
  reset();
  const unsent = await paidOrder('Mia@Example.com', '2030-06-11');
  const kept = encrypt('{}');
  await db.createBooking({ id: 'mia', orderId: 'x', name: 'Mia', email: 'Mia@Example.com', date: '2030-06-12', time: '09:00 AM', details: kept.encrypted, detailsIv: kept.iv });
  await db.eraseUser('nobody', 'mia@example.com');
  assert.equal((await db.getBooking('mia')).details, null);
  assert.equal((await db.getBooking('mia')).email, 'deleted');
  assert.equal((await db.getOrder(unsent)).booking, null);
});

test('intake stuck on an order is deleted a year after the session', async () => {
  reset();
  const id = await paidOrder('old@example.com', '2020-01-01');
  brevo = async () => 500;
  await retryUnsentBookings();
  assert.equal((await db.getOrder(id)).booking, null);
});

test('a week-old unpaid checkout is checked with Razorpay before it is cleared', async () => {
  reset();
  const id = 'ORDER_' + crypto.randomBytes(8).toString('hex');
  await db.createOrder(id, 'session_online', 1600);
  await db.setOrderGatewayId(id, 'order_late');
  const saved = encrypt(JSON.stringify({ ...intake('late@example.com', '2030-06-13'), orderId: id }));
  await db.setOrderBooking(id, saved.encrypted, saved.iv);
  await sql("UPDATE orders SET created_at = '2020-01-01 00:00:00' WHERE order_id = ?", [id]);
  razorpayItems = [{ id: 'pay_late', order_id: 'order_late', amount: 160000, currency: 'INR', status: 'captured' }];
  await retryUnsentBookings();
  assert.equal((await db.getBookingsByOrder(id)).length, 1);
});

test('a Razorpay call cannot hang forever', async () => {
  reset();
  await post('/api/create-payment-order', { serviceId: 'session_online', booking: intake('time@example.com', '2030-06-14') });
  assert.ok(signals[0] instanceof AbortSignal);
});

test('a visitor cannot choose whose report gets attached', async () => {
  reset();
  const orderId = 'ORDER_' + crypto.randomBytes(8).toString('hex');
  await db.createOrder(orderId, 'career_assessment_plus', 4999);
  await db.markOrderPaid(orderId);
  await db.insertResult('res1', 'x', 'x', null, 'career');
  await db.linkOrderToResult(orderId, 'res1');
  const res = await post('/api/send-booking-email', { ...intake('free@example.com', '2030-06-17'), isFree: true, freeResultId: 'res1', _bookerId: 'someone-else' });
  assert.equal(res.status, 200);
  const [row] = await db.getBookingsByOrder(orderId);
  assert.ok(!('_bookerId' in JSON.parse(decrypt(row.details, row.details_iv))));
});

test('every admin read is written to the access log', () => {
  const { SENSITIVE_READ } = require('../src/mindbridge/middleware/audit.middleware.js');
  for (const p of ['/api/admin/bookings', '/api/admin/bookings/1', '/api/admin/payments', '/api/admin/availability']) {
    assert.ok(SENSITIVE_READ.test(p), p);
  }
});
