// Client data in its own database. Needs a local Postgres:
//   TEST_PG_URL=postgresql://postgres@localhost:5432/postgres node --test test/split.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import pg from 'pg';

const ADMIN = process.env.TEST_PG_URL;
const names = ['split_old', 'split_new'].map((n) => `${n}_${process.pid}`);
const url = (name) => Object.assign(new URL(ADMIN), { pathname: `/${name}` }).href;

// db.js reads its address once, so each use runs in a fresh process
const run = (env, code) => execFileSync(process.execPath, ['--input-type=module', '-e', code], {
  env: { ...process.env, DATABASE_URL: '', CLIENT_DATABASE_URL: '', ...env }, encoding: 'utf8', stdio: 'pipe',
});
const query = async (name, sql) => {
  const client = new pg.Client({ connectionString: url(name) });
  await client.connect();
  try { return (await client.query(sql)).rows; } finally { await client.end(); }
};
const admin = async (sql) => {
  const client = new pg.Client({ connectionString: ADMIN });
  await client.connect();
  try { await client.query(sql); } finally { await client.end(); }
};

const skip = ADMIN ? false : 'set TEST_PG_URL to run';
before(async () => { if (!skip) for (const n of names) await admin(`CREATE DATABASE ${n}`); });
after(async () => { if (!skip) for (const n of names) await admin(`DROP DATABASE ${n} WITH (FORCE)`); });

const SEED = `const db = await import('./src/db.js');
await db.createOrder('ORDER_1', 'session_online', 1600);
await db.setOrderBooking('ORDER_1', 'cipher', 'iv');
await db.setOrderSlot('ORDER_1', '2030-06-03', '10:30 AM', 'holder', 1893456000000);
await db.createBooking({ id: 'b1', orderId: 'ORDER_1', name: 'Asha', email: 'a@example.com', date: '2030-06-03', time: '10:30 AM' });
await db.setSetting('availability', '{"days":[1]}');
process.exit(0);`;
const COPY = `const { copyClientData } = await import('./scripts/copy-client-data.js');
console.log(JSON.stringify(await copyClientData(process.env.FROM, process.env.TO))); process.exit(0);`;
const copy = () => run({ FROM: url(names[0]), TO: url(names[1]), CLIENT_DATABASE_URL: url(names[1]) }, COPY);

test('the client store uses CLIENT_DATABASE_URL when set, leaving the school database alone', { skip }, async () => {
  run({ DATABASE_URL: url(names[1]), CLIENT_DATABASE_URL: url(names[0]) }, SEED);
  assert.equal((await query(names[0], 'SELECT * FROM orders')).length, 1);
  assert.deepEqual(await query(names[1], "SELECT tablename FROM pg_tables WHERE schemaname = 'public'"), []);
});

test('copying moves every row exactly, then refuses to run over existing data', { skip }, async () => {
  const counts = JSON.parse(copy().trim().split('\n').at(-1));
  assert.deepEqual(counts, { users: 0, assessment_results: 0, orders: 1, consents: 0, settings: 1, bookings: 1 });
  for (const table of ['orders', 'bookings', 'settings']) {
    const sql = `SELECT row_to_json(t)::jsonb AS r FROM ${table} t`;
    assert.deepEqual(await query(names[1], sql), await query(names[0], sql), table);
  }
  assert.throws(copy, /already has data/);
});

test('times stored without a zone (as Prisma creates them) do not shift', { skip }, async () => {
  for (const n of names) await admin(`DROP DATABASE ${n} WITH (FORCE)`);
  for (const n of names) await admin(`CREATE DATABASE ${n}`);
  await admin(`ALTER DATABASE ${names[1]} SET timezone = 'Asia/Kolkata'`);
  run({ CLIENT_DATABASE_URL: url(names[0]) }, SEED);
  await query(names[0], 'ALTER TABLE orders ALTER COLUMN created_at TYPE TIMESTAMP(3)');
  await query(names[0], "UPDATE orders SET created_at = '2026-01-01 10:00:00'");
  copy();
  const [{ t }] = await query(names[1], "SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS t FROM orders");
  assert.equal(t, '2026-01-01 10:00');
});
