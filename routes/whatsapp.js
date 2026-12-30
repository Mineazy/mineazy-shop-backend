const express = require('express');
const router = express.Router();
const twilioService = require('../utils/twilioService');
const metaCloud = require('../utils/whatsapp/metaCloud');
const { activeProvider, sendWhatsApp, splitMessage } = require('../utils/whatsapp');
const assistant = require('../utils/assistant');
const { auth, authorize } = require('../middleware/auth');
const { createLimiter } = require('../utils/rateLimit');

// Providers retry a webhook they think failed; remember recent message ids so
// a retry doesn't produce a second reply.
const processedMessages = new Set();
const alreadySeen = (id) => {
  if (processedMessages.has(id)) return true;
  processedMessages.add(id);
  if (processedMessages.size > 1000) {
    const it = processedMessages.values();
    for (let i = 0; i < 500; i++) processedMessages.delete(it.next().value);
  }
  return false;
};

const MEDIA_REPLY = 'Thanks! I can only read text messages for now. Please type your question, or describe the part you need (name, size or part number).';

// One incoming WhatsApp message, from either provider. Runs after the
// webhook has been acknowledged.
async function handleIncoming({ phone, text, name, isMedia }) {
  try {
    if (!text) {
      if (isMedia) await sendWhatsApp(phone, MEDIA_REPLY);
      return;
    }
    const { reply } = await assistant.handleMessage({
      channel: 'whatsapp',
      contactId: phone,
      text: text.slice(0, 4000),
      customerName: name ? String(name).slice(0, 80) : ''
    });
    if (reply) await sendWhatsApp(phone, reply);
  } catch (error) {
    console.error('WhatsApp message handling error:', error && error.message);
  }
}

// ---------------------------------------------------------------------------
// Meta WhatsApp Cloud API: /api/whatsapp/meta/webhook
// ---------------------------------------------------------------------------

// Meta's one-time check when the webhook URL is saved in the app dashboard.
router.get('/meta/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && process.env.WHATSAPP_VERIFY_TOKEN && token === process.env.WHATSAPP_VERIFY_TOKEN) {
    return res.status(200).type('text/plain').send(String(challenge || ''));
  }
  console.warn('WhatsApp (Meta) webhook verification failed');
  res.sendStatus(403);
});

// Incoming messages. server.js keeps the raw body (req.rawBody) so the
// X-Hub-Signature-256 HMAC can be checked.
router.post('/meta/webhook', (req, res) => {
  if (!process.env.WHATSAPP_APP_SECRET) {
    console.warn('WhatsApp (Meta) webhook rejected: WHATSAPP_APP_SECRET is not set');
    return res.sendStatus(503);
  }
  if (!metaCloud.validSignature(req.rawBody, req.get('x-hub-signature-256'))) {
    console.warn('WhatsApp (Meta) webhook rejected: invalid signature');
    return res.sendStatus(403);
  }
  res.sendStatus(200);

  for (const m of metaCloud.extractMessages(req.body)) {
    if (!m.id || !m.from || alreadySeen(m.id)) continue;
    metaCloud.markRead(m.id);
    handleIncoming({ phone: `+${m.from}`, text: m.text, name: m.name, isMedia: m.isMedia });
  }
});

// ---------------------------------------------------------------------------
// Twilio: /api/whatsapp/webhook
// ---------------------------------------------------------------------------

// The URL Twilio signed: TWILIO_WEBHOOK_URL when set (recommended behind a
// proxy), otherwise rebuilt from the forwarded host and protocol.
function webhookUrl(req) {
  if (process.env.TWILIO_WEBHOOK_URL) return process.env.TWILIO_WEBHOOK_URL;
  const proto = (req.get('x-forwarded-proto') || req.protocol || 'https').split(',')[0].trim();
  const host = (req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
  return `${proto}://${host}${req.originalUrl}`;
}

function verifyTwilio(req, res, next) {
  if (process.env.TWILIO_VALIDATE_SIGNATURE === 'false') return next();
  if (!process.env.TWILIO_AUTH_TOKEN) {
    console.warn('WhatsApp webhook rejected: TWILIO_AUTH_TOKEN is not set');
    return res.sendStatus(503);
  }
  const signature = req.get('x-twilio-signature') || '';
  if (!signature || !twilioService.validateRequest(webhookUrl(req), req.body || {}, signature)) {
    console.warn('WhatsApp webhook rejected: invalid Twilio signature');
    return res.sendStatus(403);
  }
  next();
}

// Acknowledges at once (Twilio waits at most 15 seconds) and replies through
// the API.
router.post('/webhook', express.urlencoded({ extended: false }), verifyTwilio, (req, res) => {
  const { MessageSid, From, Body, NumMedia, ProfileName } = req.body || {};
  res.type('text/xml').send('<Response></Response>');
  if (!From || !MessageSid || alreadySeen(MessageSid)) return;
  handleIncoming({
    phone: String(From).replace('whatsapp:', ''),
    text: String(Body || '').trim(),
    name: ProfileName,
    isMedia: !!(NumMedia && parseInt(NumMedia, 10) > 0)
  });
});

// ---------------------------------------------------------------------------
// Staff and website endpoints
// ---------------------------------------------------------------------------

/**
 * POST /api/whatsapp/send  (staff only)
 * Body: { to: "+263XXXXXXXXX", message: "Hello" }
 */
router.post('/send', auth, authorize('sales_rep', 'order_manager', 'super_admin'), async (req, res) => {
  try {
    const { to, message } = req.body || {};
    if (!to || !message) {
      return res.status(400).json({ error: 'to and message are required' });
    }
    const result = await sendWhatsApp(to, message);
    res.json({ success: true, provider: activeProvider(), messageSid: result && result.sid, status: result && result.status });
  } catch (error) {
    console.error('Send WhatsApp message error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

const chatLimiter = createLimiter({
  windowMs: 10 * 60 * 1000,
  max: 40,
  message: { success: false, error: 'You are sending messages too quickly. Please wait a few minutes.' }
});

/**
 * POST /api/whatsapp/chat
 * Website chat. Body: { message: "hi", sessionId?: "web_..." }
 */
router.post('/chat', chatLimiter, async (req, res) => {
  try {
    const { message, sessionId } = req.body || {};
    const text = typeof message === 'string' ? message.trim() : '';
    if (!text) return res.status(400).json({ error: 'message is required' });
    if (text.length > 2000) return res.status(400).json({ error: 'message is too long' });

    const chatSessionId = typeof sessionId === 'string' && /^web_[A-Za-z0-9_]{6,64}$/.test(sessionId)
      ? sessionId
      : `web_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;

    const { reply } = await assistant.handleMessage({ channel: 'web', contactId: chatSessionId, text });

    res.json({
      success: true,
      response: reply,
      sessionId: chatSessionId,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('Chat error:', error);
    res.status(500).json({
      success: false,
      error: 'Sorry, Ezzie is having trouble right now. Please try again later.'
    });
  }
});

/**
 * GET /api/whatsapp/status  (staff only)
 */
router.get('/status', auth, authorize('sales_rep', 'order_manager', 'super_admin'), (req, res) => {
  const provider = activeProvider();
  res.json({
    configured: !!provider,
    provider,
    webhookUrl: provider === 'meta' ? '/api/whatsapp/meta/webhook' : '/api/whatsapp/webhook',
    aiEnabled: assistant.enabled,
    model: assistant.enabled ? assistant.model : null
  });
});

router.splitMessage = splitMessage;
module.exports = router;
