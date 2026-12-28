// Limits per logged-in account, counted in memory by each server process. Logging in,
// registering and resetting a password happen at Supabase, which has its own limits.
const { rateLimit } = require('express-rate-limit');

const MINUTE = 60 * 1000;

const perAccount = (limit, windowMs, error) => rateLimit({
  windowMs,
  limit,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  keyGenerator: (req) => String(req.user.id),
  message: { error, code: 'RATE_LIMITED' }
});

const limitReads = perAccount(600, MINUTE, 'Too many requests. Please wait a minute and try again.');
const limitWrites = perAccount(120, MINUTE, 'Too many changes at once. Please wait a minute and try again.');

module.exports = {
  // For every request with a login.
  limitRequests: (req, res, next) =>
    (['GET', 'HEAD', 'OPTIONS'].includes(req.method) ? limitReads : limitWrites)(req, res, next),
  // Requests and moves by parents: each can hold a time in someone's calendar.
  limitBookings: perAccount(20, 60 * MINUTE, 'You have made many appointment requests. Please try again in an hour.'),
  limitMessages: perAccount(60, 10 * MINUTE, 'You have sent many messages. Please wait a few minutes.'),
  limitPosts: perAccount(20, 10 * MINUTE, 'You have posted many times. Please wait a few minutes.'),
  // Each one can send an email or notify someone outside the account.
  limitInvitations: perAccount(30, 60 * MINUTE, 'You have sent many invitations. Please try again in an hour.')
};
