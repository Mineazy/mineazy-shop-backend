const MongoShim = require('../utils/mongoshim');

// One conversation per contact per channel: a WhatsApp number, or a website
// chat session id. `mode` is 'bot' while the assistant answers and 'human'
// after a handover, when staff reply from the admin dashboard.
const ChatConversation = new MongoShim('chatconversations', {
  timestamps: true,
  fields: {
    channel: { default: 'web' },          // 'whatsapp' | 'web'
    contactId: { default: '' },           // E.164 phone or web session id
    customerName: { default: '' },
    mode: { default: 'bot' },             // 'bot' | 'human'
    needsAttention: { default: false },
    handoverReason: { default: '' },
    messageCount: { default: 0 },
    lastMessageAt: { default: null },
    lastMessagePreview: { default: '' },
    quotes: { default: [] }               // quote numbers created in this chat
  }
});

module.exports = ChatConversation;
