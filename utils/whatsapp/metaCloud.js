// Meta WhatsApp Cloud API client (graph.facebook.com), used instead of Twilio
// when WHATSAPP_ACCESS_TOKEN and WHATSAPP_PHONE_NUMBER_ID are set.
//
// Environment:
//   WHATSAPP_ACCESS_TOKEN      permanent System User token with whatsapp_business_messaging
//   WHATSAPP_PHONE_NUMBER_ID   the Phone number ID from WhatsApp Manager / the app dashboard
//   WHATSAPP_APP_SECRET        the Meta app's App secret, used to check webhook signatures
//   WHATSAPP_VERIFY_TOKEN      any string you choose; typed into the webhook setup in Meta
//   WHATSAPP_API_VERSION       Graph API version, default v23.0

const crypto = require('crypto');
const axios = require('axios');

const apiVersion = () => process.env.WHATSAPP_API_VERSION || 'v23.0';

const isConfigured = () => !!(process.env.WHATSAPP_ACCESS_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID);

// Graph API errors carry the useful detail in response.data.error.
function graphError(err) {
  const e = err && err.response && err.response.data && err.response.data.error;
  if (!e) return err;
  const detail = e.error_data && e.error_data.details ? ` (${e.error_data.details})` : '';
  const wrapped = new Error(`WhatsApp Cloud API error ${e.code}: ${e.message}${detail}`);
  wrapped.code = e.code;
  // 131047: more than 24 hours since the customer's last message; only an
  // approved template can be sent.
  wrapped.outsideWindow = e.code === 131047;
  return wrapped;
}

async function post(payload) {
  const url = `https://graph.facebook.com/${apiVersion()}/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`;
  try {
    const res = await axios.post(url, { messaging_product: 'whatsapp', ...payload }, {
      headers: { Authorization: `Bearer ${process.env.WHATSAPP_ACCESS_TOKEN}` },
      timeout: 20000
    });
    return res.data;
  } catch (err) {
    throw graphError(err);
  }
}

// `to` may be "+263771234567", "263771234567" or "whatsapp:+263…".
const toWaId = (to) => String(to).replace(/^whatsapp:/, '').replace(/\D/g, '');

async function sendText(to, body) {
  const data = await post({
    recipient_type: 'individual',
    to: toWaId(to),
    type: 'text',
    text: { preview_url: true, body }
  });
  return { sid: data.messages && data.messages[0] && data.messages[0].id, status: 'sent' };
}

// Shows the blue ticks to the customer; failures don't matter.
async function markRead(messageId) {
  try {
    await post({ status: 'read', message_id: messageId });
  } catch (err) {
    console.warn('WhatsApp mark-as-read failed:', err.message);
  }
}

// Checks X-Hub-Signature-256 ("sha256=<hex HMAC of the raw body>").
function validSignature(rawBody, header) {
  const secret = process.env.WHATSAPP_APP_SECRET;
  if (!secret || !rawBody || !header || !header.startsWith('sha256=')) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const given = header.slice('sha256='.length);
  if (given.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given, 'hex'), Buffer.from(expected, 'hex'));
}

// Pulls customer messages out of a webhook payload. Delivery statuses and
// other change types are skipped.
function extractMessages(payload) {
  const out = [];
  if (!payload || payload.object !== 'whatsapp_business_account') return out;
  for (const entry of payload.entry || []) {
    for (const change of entry.changes || []) {
      const value = change.value || {};
      if (change.field !== 'messages' || !Array.isArray(value.messages)) continue;
      const names = {};
      for (const c of value.contacts || []) names[c.wa_id] = c.profile && c.profile.name;
      for (const m of value.messages) {
        let text = '';
        if (m.type === 'text') text = m.text && m.text.body;
        else if (m.type === 'button') text = m.button && m.button.text;
        else if (m.type === 'interactive') {
          const i = m.interactive || {};
          text = (i.button_reply && i.button_reply.title) || (i.list_reply && i.list_reply.title);
        }
        out.push({
          id: m.id,
          from: m.from,
          name: names[m.from] || '',
          type: m.type,
          text: String(text || '').trim(),
          isMedia: ['image', 'audio', 'video', 'document', 'sticker', 'location', 'contacts'].includes(m.type)
        });
      }
    }
  }
  return out;
}

module.exports = { isConfigured, sendText, markRead, validSignature, extractMessages, toWaId };
