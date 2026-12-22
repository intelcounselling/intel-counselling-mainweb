// Slot rules: which date/time can still be booked. Isolated temp SQLite DB.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

delete process.env.DATABASE_URL;
delete process.env.CLIENT_DATABASE_URL;
const TMP_DB = path.join(os.tmpdir(), `intel-slots-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`);
process.env.SQLITE_PATH = TMP_DB;

const db = await import('../src/db.js');
const { getAvailability, saveAvailability, openSlots, holderId } = await import('../src/availability.js');

after(() => {
  for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(TMP_DB + s); } catch {} }
});

const ALL = ['09:00 AM', '10:30 AM', '01:00 PM', '02:30 PM', '04:00 PM'];
const order = async () => {
  const id = 'ORDER_' + crypto.randomBytes(8).toString('hex');
  await db.createOrder(id, 'session_online', 1600);
  return id;
};

test('defaults offer the five times every day', async () => {
  assert.deepEqual(await openSlots('2030-01-07'), ALL);
  assert.deepEqual(await openSlots('2030-01-06'), ALL);
});

test('a blocked date or closed weekday offers nothing', async () => {
  const before = await getAvailability();
  await saveAvailability({ days: [1, 2, 3, 4, 5], times: ['09:00 AM'], blocked: ['2030-01-08'] });
  assert.deepEqual(await openSlots('2030-01-07'), ['09:00 AM']); // Monday
  assert.deepEqual(await openSlots('2030-01-06'), []); // Sunday
  assert.deepEqual(await openSlots('2030-01-08'), []); // blocked
  await saveAvailability(before);
});

test('past dates and times already gone in India are not offered', async () => {
  const now = Date.parse('2030-01-07T11:00:00+05:30');
  assert.deepEqual(await openSlots('2030-01-06', now), []);
  assert.deepEqual(await openSlots('2030-01-07', now), ['01:00 PM', '02:30 PM', '04:00 PM']);
});

test('a booked, paid or held slot is not offered; an expired hold is', async () => {
  const date = '2030-02-04';
  await db.createBooking({ id: 'b1', orderId: 'x', name: 'A', email: 'a@x.in', date, time: '09:00 AM' });
  const paid = await order();
  await db.setOrderSlot(paid, date, '10:30 AM', holderId('b@x.in'), Date.now() - 1000);
  await db.markOrderPaid(paid);
  await db.setOrderSlot(await order(), date, '01:00 PM', holderId('c@x.in'), Date.now() + 60_000);
  await db.setOrderSlot(await order(), date, '02:30 PM', holderId('d@x.in'), Date.now() - 1000);

  assert.deepEqual(await openSlots(date), ['02:30 PM', '04:00 PM']);
  // the holder of a pending hold can take it again
  assert.deepEqual(await openSlots(date, Date.now(), holderId(' C@x.in ')), ['01:00 PM', '02:30 PM', '04:00 PM']);
});

test('saveAvailability rejects bad input', async () => {
  const ok = { days: [1], times: ['09:00 AM'], blocked: [] };
  for (const bad of [{ days: [7] }, { times: ['9am'] }, { blocked: ['2030-02-30'] }, { days: 'mon' }]) {
    await assert.rejects(saveAvailability({ ...ok, ...bad }), Error);
  }
});
