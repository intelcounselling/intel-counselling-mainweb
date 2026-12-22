const rateLimit = require('express-rate-limit');
const jwt = require('jsonwebtoken');

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10,
  message: { error: 'Too many login attempts, please try again after 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
});

const apiLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 100,
  message: { error: 'Too many requests, please slow down.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Failed attempts per account, whatever address they come from
function accountKey(req) {
  const { email, mfaToken } = req.body || {};
  let id = email || req.ip;
  try {
    // First, and only if genuine: otherwise an extra field would move the count to another account
    const claims = jwt.verify(mfaToken, process.env.JWT_ACCESS_SECRET);
    if (claims.purpose === 'admin-mfa') id = claims.userId;
  } catch { /* no code step in progress */ }
  return String(id).trim().toLowerCase();
}
// ponytail: counted in memory, so it resets on deploy; use a shared store if the server ever runs as several instances
const accountLimiter = () => rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30, // above the per-address limits (10 and 20), so one address alone cannot lock someone out
  keyGenerator: accountKey,
  skipSuccessfulRequests: true,
  message: { error: 'Too many failed attempts for this account. Please try again in 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
});

module.exports = { authLimiter, apiLimiter, accountLimiter, accountKey };
