const rateLimit = require('express-rate-limit');

// On cPanel the app runs under LiteSpeed's lsnode launcher, which overrides
// every request's socket address with 127.0.0.1. Keying limits on req.ip
// therefore put the whole site in one bucket, so a dozen page views locked
// every visitor out with 429s. Limits are keyed on the client address that
// the proxy headers carry instead, and skipped when no real address can be
// found: an unidentifiable client is let through rather than blocking
// everyone.

const isLoopback = (ip) =>
  !ip ||
  ip === '::1' ||
  ip.startsWith('127.') ||
  ip.startsWith('::ffff:127.') ||
  ip === 'unknown';

const cleanIp = (value) => {
  if (typeof value !== 'string') return null;
  let ip = value.trim();
  if (!ip) return null;
  // "[2001:db8::1]:443" or "203.0.113.7:51234"
  const bracketed = ip.match(/^\[([^\]]+)\](?::\d+)?$/);
  if (bracketed) ip = bracketed[1];
  else if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(ip)) ip = ip.split(':')[0];
  return ip.length <= 64 ? ip : null;
};

// The address of the client as best the proxies report it, or null.
const clientIp = (req) => {
  const headers = req.headers || {};

  // X-Forwarded-For: entries are appended by each proxy, so the right-most
  // non-loopback entry is the one our own proxy saw; earlier entries are
  // whatever the client sent.
  const forwarded = String(headers['x-forwarded-for'] || '')
    .split(',')
    .map(cleanIp)
    .filter((ip) => ip && !isLoopback(ip));
  if (forwarded.length) return forwarded[forwarded.length - 1];

  for (const name of ['x-real-ip', 'cf-connecting-ip', 'true-client-ip', 'x-client-ip']) {
    const ip = cleanIp(headers[name]);
    if (ip && !isLoopback(ip)) return ip;
  }

  const ip = cleanIp(req.ip || (req.socket && req.socket.remoteAddress));
  return ip && !isLoopback(ip) ? ip : null;
};

// express-rate-limit with per-client keys. Takes the usual options; `skip`
// still works and is combined with the unidentifiable-client check.
const createLimiter = (options = {}) => {
  const { skip, ...rest } = options;
  return rateLimit({
    standardHeaders: true,
    legacyHeaders: false,
    ...rest,
    // The checks below are about req.ip, which this limiter does not use.
    validate: { trustProxy: false, xForwardedForHeader: false, ip: false },
    keyGenerator: (req) => clientIp(req),
    skip: (req, res) => clientIp(req) === null || (skip ? skip(req, res) : false)
  });
};

module.exports = { createLimiter, clientIp, isLoopback };
