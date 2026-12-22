// /api/admin — the private back-office site. One Google account only.
import express from 'express';
import rateLimit from 'express-rate-limit';
import { OAuth2Client } from 'google-auth-library';
import { createRequire } from 'module';
import {
  listBookings, getBooking, listSessionOrdersWithoutEmails, listOrders, getOrder,
} from '../db.js';
import { decrypt } from '../encryption.js';
import { getAvailability, saveAvailability } from '../availability.js';
import { fetchOrderPayments } from '../razorpay.js';
import { settleRazorpayPayment } from '../api/verify-payment.js';
import { buildBookingEmails, sendBrevo, recoverBooking, cancelBooking } from '../api/send-booking-email.js';

const require = createRequire(import.meta.url);
const jwt = require('jsonwebtoken');

// The portal's access log, loaded on first use: it needs the portal database,
// which the public booking API must not depend on.
const accessLog = (req, res, next) => require('../mindbridge/middleware/audit.middleware.js').auditLog(req, res, next);

// Client records open for one Google account, not for any school portal password.
const PURPOSE = 'admin-google'; // the portal refuses tokens that carry a purpose
const owner = () => (process.env.ADMIN_LOGIN_EMAIL || 'intelcounselling@gmail.com').toLowerCase();

export function adminOnly(req, res, next) {
  try {
    const token = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1];
    const claims = jwt.verify(token, process.env.JWT_ACCESS_SECRET);
    if (claims.purpose !== PURPOSE || claims.email !== owner()) throw new Error('not an admin token');
    req.user = { id: claims.email, role: 'SUPER_ADMIN' };
    next();
  } catch {
    res.status(401).json({ error: 'Please sign in again.' });
  }
}

const googleClient = new OAuth2Client();
const verifyWithGoogle = async (idToken) =>
  (await googleClient.verifyIdToken({ idToken, audience: process.env.GOOGLE_CLIENT_ID })).getPayload();

const summary = (b) => ({
  id: b.id, orderId: b.order_id, name: b.name, email: b.email, date: b.appointment_date,
  time: b.appointment_time, mode: b.session_mode, isFree: !!b.is_free,
});
const detailsOf = (b) => (b.details ? JSON.parse(decrypt(b.details, b.details_iv)) : null);

export function createAdminRouter(guards = [accessLog, adminOnly], { verify = verifyWithGoogle, log = [accessLog] } = {}) {
  const router = express.Router();
  router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

  const limiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 20, message: { error: 'Too many attempts. Try again in a few minutes.' } });
  router.post('/google-login', ...log, limiter, async (req, res) => {
    if (!process.env.GOOGLE_CLIENT_ID) return res.status(503).json({ error: 'Google sign-in is not set up on the server.' });
    const { credential } = req.body || {};
    if (typeof credential !== 'string' || credential.length > 4096) return res.status(400).json({ error: 'Missing Google credential' });
    let payload;
    try {
      payload = await verify(credential);
    } catch {
      return res.status(401).json({ error: 'Google sign-in failed. Please try again.' });
    }
    if (!payload?.email || payload.email_verified !== true) return res.status(401).json({ error: 'Your Google account email is not verified.' });
    const email = payload.email.toLowerCase();
    if (email !== owner()) return res.status(403).json({ error: 'This Google account cannot use the admin site.' });
    req.user = { id: email, role: 'SUPER_ADMIN' };
    res.json({ token: jwt.sign({ purpose: PURPOSE, email }, process.env.JWT_ACCESS_SECRET, { expiresIn: '8h' }) });
  });

  router.use(...guards);

  router.get('/bookings', async (req, res) => {
    const rows = (await listBookings()).map(summary);
    const perSlot = new Map();
    for (const b of rows) perSlot.set(`${b.date} ${b.time}`, (perSlot.get(`${b.date} ${b.time}`) || 0) + 1);
    res.json({
      bookings: rows.map((b) => ({ ...b, clash: perSlot.get(`${b.date} ${b.time}`) > 1 })),
      unsent: (await listSessionOrdersWithoutEmails()).map((o) => {
        const b = o.booking ? JSON.parse(decrypt(o.booking, o.booking_iv)) : {};
        return {
          orderId: o.order_id, amount: o.amount, createdAt: o.created_at, name: b.toName ?? null, email: b.customerEmail ?? null,
          phone: b.fullDetails?.phone ?? null, date: b.appointmentDate ?? null, time: b.appointmentTime ?? null,
        };
      }),
    });
  });

  router.get('/bookings/:id', async (req, res) => {
    const b = await getBooking(req.params.id);
    if (!b) return res.status(404).json({ error: 'Booking not found' });
    res.json({ ...summary(b), serviceName: b.service_name, meetLink: b.meet_link, details: detailsOf(b) });
  });

  router.post('/bookings/:id/resend', async (req, res) => {
    const { to } = req.body || {};
    if (to !== 'client' && to !== 'admin') return res.status(400).json({ error: "to must be 'client' or 'admin'" });
    const b = await getBooking(req.params.id);
    if (!b) return res.status(404).json({ error: 'Booking not found' });
    const details = detailsOf(b);
    if (to === 'admin' && !details) return res.status(409).json({ error: 'The intake answers for this booking are no longer stored.' });
    const fields = details || {
      toName: b.name, customerEmail: b.email, serviceName: b.service_name, appointmentDate: b.appointment_date,
      appointmentTime: b.appointment_time, sessionMode: b.session_mode === 'online' ? 'Online (Virtual)' : 'In-Person',
    };
    const emails = await buildBookingEmails(fields, b.meet_link, { isFree: !!b.is_free, bookerId: fields._bookerId });
    const sent = await sendBrevo(to === 'client' ? emails.customer : emails.admin);
    if (!sent.ok) return res.status(502).json({ error: 'The email service did not accept the message.' });
    res.json({ success: true });
  });

  router.post('/unsent/:orderId/send', async (req, res) => {
    const { orderId } = req.params;
    const order = await getOrder(orderId);
    if (!order?.booking) return res.status(409).json({ success: false, error: 'No booking details are stored for this payment.' });
    const out = await recoverBooking(orderId);
    if (out?.status !== 200) return res.status(502).json({ success: false, error: out?.body?.error || 'Sending failed.' });
    res.json({ success: true });
  });

  router.post('/unsent/:orderId/cancel', async (req, res) => {
    if (!(await cancelBooking(req.params.orderId))) {
      return res.status(409).json({ error: 'This payment cannot be cancelled: it is unpaid, already booked, or being sent right now.' });
    }
    res.json({ success: true });
  });

  router.get('/payments', async (req, res) => {
    res.json({
      orders: (await listOrders()).map((o) => ({ orderId: o.order_id, serviceId: o.service_id, amount: o.amount, status: o.status, createdAt: o.created_at })),
    });
  });

  router.post('/payments/:orderId/check', async (req, res) => {
    const order = await getOrder(req.params.orderId);
    if (!order?.gateway_order_id) return res.status(404).json({ error: 'No Razorpay order for this payment' });
    const { items = [] } = await fetchOrderPayments(order.gateway_order_id);
    const payment = items.find((p) => p.status === 'captured') || items.find((p) => p.status === 'authorized');
    if (payment && order.status !== 'CANCELLED') await settleRazorpayPayment(order, payment);
    const has = (s) => items.some((p) => p.status === s);
    res.json({
      status: (await getOrder(order.order_id)).status,
      razorpay: ['captured', 'authorized', 'refunded', 'failed'].find(has) || null, // what Razorpay says now
    });
  });

  router.get('/availability', async (req, res) => res.json(await getAvailability()));

  router.put('/availability', async (req, res) => {
    try {
      await saveAvailability(req.body || {});
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
    res.json(await getAvailability());
  });

  router.use((err, req, res, next) => {
    console.error('Admin API error:', err);
    res.status(500).json({ error: 'Internal Server Error' });
  });
  return router;
}
