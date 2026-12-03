const express = require('express');
const request = require('supertest');
const { createLimiter, clientIp } = require('../utils/rateLimit');

const fakeReq = (headers = {}, ip = '127.0.0.1') => ({ headers, ip, socket: { remoteAddress: ip } });

describe('clientIp', () => {
  it('ignores the loopback address lsnode gives every request', () => {
    expect(clientIp(fakeReq())).toBeNull();
    expect(clientIp(fakeReq({}, '::ffff:127.0.0.1'))).toBeNull();
  });

  it('uses the right-most non-loopback X-Forwarded-For entry', () => {
    expect(clientIp(fakeReq({ 'x-forwarded-for': '203.0.113.7' }))).toBe('203.0.113.7');
    expect(clientIp(fakeReq({ 'x-forwarded-for': '10.9.9.9, 198.51.100.4, 127.0.0.1' }))).toBe('198.51.100.4');
  });

  it('falls back to X-Real-IP and similar headers', () => {
    expect(clientIp(fakeReq({ 'x-real-ip': '198.51.100.20' }))).toBe('198.51.100.20');
    expect(clientIp(fakeReq({ 'x-real-ip': '127.0.0.1', 'cf-connecting-ip': '2001:db8::5' }))).toBe('2001:db8::5');
  });

  it('strips ports and IPv6 brackets', () => {
    expect(clientIp(fakeReq({ 'x-forwarded-for': '203.0.113.9:51234' }))).toBe('203.0.113.9');
    expect(clientIp(fakeReq({ 'x-forwarded-for': '[2001:db8::7]:443' }))).toBe('2001:db8::7');
  });

  it('uses a real req.ip when the app is not behind lsnode', () => {
    expect(clientIp(fakeReq({}, '198.51.100.30'))).toBe('198.51.100.30');
  });
});

describe('createLimiter', () => {
  const makeApp = () => {
    const app = express();
    app.set('trust proxy', 1);
    app.use(createLimiter({ windowMs: 60 * 1000, max: 2 }));
    app.get('/', (req, res) => res.json({ ok: true }));
    return app;
  };

  it('keeps separate buckets per client instead of one site-wide bucket', async () => {
    const app = makeApp();
    const as = (ip) => request(app).get('/').set('X-Forwarded-For', ip);

    expect((await as('203.0.113.1')).status).toBe(200);
    expect((await as('203.0.113.1')).status).toBe(200);
    expect((await as('203.0.113.1')).status).toBe(429);

    // A different visitor is unaffected by the first one hitting the limit
    expect((await as('203.0.113.2')).status).toBe(200);
  });

  it('does not limit requests whose client cannot be identified', async () => {
    const app = makeApp();
    for (let i = 0; i < 5; i++) {
      const res = await request(app).get('/');
      expect(res.status).toBe(200);
    }
  });

  it('still honours a caller-supplied skip', async () => {
    const app = express();
    app.set('trust proxy', 1);
    app.use(createLimiter({ windowMs: 60 * 1000, max: 1, skip: () => true }));
    app.get('/', (req, res) => res.json({ ok: true }));
    for (let i = 0; i < 3; i++) {
      expect((await request(app).get('/').set('X-Forwarded-For', '203.0.113.3')).status).toBe(200);
    }
  });
});
