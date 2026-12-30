// Staff API for the AI assistant: review conversations, reply as staff, hand
// conversations back to the bot, and curate what the assistant has learned.
const express = require('express');
const ChatConversation = require('../models/ChatConversation');
const ChatMessage = require('../models/ChatMessage');
const AssistantKnowledge = require('../models/AssistantKnowledge');
const assistant = require('../utils/assistant');
const { sendWhatsApp, activeProvider } = require('../utils/whatsapp');
const { auth, authorize } = require('../middleware/auth');

const router = express.Router();
router.use(auth, authorize('sales_rep', 'order_manager', 'super_admin'));

const staffName = (u) => [u.firstName, u.lastName].filter(Boolean).join(' ') || u.email || 'Staff';

// GET /api/assistant/status
router.get('/status', async (req, res) => {
  try {
    const [conversations, attention, human, suggested, active] = await Promise.all([
      ChatConversation.countDocuments({}),
      ChatConversation.countDocuments({ needsAttention: true }),
      ChatConversation.countDocuments({ mode: 'human' }),
      AssistantKnowledge.countDocuments({ status: 'suggested' }),
      AssistantKnowledge.countDocuments({ status: 'active' })
    ]);
    res.json({
      aiEnabled: assistant.enabled,
      model: assistant.model,
      effort: assistant.effort,
      whatsappConfigured: !!activeProvider(),
      whatsappProvider: activeProvider(),
      counts: { conversations, attention, human, suggested, active }
    });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// GET /api/assistant/conversations?filter=all|attention|human&channel=&q=&page=&limit=
router.get('/conversations', async (req, res) => {
  try {
    const { filter = 'all', channel, q } = req.query;
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 25, 1), 100);
    const query = {};
    if (filter === 'attention') query.needsAttention = true;
    if (filter === 'human') query.mode = 'human';
    if (channel === 'whatsapp' || channel === 'web') query.channel = channel;
    let list = await ChatConversation.find(query).sort({ lastMessageAt: -1 });
    if (q) {
      const needle = String(q).toLowerCase();
      list = list.filter(c => [c.contactId, c.customerName, c.lastMessagePreview, (c.quotes || []).join(' ')]
        .some(v => String(v || '').toLowerCase().includes(needle)));
    }
    res.json({
      conversations: list.slice((page - 1) * limit, page * limit),
      total: list.length,
      page,
      pages: Math.max(Math.ceil(list.length / limit), 1)
    });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// GET /api/assistant/conversations/:id
router.get('/conversations/:id', async (req, res) => {
  try {
    const conversation = await ChatConversation.findById(req.params.id);
    if (!conversation) return res.status(404).json({ message: 'Conversation not found' });
    const messages = await ChatMessage.find({ conversationId: conversation._id }).sort({ seq: 1 });
    res.json({ conversation, messages });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// PATCH /api/assistant/conversations/:id  { mode?: 'bot'|'human', needsAttention?: bool }
router.patch('/conversations/:id', async (req, res) => {
  try {
    const conversation = await ChatConversation.findById(req.params.id);
    if (!conversation) return res.status(404).json({ message: 'Conversation not found' });
    const set = { updatedAt: new Date().toISOString() };
    if (req.body.mode === 'bot' || req.body.mode === 'human') {
      set.mode = req.body.mode;
      if (req.body.mode === 'bot') set.handoverReason = '';
    }
    if (typeof req.body.needsAttention === 'boolean') set.needsAttention = req.body.needsAttention;
    await ChatConversation.db.update({ _id: conversation._id }, { $set: set });
    res.json({ conversation: await ChatConversation.findById(conversation._id) });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// POST /api/assistant/conversations/:id/reply  { text }
// Sends a staff reply. On WhatsApp it is delivered at once; replying also
// takes the conversation over from the bot until it is handed back.
router.post('/conversations/:id/reply', async (req, res) => {
  try {
    const text = typeof req.body.text === 'string' ? req.body.text.trim() : '';
    if (!text) return res.status(400).json({ message: 'text is required' });
    const conversation = await ChatConversation.findById(req.params.id);
    if (!conversation) return res.status(404).json({ message: 'Conversation not found' });

    let delivered = false;
    let deliveryError = null;
    if (conversation.channel === 'whatsapp') {
      try {
        await sendWhatsApp(conversation.contactId, text);
        delivered = true;
      } catch (err) {
        // WhatsApp refuses free-form messages more than 24 hours after the
        // customer's last message; a template is needed then.
        deliveryError = err.outsideWindow
          ? 'it is more than 24 hours since the customer last wrote, so WhatsApp only allows an approved template message. Contact them another way.'
          : err.message;
      }
    }
    if (conversation.channel === 'whatsapp' && !delivered) {
      return res.status(502).json({ message: `WhatsApp delivery failed: ${deliveryError}` });
    }

    const message = await ChatMessage.insert({
      conversationId: conversation._id,
      role: 'staff',
      text,
      staffName: staffName(req.user)
    });
    await ChatConversation.db.update({ _id: conversation._id }, {
      $set: {
        mode: 'human',
        needsAttention: false,
        lastMessageAt: message.createdAt,
        lastMessagePreview: text.slice(0, 140),
        updatedAt: message.createdAt
      },
      $inc: { messageCount: 1 }
    });
    res.status(201).json({
      message,
      delivered,
      note: conversation.channel === 'web'
        ? 'Website chats cannot receive replies after the visitor leaves; contact them by phone or email if they left details.'
        : undefined
    });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// ---- Knowledge (what the assistant has learned) ---------------------------

// GET /api/assistant/knowledge?status=suggested|active|archived
router.get('/knowledge', async (req, res) => {
  try {
    const query = ['suggested', 'active', 'archived'].includes(req.query.status) ? { status: req.query.status } : {};
    const items = await AssistantKnowledge.find(query).sort({ updatedAt: -1 });
    res.json({ items });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

const cleanKnowledge = (body) => {
  const out = {};
  if (typeof body.question === 'string') out.question = body.question.trim().slice(0, 500);
  if (typeof body.answer === 'string') out.answer = body.answer.trim().slice(0, 3000);
  if (['suggested', 'active', 'archived'].includes(body.status)) out.status = body.status;
  return out;
};

// POST /api/assistant/knowledge  { question, answer, status? }
router.post('/knowledge', async (req, res) => {
  try {
    const data = cleanKnowledge(req.body || {});
    if (!data.question) return res.status(400).json({ message: 'question is required' });
    if ((data.status || 'active') === 'active' && !data.answer) {
      return res.status(400).json({ message: 'An active entry needs an answer' });
    }
    const item = await AssistantKnowledge.insert({ status: 'active', ...data, source: 'staff' });
    assistant.clearKnowledgeCache();
    res.status(201).json({ item });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// PATCH /api/assistant/knowledge/:id  { question?, answer?, status? }
router.patch('/knowledge/:id', async (req, res) => {
  try {
    const item = await AssistantKnowledge.findById(req.params.id);
    if (!item) return res.status(404).json({ message: 'Entry not found' });
    const data = cleanKnowledge(req.body || {});
    const merged = { ...item, ...data };
    if (merged.status === 'active' && !merged.answer) {
      return res.status(400).json({ message: 'Add an answer before making the entry active' });
    }
    await AssistantKnowledge.db.update({ _id: item._id }, { $set: { ...data, updatedAt: new Date().toISOString() } });
    assistant.clearKnowledgeCache();
    res.json({ item: await AssistantKnowledge.findById(item._id) });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// DELETE /api/assistant/knowledge/:id
router.delete('/knowledge/:id', async (req, res) => {
  try {
    const n = await AssistantKnowledge.db.remove({ _id: req.params.id }, {});
    if (!n) return res.status(404).json({ message: 'Entry not found' });
    assistant.clearKnowledgeCache();
    res.json({ deleted: true });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

module.exports = router;
