// Tools the Mineazy assistant can call. Every tool reads or writes the shop's
// own data; prices and stock always come from the database, never from the
// model. Each executor returns a JSON-serialisable object.

const Product = require('../../models/Product');
const Category = require('../../models/Category');
const Order = require('../../models/Order');
const Quote = require('../../models/Quote');
const Page = require('../../models/Page');
const BlogPost = require('../../models/BlogPost');
const AssistantKnowledge = require('../../models/AssistantKnowledge');
const { SITE_URL } = require('./storeInfo');

const VAT_RATE = 0.155;
const CATALOG_TTL = 5 * 60 * 1000;
let catalogCache = null;

async function loadCatalog() {
  if (catalogCache && Date.now() - catalogCache.at < CATALOG_TTL) return catalogCache;
  const [products, categories] = await Promise.all([
    Product.find({ isActive: true }),
    Category.find({ isActive: true })
  ]);
  const categoryById = {};
  for (const c of categories) categoryById[c._id] = c;
  catalogCache = { products, categories, categoryById, at: Date.now() };
  return catalogCache;
}

function clearCatalogCache() { catalogCache = null; }

const stripHtml = (s) => String(s || '')
  .replace(/<[^>]*>/g, ' ')
  .replace(/&nbsp;/g, ' ')
  .replace(/&amp;/g, '&')
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"')
  .replace(/&#39;/g, "'")
  .replace(/\s+/g, ' ')
  .trim();

const truncate = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);
const money = (n) => Math.round(Number(n || 0) * 100) / 100;
const effectivePrice = (p) => (p.salePrice && p.salePrice < p.price ? p.salePrice : p.price);
const productUrl = (p) => `${SITE_URL}/product/${p._id}`;
const categoryId = (p) => (p.category && typeof p.category === 'object' ? p.category._id : p.category);

const phoneKey = (s) => String(s || '').replace(/\D/g, '').slice(-9);
const samePhone = (a, b) => phoneKey(a).length === 9 && phoneKey(a) === phoneKey(b);
const sameEmail = (a, b) => !!a && !!b && String(a).trim().toLowerCase() === String(b).trim().toLowerCase();

function productSummary(p, categoryById) {
  const cat = categoryById[categoryId(p)];
  return {
    id: p._id,
    name: stripHtml(p.name),
    sku: p.sku || undefined,
    price_usd: money(effectivePrice(p)),
    was_price_usd: p.salePrice && p.salePrice < p.price ? money(p.price) : undefined,
    in_stock: p.inStock !== false,
    category: cat ? cat.name : undefined,
    url: productUrl(p)
  };
}

function tokenize(s) {
  return stripHtml(s).toLowerCase().split(/[^a-z0-9.]+/).filter(t => t.length > 1);
}

function scoreProduct(p, terms, categoryById) {
  const name = stripHtml(p.name).toLowerCase();
  const sku = String(p.sku || '').toLowerCase();
  const cat = (categoryById[categoryId(p)] || {}).name || '';
  const tags = (p.tags || []).join(' ').toLowerCase();
  const desc = stripHtml(p.shortDescription || p.description).toLowerCase();
  let score = 0;
  for (const t of terms) {
    if (sku && sku === t) score += 20;
    if (name.includes(t)) score += name.split(/\s+/).includes(t) ? 6 : 4;
    if (cat.toLowerCase().includes(t)) score += 3;
    if (tags.includes(t)) score += 2;
    if (desc.includes(t)) score += 1;
  }
  if (score && p.featured) score += 1;
  if (score && p.inStock !== false) score += 1;
  return score;
}

// ---------------------------------------------------------------------------
// Tool definitions (sent to Claude)
// ---------------------------------------------------------------------------

const definitions = [
  {
    name: 'search_products',
    description: 'Search the Mineazy product catalog by keywords (product type, brand, size, part number or SKU). Use it before stating any price, stock level or product name, and to recommend products. Returns up to `limit` matches with live prices in USD (excluding VAT).',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keywords, e.g. "6205 bearing", "hard hat", "HDPE elbow 50mm".' },
        category: { type: 'string', description: 'Optional category name to restrict the search to.' },
        max_price_usd: { type: 'number', description: 'Optional upper price limit in USD.' },
        in_stock_only: { type: 'boolean', description: 'Only return products that are in stock.' },
        limit: { type: 'integer', description: 'Maximum results, 1-10. Default 6.' }
      },
      required: ['query'],
      additionalProperties: false
    }
  },
  {
    name: 'get_product_details',
    description: 'Get the full description, specifications, price and stock of one product, by the id returned from search_products or by SKU.',
    input_schema: {
      type: 'object',
      properties: {
        product_id: { type: 'string', description: 'Product id from search_products.' },
        sku: { type: 'string', description: 'Product SKU, if the customer gave one.' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'list_categories',
    description: 'List the product categories in the shop with how many active products each has.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'list_featured_products',
    description: 'List featured and popular products, optionally within one category. Use for general "what do you recommend" questions when the customer has no specific need yet.',
    input_schema: {
      type: 'object',
      properties: {
        category: { type: 'string', description: 'Optional category name.' },
        limit: { type: 'integer', description: 'Maximum results, 1-10. Default 6.' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'create_quotation',
    description: 'Create a formal quotation for the customer from catalog products. Prices come from the catalog; VAT at 15.5% is added. Only call this once the customer has confirmed the products and quantities they want and has given their name and at least one way to contact them (on WhatsApp their number is already known). The quotation is saved for the sales team, who confirm it.',
    input_schema: {
      type: 'object',
      properties: {
        customer_name: { type: 'string' },
        company: { type: 'string' },
        email: { type: 'string' },
        phone: { type: 'string', description: 'Leave out on WhatsApp; the sender number is used.' },
        delivery_location: { type: 'string', description: 'Town or site for delivery, if known.' },
        items: {
          type: 'array',
          description: 'Catalog products to quote.',
          items: {
            type: 'object',
            properties: {
              product_id: { type: 'string' },
              quantity: { type: 'integer' }
            },
            required: ['product_id', 'quantity'],
            additionalProperties: false
          }
        },
        custom_items: {
          type: 'array',
          description: 'Items the customer wants that are not in the catalog. The sales team prices these.',
          items: {
            type: 'object',
            properties: {
              description: { type: 'string' },
              quantity: { type: 'integer' }
            },
            required: ['description', 'quantity'],
            additionalProperties: false
          }
        },
        notes: { type: 'string', description: 'Anything else the sales team should know.' }
      },
      required: ['customer_name'],
      additionalProperties: false
    }
  },
  {
    name: 'track_order',
    description: 'Look up the status of an order by its order number (format ORD-YYYYMMDD-XXXXXX). On the website chat, the customer must also give the email or phone number used on the order; on WhatsApp the sender number is checked automatically.',
    input_schema: {
      type: 'object',
      properties: {
        order_number: { type: 'string' },
        email_or_phone: { type: 'string', description: 'Email or phone number on the order (website chat).' }
      },
      required: ['order_number'],
      additionalProperties: false
    }
  },
  {
    name: 'list_my_orders',
    description: 'WhatsApp only: list the recent orders placed with the customer\'s WhatsApp number.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'search_site_content',
    description: 'Search the Mineazy website pages and blog articles (guides, company information, policies, news). Use for questions the company facts and catalog do not answer.',
    input_schema: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
      additionalProperties: false
    }
  },
  {
    name: 'log_unanswered_question',
    description: 'Record a customer question you could not answer from the catalog, company facts, website content or staff-approved answers, so staff can add the answer. Call it before telling the customer you will check with the team.',
    input_schema: {
      type: 'object',
      properties: { question: { type: 'string', description: 'The question, rewritten to stand on its own.' } },
      required: ['question'],
      additionalProperties: false
    }
  },
  {
    name: 'request_human_agent',
    description: 'Hand the conversation to Mineazy staff. Use when the customer asks for a person, wants to change, cancel or complain about an order, asks for a discount or credit terms, or when you cannot help. After this, staff reply instead of you.',
    input_schema: {
      type: 'object',
      properties: { reason: { type: 'string', description: 'Short summary for staff of what the customer needs.' } },
      required: ['reason'],
      additionalProperties: false
    }
  }
];

// ---------------------------------------------------------------------------
// Executors
// ---------------------------------------------------------------------------

const clampLimit = (n, def = 6) => Math.min(Math.max(parseInt(n, 10) || def, 1), 10);

async function searchProducts(input) {
  const { products, categoryById, categories } = await loadCatalog();
  const terms = tokenize(input.query || '');
  if (!terms.length) return { results: [], note: 'Give at least one keyword.' };
  let wantedCat = null;
  if (input.category) {
    const c = input.category.toLowerCase();
    wantedCat = categories.find(x => String(x.name).toLowerCase() === c) ||
      categories.find(x => String(x.name).toLowerCase().includes(c));
  }
  const scored = [];
  for (const p of products) {
    if (wantedCat && categoryId(p) !== wantedCat._id) continue;
    if (input.in_stock_only && p.inStock === false) continue;
    if (input.max_price_usd && effectivePrice(p) > input.max_price_usd) continue;
    const s = scoreProduct(p, terms, categoryById);
    if (s > 0) scored.push([s, p]);
  }
  scored.sort((a, b) => b[0] - a[0]);
  const limit = clampLimit(input.limit);
  return {
    total_matches: scored.length,
    results: scored.slice(0, limit).map(([, p]) => productSummary(p, categoryById)),
    category_filter: wantedCat ? wantedCat.name : undefined
  };
}

async function getProductDetails(input) {
  const { products, categoryById } = await loadCatalog();
  let p = null;
  if (input.product_id) p = products.find(x => x._id === input.product_id);
  if (!p && input.sku) {
    const sku = String(input.sku).trim().toLowerCase();
    p = products.find(x => String(x.sku || '').toLowerCase() === sku);
  }
  if (!p) return { error: 'Product not found. Search for it first.' };
  const specs = p.specifications && typeof p.specifications === 'object' ? p.specifications : {};
  return {
    ...productSummary(p, categoryById),
    stock_quantity: typeof p.stockQuantity === 'number' && p.stockQuantity > 0 ? p.stockQuantity : undefined,
    description: truncate(stripHtml(p.description || p.shortDescription), 1500),
    specifications: Object.keys(specs).length ? specs : undefined,
    brand: p.brand || undefined,
    tags: (p.tags || []).length ? p.tags : undefined
  };
}

async function listCategories() {
  const { products, categories } = await loadCatalog();
  const counts = {};
  for (const p of products) counts[categoryId(p)] = (counts[categoryId(p)] || 0) + 1;
  return {
    categories: categories
      .map(c => ({ name: c.name, products: counts[c._id] || 0 }))
      .filter(c => c.products > 0)
      .sort((a, b) => b.products - a.products)
  };
}

async function listFeaturedProducts(input) {
  const { products, categoryById, categories } = await loadCatalog();
  let list = products.filter(p => p.inStock !== false);
  if (input.category) {
    const c = input.category.toLowerCase();
    const cat = categories.find(x => String(x.name).toLowerCase().includes(c));
    if (cat) list = list.filter(p => categoryId(p) === cat._id);
  }
  list.sort((a, b) => (b.featured ? 1 : 0) - (a.featured ? 1 : 0) || (b.viewCount || 0) - (a.viewCount || 0));
  return { results: list.slice(0, clampLimit(input.limit)).map(p => productSummary(p, categoryById)) };
}

async function createQuotation(input, ctx) {
  const { products, categoryById } = await loadCatalog();
  const items = Array.isArray(input.items) ? input.items.slice(0, 50) : [];
  const custom = Array.isArray(input.custom_items) ? input.custom_items.slice(0, 20) : [];
  if (!items.length && !custom.length) return { error: 'Add at least one item.' };
  if (!String(input.customer_name || '').trim()) return { error: 'The customer name is required.' };

  const phone = ctx.channel === 'whatsapp' ? ctx.contactId : (input.phone || '');
  if (!phone && !input.email) return { error: 'Ask the customer for an email address or phone number first.' };

  const processed = [];
  const lines = [];
  let subtotal = 0;
  for (const it of items) {
    const p = products.find(x => x._id === it.product_id);
    const qty = Math.min(Math.max(parseInt(it.quantity, 10) || 0, 1), 100000);
    if (!p) return { error: `Product ${it.product_id} not found. Search again and use the id from the results.` };
    const unit = money(effectivePrice(p));
    const total = money(unit * qty);
    subtotal += total;
    processed.push({ product: p._id, quantity: qty, unitPrice: unit, totalPrice: total });
    lines.push({ name: stripHtml(p.name), sku: p.sku || undefined, quantity: qty, unit_price_usd: unit, line_total_usd: total, category: (categoryById[categoryId(p)] || {}).name });
  }
  for (const it of custom) {
    const qty = Math.min(Math.max(parseInt(it.quantity, 10) || 0, 1), 100000);
    processed.push({ quantity: qty, unitPrice: 0, totalPrice: 0, customItem: { name: truncate(String(it.description || ''), 200), description: 'Requested via chat; to be priced by sales' } });
    lines.push({ name: truncate(String(it.description || ''), 200), quantity: qty, unit_price_usd: 'to be confirmed by sales' });
  }
  subtotal = money(subtotal);
  const tax = money(subtotal * VAT_RATE);
  const total = money(subtotal + tax);
  const nameParts = String(input.customer_name).trim().split(/\s+/);
  const quote = await Quote.insert({
    user: null,
    customerInfo: {
      firstName: nameParts[0],
      lastName: nameParts.slice(1).join(' '),
      email: input.email || '',
      phone,
      company: input.company || ''
    },
    items: processed,
    subtotal,
    tax,
    total,
    status: 'pending',
    source: ctx.channel === 'whatsapp' ? 'whatsapp_assistant' : 'web_assistant',
    conversationId: ctx.conversationId,
    deliveryLocation: input.delivery_location || '',
    notes: input.notes || '',
    validUntil: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
  });
  ctx.quotesCreated.push(quote.quoteNumber);
  return {
    quote_number: quote.quoteNumber,
    lines,
    subtotal_usd: subtotal,
    vat_usd: tax,
    total_usd: total,
    has_items_to_be_priced: custom.length > 0,
    valid_until: quote.validUntil,
    next_step: 'The sales team reviews the quotation and contacts the customer to confirm stock, delivery and payment.'
  };
}

function orderSummary(o) {
  return {
    order_number: o.orderNumber,
    placed: o.createdAt,
    status: o.status,
    payment_status: o.paymentStatus,
    payment_method: o.paymentMethod || undefined,
    total_usd: money(o.total),
    items: (o.items || []).slice(0, 15).map(i => ({ name: stripHtml(i.name || (i.product && i.product.name) || 'Item'), quantity: i.quantity })),
    tracking_number: o.trackingNumber || undefined,
    can_be_cancelled: !['shipped', 'delivered', 'cancelled'].includes(o.status)
  };
}

async function trackOrder(input, ctx) {
  const num = String(input.order_number || '').trim().toUpperCase();
  const order = num ? await Order.findOne({ orderNumber: num }) : null;
  const info = (order && order.customerInfo) || {};
  const shipPhone = order && order.shippingAddress && order.shippingAddress.phone;
  let verified = false;
  if (order) {
    if (ctx.channel === 'whatsapp') {
      verified = samePhone(ctx.contactId, info.phone) || samePhone(ctx.contactId, shipPhone);
    }
    const given = String(input.email_or_phone || '').trim();
    if (!verified && given) {
      verified = sameEmail(given, info.email) || samePhone(given, info.phone) || samePhone(given, shipPhone);
    }
  }
  // Same answer for "not found" and "details don't match", so order numbers
  // can't be probed.
  if (!order || !verified) {
    return {
      found: false,
      note: ctx.channel === 'whatsapp'
        ? 'No order with that number is linked to this WhatsApp number. Ask the customer to check the number, or for the email address used on the order.'
        : 'No order matches that number and email/phone. Ask the customer to check both.'
    };
  }
  return { found: true, order: orderSummary(order) };
}

async function listMyOrders(input, ctx) {
  if (ctx.channel !== 'whatsapp') {
    return { error: 'Only available on WhatsApp. On the website, ask for the order number and email, or point the customer to https://www.mineazy.co.zw/orders.' };
  }
  const all = await Order.find({}).sort({ createdAt: -1 });
  const mine = all.filter(o => samePhone(ctx.contactId, (o.customerInfo || {}).phone) ||
    samePhone(ctx.contactId, o.shippingAddress && o.shippingAddress.phone));
  return { orders: mine.slice(0, 5).map(orderSummary), total: mine.length };
}

async function searchSiteContent(input) {
  const terms = tokenize(input.query || '');
  if (!terms.length) return { results: [] };
  const [pages, posts] = await Promise.all([
    Page.find({ isPublished: true }),
    BlogPost.find({ status: 'published' })
  ]);
  const docs = [
    ...pages.map(p => ({ kind: 'page', title: p.title, text: stripHtml(p.content), url: `${SITE_URL}/${p.slug}` })),
    ...posts.map(p => ({ kind: 'blog', title: p.title, text: stripHtml(p.content || p.excerpt), url: `${SITE_URL}/blog/${p.slug}` }))
  ];
  const scored = docs.map(d => {
    const title = String(d.title || '').toLowerCase();
    const body = d.text.toLowerCase();
    let s = 0;
    for (const t of terms) { if (title.includes(t)) s += 3; if (body.includes(t)) s += 1; }
    return [s, d];
  }).filter(([s]) => s > 0).sort((a, b) => b[0] - a[0]).slice(0, 3);
  return {
    results: scored.map(([, d]) => {
      const idx = Math.max(0, d.text.toLowerCase().indexOf(terms[0]) - 300);
      return { kind: d.kind, title: d.title, url: d.url, excerpt: truncate(d.text.slice(idx), 1500) };
    })
  };
}

async function logUnansweredQuestion(input, ctx) {
  const question = truncate(String(input.question || '').trim(), 500);
  if (!question) return { logged: false };
  const existing = await AssistantKnowledge.findOne({ question, status: 'suggested' });
  if (existing) {
    await AssistantKnowledge.db.update({ _id: existing._id }, { $inc: { timesAsked: 1 }, $set: { updatedAt: new Date().toISOString() } });
  } else {
    await AssistantKnowledge.insert({ question, status: 'suggested', source: 'assistant', conversationId: ctx.conversationId });
  }
  return { logged: true };
}

async function requestHumanAgent(input, ctx) {
  ctx.handover = truncate(String(input.reason || 'Customer asked for staff'), 300);
  return {
    handed_over: true,
    note: 'Staff have been notified and will reply in this chat during business hours (Mon–Fri 8:00–17:00, Sat 8:00–12:00). Tell the customer this, and give the main phone number for anything urgent.'
  };
}

const executors = {
  search_products: searchProducts,
  get_product_details: getProductDetails,
  list_categories: listCategories,
  list_featured_products: listFeaturedProducts,
  create_quotation: createQuotation,
  track_order: trackOrder,
  list_my_orders: listMyOrders,
  search_site_content: searchSiteContent,
  log_unanswered_question: logUnansweredQuestion,
  request_human_agent: requestHumanAgent
};

async function runTool(name, input, ctx) {
  const fn = executors[name];
  if (!fn) return { error: `Unknown tool ${name}` };
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'Tool input must be an object.' };
  return fn(input, ctx);
}

module.exports = { definitions, runTool, loadCatalog, clearCatalogCache, samePhone, stripHtml };
