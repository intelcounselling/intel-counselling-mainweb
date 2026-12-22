// Dismissing or re-checking a payment that never got its confirmation.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

process.env.ENCRYPTION_KEY = 'test-encryption-key';
process.env.RAZORPAY_KEY_ID = 'rzp_test_key';
process.env.RAZORPAY_KEY_SECRET = 'test-razorpay-secret';
process.env.BREVO_API_KEY = 'test';
delete process.env.DATABASE_URL;
delete process.env.CLIENT_DATABASE_URL;
const TMP_DB = path.join(os.tmpdir(), `intel-cancel-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`);
process.env.SQLITE_PATH = TMP_DB;

const express = (await import('express')).default;
const db = await import('../src/db.js');
const { createAdminRouter } = await import('../src/routes/admin.js');

const realFetch = globalThis.fetch;
let items = [], server, base;
before(async () => {
  globalThis.fetch = async (url, opts) => (String(url).includes('api.razorpay.com')
    ? new Response(JSON.stringify({ items }), { headers: { 'Content-Type': 'application/json' } })
    : realFetch(url, opts));
  const app = express();
  app.use(express.json());
  app.use('/api/admin', createAdminRouter([(req, res, next) => next()], { log: [] }));
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}/api/admin`;
});
after(async () => {
  globalThis.fetch = realFetch;
  await new Promise((r) => server.close(r));
  for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(TMP_DB + s); } catch {} }
});

const post = async (p) => {
  const res = await realFetch(base + p, { method: 'POST' });
  return { status: res.status, data: await res.json() };
};
const unsentIds = async () => (await (await realFetch(base + '/bookings')).json()).unsent.map((u) => u.orderId);
async function order({ paid = true } = {}) {
  const id = 'ORDER_' + crypto.randomBytes(8).toString('hex');
  await db.createOrder(id, 'session_online', 1600);
  await db.setOrderGatewayId(id, 'order_' + id);
  await db.setOrderSlot(id, '2030-06-03', '10:30 AM', 'holder', Date.now());
  if (paid) await db.markOrderPaid(id);
  return id;
}

test('cancelling removes a paid order from the list, frees its time and sticks', async () => {
  const id = await order();
  assert.equal((await post(`/unsent/${id}/cancel`)).status, 200);
  assert.equal((await db.getOrder(id)).status, 'CANCELLED');
  assert.ok(!(await unsentIds()).includes(id));
  assert.deepEqual(await db.getTakenTimes('2030-06-03', Date.now(), 'someone'), []);
  assert.equal(await db.markOrderPaid(id), false); // a late webhook cannot revive it
  assert.equal(await db.markOrderUsed(id), false);
});

test('a confirmed booking or an unpaid order cannot be cancelled', async () => {
  const booked = await order();
  await db.markOrderUsed(booked);
  await db.createBooking({ id: 'b', orderId: booked, name: 'A', email: 'a@example.com', date: '2030-07-01', time: '09:00 AM' });
  assert.equal((await post(`/unsent/${booked}/cancel`)).status, 409);
  assert.equal((await db.getOrder(booked)).status, 'USED');
  assert.equal((await post(`/unsent/${await order({ paid: false })}/cancel`)).status, 409);
});

test('rechecking reports what Razorpay says now', async () => {
  const id = await order();
  items = [{ status: 'failed' }, { status: 'refunded' }];
  assert.deepEqual((await post(`/payments/${id}/check`)).data, { status: 'PAID', razorpay: 'refunded' });
  items = [{ status: 'captured' }];
  assert.equal((await post(`/payments/${id}/check`)).data.razorpay, 'captured');
  items = [];
  assert.equal((await post(`/payments/${id}/check`)).data.razorpay, null);
});
