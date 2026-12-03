// One-off data repair, safe to run on every start.
//
// GET /api/products/:id and GET /api/blog/:slug used to populate a document's
// references and then write the whole document back to count a view, which
// stored the referenced record (e.g. the full category object) in place of
// its id. Queries such as { category: <id> } then stopped matching, so viewed
// products vanished from category listings. Those routes are fixed; this puts
// the ids back on documents that were already damaged.

const REFERENCES = [
  { model: () => require('../models/Product'), fields: ['category'] },
  { model: () => require('../models/BlogPost'), fields: ['category', 'author'] }
];

const embeddedId = (value) =>
  value && typeof value === 'object' && !Array.isArray(value) && typeof value._id === 'string'
    ? value._id
    : null;

async function repairEmbeddedReferences({ logger = console } = {}) {
  const summary = {};

  for (const { model, fields } of REFERENCES) {
    const Model = model();
    const docs = await Model.db.find({});
    let repaired = 0;

    for (const doc of docs) {
      const $set = {};
      for (const field of fields) {
        const id = embeddedId(doc[field]);
        if (id) $set[field] = id;
      }
      if (Object.keys($set).length) {
        // Native NeDB $set: changes only these fields (MongoShim.update would
        // replace the whole document).
        await Model.db.update({ _id: doc._id }, { $set });
        repaired += 1;
      }
    }

    summary[Model.name] = repaired;
  }

  const total = Object.values(summary).reduce((a, b) => a + b, 0);
  if (total > 0) {
    logger.log(`Repaired embedded references: ${JSON.stringify(summary)}`);
  }
  return summary;
}

module.exports = { repairEmbeddedReferences, embeddedId };
