const express = require('express');
const request = require('supertest');

// Real models and MongoShim on in-memory datastores: data/ is never touched.
jest.mock('nedb-promises', () => {
  const actual = jest.requireActual('nedb-promises');
  return { create: () => actual.create({ inMemoryOnly: true }) };
});

jest.mock('../middleware/auth', () => ({
  auth: (req, res) => res.status(401).json({ message: 'No token' }),
  optionalAuth: (req, res, next) => next(),
  authorize: () => (req, res, next) => next()
}));

const Product = require('../models/Product');
const Category = require('../models/Category');
const BlogPost = require('../models/BlogPost');
const BlogCategory = require('../models/BlogCategory');
const User = require('../models/User');
const productRoutes = require('../routes/products');
const blogRoutes = require('../routes/blog');
const { repairEmbeddedReferences } = require('../utils/repairReferences');

const app = express();
app.use(express.json());
app.use('/api/products', productRoutes);
app.use('/api/blog', blogRoutes);

const quiet = { log: () => {} };

beforeEach(async () => {
  await Promise.all([Product, Category, BlogPost, BlogCategory, User].map((m) => m.remove({})));
});

describe('product views', () => {
  let category;
  let product;

  beforeEach(async () => {
    category = await Category.insert({ name: 'WORKSHOP', slug: 'workshop', isActive: true });
    product = await Product.insert({
      name: 'Bench Vice', sku: 'WS-1', price: 10, category: category._id,
      isActive: true, inStock: true, stockQuantity: 5, viewCount: 0
    });
  });

  it('counts the view without storing the populated category', async () => {
    const res = await request(app).get(`/api/products/${product._id}`);

    expect(res.status).toBe(200);
    expect(res.body.category).toMatchObject({ name: 'WORKSHOP' }); // populated in the response
    expect(res.body.viewCount).toBe(1);

    const stored = await Product.findById(product._id);
    expect(stored.category).toBe(category._id); // still the id in the database
    expect(stored.viewCount).toBe(1);
  });

  it('keeps a viewed product in its category listing', async () => {
    await request(app).get(`/api/products/${product._id}`);
    await request(app).get(`/api/products/${product.slug || product._id}`);

    const res = await request(app).get('/api/products').query({ category: category._id, inStock: 'true' });
    expect(res.body.pagination.totalProducts).toBe(1);
    expect(res.body.products[0].name).toBe('Bench Vice');
  });
});

describe('blog post views', () => {
  it('counts the view without storing populated author or category', async () => {
    const author = await User.insert({ firstName: 'Ada', lastName: 'Admin', email: 'a@example.test', role: 'content_manager' });
    const blogCategory = await BlogCategory.insert({ name: 'News' });
    const post = await BlogPost.insert({ title: 'Hello', status: 'published', author: author._id, category: blogCategory._id });

    const res = await request(app).get(`/api/blog/posts/${post.slug}`);
    expect(res.status).toBe(200);
    expect(res.body.author).toMatchObject({ firstName: 'Ada' });

    const stored = await BlogPost.findById(post._id);
    expect(stored.author).toBe(author._id);
    expect(stored.category).toBe(blogCategory._id);
    expect(stored.viewCount).toBe(1);
  });
});

describe('repairEmbeddedReferences', () => {
  it('puts ids back where populated objects were stored, and leaves the rest alone', async () => {
    const cat = await Category.insert({ name: 'CHEMICALS', slug: 'chemicals' });
    const damaged = await Product.insert({
      name: 'Caustic Soda', sku: 'CH-1', price: 5, isActive: true, inStock: true, stockQuantity: 3,
      viewCount: 7,
      category: { _id: cat._id, name: 'CHEMICALS', slug: 'chemicals', isActive: true, parent: null }
    });
    const healthy = await Product.insert({ name: 'Lime', sku: 'CH-2', price: 3, category: cat._id, isActive: true });
    const noCategory = await Product.insert({ name: 'Loose', sku: 'X-1', price: 1, category: null, isActive: true });

    const author = await User.insert({ firstName: 'B', email: 'b@example.test' });
    const post = await BlogPost.insert({
      title: 'Damaged post', status: 'published',
      author: { _id: author._id, firstName: 'B' },
      category: { _id: 'c'.repeat(24), name: 'News' }
    });

    const { updatedAt } = await Product.findById(damaged._id);
    const summary = await repairEmbeddedReferences({ logger: quiet });
    expect(summary).toEqual({ products: 1, blogposts: 1 });

    const fixed = await Product.findById(damaged._id);
    expect(fixed.category).toBe(cat._id);
    expect(fixed).toMatchObject({ name: 'Caustic Soda', viewCount: 7, stockQuantity: 3, updatedAt });
    expect((await Product.findById(healthy._id)).category).toBe(cat._id);
    expect((await Product.findById(noCategory._id)).category).toBeNull();

    const fixedPost = await BlogPost.findById(post._id);
    expect(fixedPost.author).toBe(author._id);
    expect(fixedPost.category).toBe('c'.repeat(24));

    // The repaired product shows up in its category again
    const res = await request(app).get('/api/products').query({ category: cat._id });
    expect(res.body.pagination.totalProducts).toBe(2);

    // Running it again changes nothing
    expect(await repairEmbeddedReferences({ logger: quiet })).toEqual({ products: 0, blogposts: 0 });
  });
});
