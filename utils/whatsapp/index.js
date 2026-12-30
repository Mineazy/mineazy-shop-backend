// Picks the WhatsApp provider: Meta's Cloud API when it is configured,
// otherwise Twilio. Everything that sends WhatsApp messages goes through here.
const twilioService = require('../twilioService');
const metaCloud = require('./metaCloud');

const twilioConfigured = () => !!(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_WHATSAPP_NUMBER);

function activeProvider() {
  if (metaCloud.isConfigured()) return 'meta';
  if (twilioConfigured()) return 'twilio';
  return null;
}

// Twilio caps a WhatsApp message at 1600 characters, Meta at 4096.
const maxLength = (provider) => (provider === 'meta' ? 4000 : 1500);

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
  const provider = activeProvider();
  if (!provider) throw new Error('WhatsApp is not configured');
  const results = [];
  for (const part of splitMessage(text, maxLength(provider))) {
    results.push(provider === 'meta'
      ? await metaCloud.sendText(to, part)
      : await twilioService.sendTextMessage(to, part));
  }
  return results[results.length - 1];
}

module.exports = { activeProvider, sendWhatsApp, splitMessage, twilioConfigured };
