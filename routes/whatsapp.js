const express = require('express');
const router = express.Router();
const twilioService = require('../utils/twilioService');
const assistant = require('../utils/assistant');
const { auth, authorize } = require('../middleware/auth');
const { createLimiter } = require('../utils/rateLimit');

// Twilio retries a webhook it thinks failed; remember recent message ids so a
// retry doesn't produce a second reply.
const processedMessages = new Set();
const rememberMessage = (sid) => {
  processedMessages.add(sid);
  if (processedMessages.size > 1000) {
    const it = processedMessages.values();
    for (let i = 0; i < 500; i++) processedMessages.delete(it.next().value);
  }
};

// WhatsApp messages sent through Twilio are limited to 1600 characters.
function splitMessage(text, max = 1500) {
  const parts = [];
  let rest = String(text || '').trim();
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max * 0.5) cut = rest.lastIndexOf(' ', max);
    if (cut < max * 0.5) cut = max;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

async function sendWhatsApp(to, text) {
  for (const part of splitMessage(text)) {
    await twilioService.sendTextMessage(to, part);
  }
}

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

/**
 * POST /api/whatsapp/webhook
 * Incoming WhatsApp messages from Twilio. Acknowledges at once (Twilio waits
 * at most 15 seconds) and sends the reply through the Twilio API.
 */
router.post('/webhook', express.urlencoded({ extended: false }), verifyTwilio, (req, res) => {
  const { MessageSid, From, Body, NumMedia, ProfileName } = req.body || {};
  res.type('text/xml').send('<Response></Response>');

  if (!From || !MessageSid || processedMessages.has(MessageSid)) return;
  rememberMessage(MessageSid);

  const phoneNumber = String(From).replace('whatsapp:', '');
  const text = String(Body || '').trim().slice(0, 4000);

  (async () => {
    try {
      if (!text) {
        if (NumMedia && parseInt(NumMedia, 10) > 0) {
          await sendWhatsApp(phoneNumber, 'Thanks! I can only read text messages for now. Please type your question, or describe the part you need (name, size or part number).');
        }
        return;
      }
      const { reply } = await assistant.handleMessage({
        channel: 'whatsapp',
        contactId: phoneNumber,
        text,
        customerName: ProfileName ? String(ProfileName).slice(0, 80) : ''
      });
      if (reply) await sendWhatsApp(phoneNumber, reply);
    } catch (error) {
      console.error('WhatsApp message handling error:', error && error.message);
    }
  })();
});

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
    const result = await twilioService.sendTextMessage(to, message);
    res.json({ success: true, messageSid: result.sid, status: result.status });
  } catch (error) {
    console.error('Send WhatsApp message error:', error);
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
  res.json({
    configured: !!(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_WHATSAPP_NUMBER),
    whatsappNumber: process.env.TWILIO_WHATSAPP_NUMBER || 'Not configured',
    webhookUrl: process.env.TWILIO_WEBHOOK_URL || 'Not configured',
    aiEnabled: assistant.enabled,
    model: assistant.enabled ? assistant.model : null
  });
});

router.splitMessage = splitMessage;
router.sendWhatsApp = sendWhatsApp;
module.exports = router;
