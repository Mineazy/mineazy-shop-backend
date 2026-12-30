const MongoShim = require('../utils/mongoshim');

// A single message in a ChatConversation.
// role: 'user' (customer), 'assistant' (AI), 'staff' (human reply from admin).
const ChatMessage = new MongoShim('chatmessages', {
  timestamps: true,
  fields: {
    conversationId: { default: '' },
    role: { default: 'user' },
    text: { default: '' },
    staffName: { default: '' },
    tools: { default: [] },               // names of tools the assistant used
    seq: { default: () => ChatMessage.nextSeq() }
  }
});

// Strictly increasing per process, so messages written in the same
// millisecond keep their order.
let lastSeq = 0;
ChatMessage.nextSeq = () => { lastSeq = Math.max(Date.now(), lastSeq + 1); return lastSeq; };

module.exports = ChatMessage;
