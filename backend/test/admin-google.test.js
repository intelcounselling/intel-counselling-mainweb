// Admin sign-in: one Google account, and nothing else opens client records.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';

process.env.JWT_ACCESS_SECRET = 'test-access-secret';
process.env.GOOGLE_CLIENT_ID = 'client-id';
delete process.env.ADMIN_LOGIN_EMAIL;
delete process.env.DATABASE_URL;
delete process.env.CLIENT_DATABASE_URL;
const TMP_DB = path.join(os.tmpdir(), `intel-glogin-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`);
process.env.SQLITE_PATH = TMP_DB;

const require = createRequire(import.meta.url);
const jwt = require('jsonwebtoken');
const express = (await import('express')).default;
const { createAdminRouter, adminOnly } = await import('../src/routes/admin.js');
const { verifyToken } = require('../src/mindbridge/middleware/auth.middleware.js');

// stands in for Google: the "credential" says what Google would have vouched for
const verify = async (credential) => {
  if (credential === 'forged') throw new Error('bad signature');
  const [email, verified] = credential.split('|');
  return { email, email_verified: verified !== 'unverified' };
};

let server, base;
before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/admin', createAdminRouter([adminOnly], { verify, log: [] }));
  app.get('/school', verifyToken, (req, res) => res.json({}));
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((r) => server.close(r));
  for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(TMP_DB + s); } catch {} }
});

const login = async (credential) => {
  const res = await fetch(base + '/api/admin/google-login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ credential }) });
  return { status: res.status, data: await res.json() };
};
const read = async (token, url = '/api/admin/availability') =>
  (await fetch(base + url, { headers: token ? { Authorization: `Bearer ${token}` } : {} })).status;

test('the owner Google account signs in and can read', async () => {
  const { status, data } = await login('IntelCounselling@gmail.com');
  assert.equal(status, 200);
  assert.equal(await read(data.token), 200);
  const { exp, iat } = jwt.decode(data.token);
  assert.equal(exp - iat, 8 * 60 * 60);
});

test('any other account, an unverified address or a forged credential is refused', async () => {
  assert.equal((await login('someone@gmail.com')).status, 403);
  assert.equal((await login('intelcounselling@gmail.com|unverified')).status, 401);
  assert.equal((await login('forged')).status, 401);
  assert.equal((await login(undefined)).status, 400);
});

test('no other kind of token opens the admin API', async () => {
  const sign = (claims, secret = process.env.JWT_ACCESS_SECRET) => jwt.sign(claims, secret);
  assert.equal(await read(null), 401);
  assert.equal(await read(sign({ userId: 'u1', role: 'SUPER_ADMIN' })), 401); // school portal password sign-in
  assert.equal(await read(sign({ purpose: 'admin-mfa', userId: 'u1' })), 401);
  assert.equal(await read(sign({ purpose: 'admin-google', email: 'someone@gmail.com' })), 401);
  assert.equal(await read(sign({ purpose: 'admin-google', email: 'intelcounselling@gmail.com' }, 'other-secret')), 401);
});

test('an admin token is not a school portal sign-in', async () => {
  const { data } = await login('intelcounselling@gmail.com');
  assert.equal(await read(data.token, '/school'), 401);
});

test('without a Google client id, sign-in says it is not set up', async () => {
  delete process.env.GOOGLE_CLIENT_ID;
  assert.equal((await login('intelcounselling@gmail.com')).status, 503);
  process.env.GOOGLE_CLIENT_ID = 'client-id';
});
