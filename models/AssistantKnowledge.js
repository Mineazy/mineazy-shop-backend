const MongoShim = require('../utils/mongoshim');

// What the assistant learns from customer interactions.
// - status 'suggested': a question the assistant could not answer, logged
//   automatically for staff to review.
// - status 'active': a staff-approved answer, added to the assistant's
//   instructions so it can answer the same question next time.
// - status 'archived': kept for reference, not used.
const AssistantKnowledge = new MongoShim('assistantknowledge', {
  timestamps: true,
  fields: {
    question: { default: '' },
    answer: { default: '' },
    status: { default: 'suggested' },
    source: { default: 'staff' },         // 'staff' | 'assistant'
    conversationId: { default: '' },
    timesAsked: { default: 1 }
  }
});

module.exports = AssistantKnowledge;
