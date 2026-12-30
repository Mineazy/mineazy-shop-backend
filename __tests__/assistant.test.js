const express = require('express');
const request = require('supertest');

jest.mock('nedb-promises', () => {
  const actual = jest.requireActual('nedb-promises');
  return { create: () => actual.create({ inMemoryOnly: true }) };
});

// Staff routes: a fake signed-in sales rep.
jest.mock('../middleware/auth', () => ({
  auth: (req, res, next) => { req.user = { _id: 'staff1', firstName: 'Tendai', role: 'sales_rep' }; next(); },
  optionalAuth: (req, res, next) => next(),
  authorize: () => (req, res, next) => next()
}));

// Scripted Claude responses: each test pushes the responses it expects.
const scripted = [];
const calls = [];
jest.mock('@anthropic-ai/sdk', () => {
  return jest.fn().mockImplementation(() => ({
    beta: {
      messages: {
        create: jest.fn(async (params) => {
          calls.push(JSON.parse(JSON.stringify(params)));
          const next = scripted.shift();
          if (!next) throw new Error('no scripted response');
          if (next instanceof Error) throw next;
          return next;
        })
      }
    }
  }));
});

const sent = [];
jest.mock('../utils/twilioService', () => ({
  sendTextMessage: jest.fn(async (to, body) => { sent.push({ to, body }); return { sid: 'SM1', status: 'queued' }; }),
  validateRequest: jest.fn(() => true)
}));

const Product = require('../models/Product');
const Category = require('../models/Category');
const Order = require('../models/Order');
const Quote = require('../models/Quote');
const ChatConversation = require('../models/ChatConversation');
const ChatMessage = require('../models/ChatMessage');
const AssistantKnowledge = require('../models/AssistantKnowledge');
const twilioService = require('../utils/twilioService');
const assistant = require('../utils/assistant');
const tools = require('../utils/assistant/tools');
const whatsappRoutes = require('../routes/whatsapp');
const assistantRoutes = require('../routes/assistant');

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use('/api/whatsapp', whatsappRoutes);
app.use('/api/assistant', assistantRoutes);

const textResponse = (text) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text }] });
const toolResponse = (name, input, id = 'tu_1') => ({
  stop_reason: 'tool_use',
  content: [{ type: 'text', text: 'Let me check.' }, { type: 'tool_use', id, name, input }]
});
const lastToolResult = () => {
  const msgs = calls[calls.length - 1].messages;
  return JSON.parse(msgs[msgs.length - 1].content[0].content);
};
const waitFor = async (fn) => {
  for (let i = 0; i < 100; i++) { if (fn()) return; await new Promise(r => setTimeout(r, 10)); }
  throw new Error('timed out');
};

let bearing;
let helmet;

beforeEach(async () => {
  scripted.length = 0;
  calls.length = 0;
  sent.length = 0;
  process.env.ANTHROPIC_API_KEY = 'test-key';
  delete process.env.ASSISTANT_ENABLED;
  process.env.TWILIO_AUTH_TOKEN = 'test-token';
  process.env.TWILIO_ACCOUNT_SID = 'ACtest';
  process.env.TWILIO_WHATSAPP_NUMBER = '+14155550100';
  delete process.env.WHATSAPP_ACCESS_TOKEN;
  delete process.env.WHATSAPP_PHONE_NUMBER_ID;
  twilioService.validateRequest.mockImplementation(() => true);
  await Promise.all([Product, Category, Order, Quote, ChatConversation, ChatMessage, AssistantKnowledge].map(m => m.remove({})));
  tools.clearCatalogCache();
  assistant.clearKnowledgeCache();
  const bearings = await Category.insert({ name: 'Bearings' });
  const ppe = await Category.insert({ name: 'Safety Equipment' });
  bearing = await Product.insert({ name: 'SKF 6205 Deep Groove Ball Bearing', sku: 'SKF-6205', price: 12.5, category: bearings._id, inStock: true });
  helmet = await Product.insert({ name: 'Hard Hat Yellow', sku: 'PPE-HH1', price: 8, salePrice: 6, category: ppe._id, inStock: true });
  await Product.insert({ name: 'Old Bearing', price: 1, category: bearings._id, isActive: false });
});

describe('catalog tools', () => {
  test('search finds active products with live prices', async () => {
    const out = await tools.runTool('search_products', { query: '6205 bearing' }, {});
    expect(out.results.map(r => r.name)).toEqual(['SKF 6205 Deep Groove Ball Bearing']);
    expect(out.results[0]).toMatchObject({ price_usd: 12.5, category: 'Bearings', in_stock: true });
  });

  test('sale price is used and the old price shown', async () => {
    const out = await tools.runTool('search_products', { query: 'hard hat' }, {});
    expect(out.results[0]).toMatchObject({ price_usd: 6, was_price_usd: 8 });
  });
});

describe('quotations', () => {
  test('prices come from the catalog and VAT is added', async () => {
    const ctx = { channel: 'whatsapp', contactId: '+263771234567', conversationId: 'c1', quotesCreated: [] };
    const out = await tools.runTool('create_quotation', {
      customer_name: 'Rudo Moyo',
      items: [{ product_id: bearing._id, quantity: 4 }, { product_id: helmet._id, quantity: 10 }],
      custom_items: [{ description: 'Custom shaft 40mm', quantity: 1 }]
    }, ctx);
    expect(out.subtotal_usd).toBe(110);
    expect(out.vat_usd).toBe(17.05);
    expect(out.total_usd).toBe(127.05);
    expect(out.has_items_to_be_priced).toBe(true);
    const saved = await Quote.findOne({ quoteNumber: out.quote_number });
    expect(saved.customerInfo).toMatchObject({ firstName: 'Rudo', lastName: 'Moyo', phone: '+263771234567' });
    expect(saved.source).toBe('whatsapp_assistant');
    expect(ctx.quotesCreated).toEqual([out.quote_number]);
  });

  test('web quotes need contact details', async () => {
    const out = await tools.runTool('create_quotation', { customer_name: 'A', items: [{ product_id: bearing._id, quantity: 1 }] },
      { channel: 'web', contactId: 'web_x', quotesCreated: [] });
    expect(out.error).toMatch(/email address or phone/);
  });
});

describe('order tracking', () => {
  let order;
  beforeEach(async () => {
    order = await Order.insert({
      items: [{ name: 'Hard Hat Yellow', quantity: 2 }],
      total: 12,
      status: 'processing',
      customerInfo: { email: 'rudo@example.com', phone: '0771 234 567' }
    });
  });

  test('WhatsApp sender matching the order phone sees the order', async () => {
    const out = await tools.runTool('track_order', { order_number: order.orderNumber.toLowerCase() },
      { channel: 'whatsapp', contactId: '+263771234567' });
    expect(out.found).toBe(true);
    expect(out.order).toMatchObject({ status: 'processing', total_usd: 12 });
  });

  test('another number cannot see it', async () => {
    const out = await tools.runTool('track_order', { order_number: order.orderNumber },
      { channel: 'whatsapp', contactId: '+263719999999' });
    expect(out.found).toBe(false);
    expect(out.order).toBeUndefined();
  });

  test('website chat needs the matching email', async () => {
    const ctx = { channel: 'web', contactId: 'web_abc' };
    expect((await tools.runTool('track_order', { order_number: order.orderNumber }, ctx)).found).toBe(false);
    expect((await tools.runTool('track_order', { order_number: order.orderNumber, email_or_phone: 'other@example.com' }, ctx)).found).toBe(false);
    expect((await tools.runTool('track_order', { order_number: order.orderNumber, email_or_phone: 'RUDO@example.com' }, ctx)).found).toBe(true);
  });

  test('list_my_orders is WhatsApp only and filtered by number', async () => {
    await Order.insert({ total: 5, customerInfo: { phone: '+263710000000' } });
    const mine = await tools.runTool('list_my_orders', {}, { channel: 'whatsapp', contactId: '+263771234567' });
    expect(mine.orders.map(o => o.order_number)).toEqual([order.orderNumber]);
    expect((await tools.runTool('list_my_orders', {}, { channel: 'web' })).error).toBeDefined();
  });
});

describe('website chat', () => {
  test('runs the tool loop and stores the conversation', async () => {
    scripted.push(toolResponse('search_products', { query: 'bearing 6205' }));
    scripted.push(textResponse('We have the *SKF 6205* bearing at $12.50.'));

    const res = await request(app).post('/api/whatsapp/chat').send({ message: 'Do you have 6205 bearings?', sessionId: 'web_test123' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, sessionId: 'web_test123', response: 'We have the *SKF 6205* bearing at $12.50.' });

    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ model: 'claude-opus-5-6', output_config: { effort: 'low' }, fallbacks: 'default' });
    expect(calls[0].messages).toEqual([{ role: 'user', content: 'Do you have 6205 bearings?' }]);
    expect(lastToolResult().results[0].name).toBe('SKF 6205 Deep Groove Ball Bearing');

    const convo = await ChatConversation.findOne({ channel: 'web', contactId: 'web_test123' });
    const msgs = await ChatMessage.find({ conversationId: convo._id }).sort({ seq: 1 });
    expect(msgs.map(m => m.role)).toEqual(['user', 'assistant']);
    expect(msgs[1].tools).toEqual(['search_products']);
  });

  test('replays earlier turns as text', async () => {
    scripted.push(textResponse('Hello! How can I help?'));
    await request(app).post('/api/whatsapp/chat').send({ message: 'hi', sessionId: 'web_hist01' });
    scripted.push(textResponse('Sure.'));
    await request(app).post('/api/whatsapp/chat').send({ message: 'I need PPE', sessionId: 'web_hist01' });
    expect(calls[1].messages).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'Hello! How can I help?' },
      { role: 'user', content: 'I need PPE' }
    ]);
  });

  test('falls back to the rule-based bot when the API fails', async () => {
    scripted.push(new Error('overloaded'));
    const res = await request(app).post('/api/whatsapp/chat').send({ message: 'payment', sessionId: 'web_fail01' });
    expect(res.status).toBe(200);
    expect(res.body.response).toMatch(/Paynow/);
  });

  test('without an API key the rule-based bot answers', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    const res = await request(app).post('/api/whatsapp/chat').send({ message: 'payment', sessionId: 'web_nokey1' });
    expect(res.body.response).toMatch(/Paynow/);
    expect(calls).toHaveLength(0);
  });
});

describe('WhatsApp webhook', () => {
  const post = (body) => request(app).post('/api/whatsapp/webhook').type('form').set('X-Twilio-Signature', 'sig').send(body);

  test('rejects requests without a valid Twilio signature', async () => {
    twilioService.validateRequest.mockImplementation(() => false);
    const res = await post({ MessageSid: 'SM_bad', From: 'whatsapp:+263771234567', Body: 'hi' });
    expect(res.status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  test('answers through Twilio and ignores Twilio retries', async () => {
    scripted.push(textResponse('Hi Rudo! How can I help?'));
    const body = { MessageSid: 'SM_1', From: 'whatsapp:+263771234567', Body: 'hello', ProfileName: 'Rudo' };
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(res.text).toBe('<Response></Response>');
    await waitFor(() => sent.length === 1);
    expect(sent[0]).toEqual({ to: '+263771234567', body: 'Hi Rudo! How can I help?' });
    expect(calls[0].system[1].text).toMatch(/\+263771234567.*Rudo/);

    await post(body);
    await new Promise(r => setTimeout(r, 50));
    expect(calls).toHaveLength(1);
  });

  test('handover stops the bot until staff hand back', async () => {
    scripted.push(toolResponse('request_human_agent', { reason: 'Wants to cancel order' }));
    scripted.push(textResponse('I have passed this to our team.'));
    await post({ MessageSid: 'SM_h1', From: 'whatsapp:+263771234567', Body: 'cancel my order' });
    await waitFor(() => sent.length === 1);

    const convo = await ChatConversation.findOne({ channel: 'whatsapp', contactId: '+263771234567' });
    expect(convo).toMatchObject({ mode: 'human', needsAttention: true, handoverReason: 'Wants to cancel order' });

    // While staff have it, customer messages are stored but not answered.
    await post({ MessageSid: 'SM_h2', From: 'whatsapp:+263771234567', Body: 'hello?' });
    await new Promise(r => setTimeout(r, 50));
    expect(sent).toHaveLength(1);
    expect(calls).toHaveLength(2);

    // Staff reply is delivered by WhatsApp.
    const reply = await request(app).post(`/api/assistant/conversations/${convo._id}/reply`).send({ text: 'Hi, Tendai here. Cancelled.' });
    expect(reply.status).toBe(201);
    expect(sent[1]).toEqual({ to: '+263771234567', body: 'Hi, Tendai here. Cancelled.' });

    const detail = await request(app).get(`/api/assistant/conversations/${convo._id}`);
    expect(detail.body.messages.map(m => m.role)).toEqual(['user', 'assistant', 'user', 'staff']);
    expect(detail.body.messages[3].staffName).toBe('Tendai');

    // Hand back to the bot; it sees the staff message in its history.
    await request(app).patch(`/api/assistant/conversations/${convo._id}`).send({ mode: 'bot' });
    scripted.push(textResponse('Anything else?'));
    await post({ MessageSid: 'SM_h3', From: 'whatsapp:+263771234567', Body: 'thanks' });
    await waitFor(() => sent.length === 3);
    const history = calls[2].messages;
    expect(history[history.length - 2].content).toMatch(/\[Reply from Mineazy staff \(Tendai\)\] Hi, Tendai here/);
  });
});

describe('learning from interactions', () => {
  test('unanswered questions are logged, and approved answers reach the prompt', async () => {
    scripted.push(toolResponse('log_unanswered_question', { question: 'Do you hire out compressors?' }));
    scripted.push(textResponse('Let me check with the team.'));
    await request(app).post('/api/whatsapp/chat').send({ message: 'can I hire a compressor', sessionId: 'web_learn1' });

    const list = await request(app).get('/api/assistant/knowledge?status=suggested');
    expect(list.body.items).toHaveLength(1);
    const item = list.body.items[0];
    expect(item).toMatchObject({ question: 'Do you hire out compressors?', source: 'assistant' });

    const bad = await request(app).patch(`/api/assistant/knowledge/${item._id}`).send({ status: 'active' });
    expect(bad.status).toBe(400);
    await request(app).patch(`/api/assistant/knowledge/${item._id}`).send({ status: 'active', answer: 'No, we only sell compressors.' });

    scripted.push(textResponse('No, we only sell them.'));
    await request(app).post('/api/whatsapp/chat').send({ message: 'compressor hire?', sessionId: 'web_learn2' });
    expect(calls[2].system[0].text).toMatch(/Q: Do you hire out compressors\?\nA: No, we only sell compressors\./);
  });

  test('status endpoint reports counts', async () => {
    const res = await request(app).get('/api/assistant/status');
    expect(res.body).toMatchObject({ aiEnabled: true, model: 'claude-opus-5-6', counts: { conversations: 0 } });
  });
});

describe('splitMessage', () => {
  test('splits long replies for WhatsApp', () => {
    const long = Array.from({ length: 60 }, (_, i) => `Line ${i} ${'x'.repeat(40)}`).join('\n');
    const parts = whatsappRoutes.splitMessage(long);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every(p => p.length <= 1500)).toBe(true);
    expect(parts.join('\n')).toBe(long);
  });
});
