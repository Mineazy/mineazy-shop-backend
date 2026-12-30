const crypto = require('crypto');
const express = require('express');
const request = require('supertest');

jest.mock('nedb-promises', () => {
  const actual = jest.requireActual('nedb-promises');
  return { create: () => actual.create({ inMemoryOnly: true }) };
});

jest.mock('../middleware/auth', () => ({
  auth: (req, res, next) => { req.user = { _id: 'staff1', firstName: 'Tendai', role: 'sales_rep' }; next(); },
  optionalAuth: (req, res, next) => next(),
  authorize: () => (req, res, next) => next()
}));

const scripted = [];
const calls = [];
jest.mock('@anthropic-ai/sdk', () => jest.fn().mockImplementation(() => ({
  beta: {
    messages: {
      create: jest.fn(async (params) => {
        calls.push(JSON.parse(JSON.stringify(params)));
        const next = scripted.shift();
        if (!next) throw new Error('no scripted response');
        return next;
      })
    }
  }
})));

// Graph API calls are captured instead of sent.
const graphPosts = [];
const mockGraph = { failure: null };
jest.mock('axios', () => ({
  post: jest.fn(async (url, body, opts) => {
    graphPosts.push({ url, body, auth: opts.headers.Authorization });
    if (mockGraph.failure && body.type === 'text') throw mockGraph.failure;
    return { data: { messages: [{ id: 'wamid.OUT' }] } };
  })
}));

const twilioSent = [];
jest.mock('../utils/twilioService', () => ({
  sendTextMessage: jest.fn(async (to, body) => { twilioSent.push({ to, body }); return { sid: 'SM1' }; }),
  validateRequest: jest.fn(() => true)
}));

const ChatConversation = require('../models/ChatConversation');
const ChatMessage = require('../models/ChatMessage');
const { activeProvider } = require('../utils/whatsapp');
const whatsappRoutes = require('../routes/whatsapp');
const assistantRoutes = require('../routes/assistant');

// Same body parsing as server.js.
const app = express();
app.use(express.json({
  verify: (req, res, buf) => {
    if (req.originalUrl.startsWith('/api/whatsapp/meta/')) req.rawBody = buf;
  }
}));
app.use('/api/whatsapp', whatsappRoutes);
app.use('/api/assistant', assistantRoutes);

const SECRET = 'app-secret-for-tests';
const sign = (raw, secret = SECRET) => `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`;

const textMessage = (id, from, body, name = 'Rudo') => ({
  object: 'whatsapp_business_account',
  entry: [{
    id: 'WABA1',
    changes: [{
      field: 'messages',
      value: {
        messaging_product: 'whatsapp',
        metadata: { phone_number_id: 'PN1' },
        contacts: [{ wa_id: from, profile: { name } }],
        messages: [{ id, from, timestamp: '1798617000', type: 'text', text: { body } }]
      }
    }]
  }]
});

const postSigned = (payload, signature) => {
  const raw = JSON.stringify(payload);
  return request(app).post('/api/whatsapp/meta/webhook')
    .set('Content-Type', 'application/json')
    .set('X-Hub-Signature-256', signature || sign(raw))
    .send(raw);
};

const textsSent = () => graphPosts.filter(p => p.body.type === 'text');
const waitFor = async (fn) => {
  for (let i = 0; i < 100; i++) { if (fn()) return; await new Promise(r => setTimeout(r, 10)); }
  throw new Error('timed out');
};

beforeEach(async () => {
  scripted.length = 0;
  calls.length = 0;
  graphPosts.length = 0;
  twilioSent.length = 0;
  mockGraph.failure = null;
  process.env.ANTHROPIC_API_KEY = 'test-key';
  process.env.WHATSAPP_ACCESS_TOKEN = 'meta-token';
  process.env.WHATSAPP_PHONE_NUMBER_ID = 'PN1';
  process.env.WHATSAPP_APP_SECRET = SECRET;
  process.env.WHATSAPP_VERIFY_TOKEN = 'verify-me';
  process.env.TWILIO_ACCOUNT_SID = 'ACtest';
  process.env.TWILIO_AUTH_TOKEN = 'tw';
  process.env.TWILIO_WHATSAPP_NUMBER = '+14155550100';
  await Promise.all([ChatConversation, ChatMessage].map(m => m.remove({})));
});

describe('provider choice', () => {
  test('Meta wins when configured, Twilio otherwise', () => {
    expect(activeProvider()).toBe('meta');
    delete process.env.WHATSAPP_ACCESS_TOKEN;
    expect(activeProvider()).toBe('twilio');
    delete process.env.TWILIO_ACCOUNT_SID;
    expect(activeProvider()).toBe(null);
  });
});

describe('Meta webhook verification', () => {
  test('echoes the challenge for the right token', async () => {
    const res = await request(app).get('/api/whatsapp/meta/webhook')
      .query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'verify-me', 'hub.challenge': '1158201444' });
    expect(res.status).toBe(200);
    expect(res.text).toBe('1158201444');
  });

  test('refuses a wrong token', async () => {
    const res = await request(app).get('/api/whatsapp/meta/webhook')
      .query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'nope', 'hub.challenge': '1' });
    expect(res.status).toBe(403);
  });
});

describe('Meta incoming messages', () => {
  test('rejects a bad signature', async () => {
    const res = await postSigned(textMessage('wamid.1', '263771234567', 'hi'), sign('other body'));
    expect(res.status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  test('rejects everything when the app secret is missing', async () => {
    delete process.env.WHATSAPP_APP_SECRET;
    const res = await postSigned(textMessage('wamid.1', '263771234567', 'hi'), sign('x', 'whatever'));
    expect(res.status).toBe(503);
  });

  test('answers through the Cloud API, marks read, ignores retries', async () => {
    scripted.push({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Hi Rudo! How can I help?' }] });
    const payload = textMessage('wamid.ABC', '263771234567', 'hello');
    const res = await postSigned(payload);
    expect(res.status).toBe(200);
    await waitFor(() => textsSent().length === 1);

    const sent = textsSent()[0];
    expect(sent.url).toBe('https://graph.facebook.com/v23.0/PN1/messages');
    expect(sent.auth).toBe('Bearer meta-token');
    expect(sent.body).toMatchObject({ messaging_product: 'whatsapp', to: '263771234567', type: 'text', text: { body: 'Hi Rudo! How can I help?' } });
    expect(graphPosts.some(p => p.body.status === 'read' && p.body.message_id === 'wamid.ABC')).toBe(true);
    expect(twilioSent).toHaveLength(0);

    const convo = await ChatConversation.findOne({ channel: 'whatsapp', contactId: '+263771234567' });
    expect(convo.customerName).toBe('Rudo');
    expect(calls[0].system[1].text).toMatch(/\+263771234567/);

    await postSigned(payload);
    await new Promise(r => setTimeout(r, 50));
    expect(calls).toHaveLength(1);
  });

  test('delivery status updates are ignored', async () => {
    const payload = {
      object: 'whatsapp_business_account',
      entry: [{ changes: [{ field: 'messages', value: { statuses: [{ id: 'wamid.OUT', status: 'delivered' }] } }] }]
    };
    const res = await postSigned(payload);
    expect(res.status).toBe(200);
    await new Promise(r => setTimeout(r, 30));
    expect(calls).toHaveLength(0);
    expect(graphPosts).toHaveLength(0);
  });

  test('media gets a text-only note without calling Claude', async () => {
    const payload = textMessage('wamid.IMG', '263771234567', '');
    payload.entry[0].changes[0].value.messages[0] = { id: 'wamid.IMG', from: '263771234567', type: 'image', image: { id: 'm1' } };
    await postSigned(payload);
    await waitFor(() => textsSent().length === 1);
    expect(textsSent()[0].body.text.body).toMatch(/only read text/);
    expect(calls).toHaveLength(0);
  });
});

describe('staff replies over Meta', () => {
  test('are sent through the Cloud API', async () => {
    const convo = await ChatConversation.insert({ channel: 'whatsapp', contactId: '+263771234567' });
    const res = await request(app).post(`/api/assistant/conversations/${convo._id}/reply`).send({ text: 'Hello from Tendai' });
    expect(res.status).toBe(201);
    expect(textsSent()[0].body).toMatchObject({ to: '263771234567', text: { body: 'Hello from Tendai' } });
  });

  test('explain the 24-hour window when WhatsApp refuses', async () => {
    mockGraph.failure = { response: { data: { error: { code: 131047, message: 'Re-engagement message' } } } };
    const convo = await ChatConversation.insert({ channel: 'whatsapp', contactId: '+263771234567' });
    const res = await request(app).post(`/api/assistant/conversations/${convo._id}/reply`).send({ text: 'Hi again' });
    expect(res.status).toBe(502);
    expect(res.body.message).toMatch(/more than 24 hours/);
    expect(await ChatMessage.countDocuments({ conversationId: convo._id })).toBe(0);
  });

  test('status reports the provider', async () => {
    const res = await request(app).get('/api/assistant/status');
    expect(res.body).toMatchObject({ whatsappConfigured: true, whatsappProvider: 'meta' });
  });
});
