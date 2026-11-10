const request = require('supertest');
const mongoose = require('mongoose');
const { app, server } = require('../server');
const Product = require('../models/Product');
const Category = require('../models/Category');
const AuditLog = require('../models/AuditLog');
const { createUser } = require('./helpers');

describe('Duplicate assessment and deterministic pricing APIs', () => {
  let seller;
  let buyer;
  let admin;
  let category;
  let product;

  beforeEach(async () => {
    seller = await createUser({ role: 'seller' });
    buyer = await createUser({ role: 'buyer' });
    admin = await createUser({ role: 'admin' });
    category = await Category.create({
      name: 'Electronics',
      slug: `electronics-${Date.now()}`,
      icon: 'smartphone',
    });
    product = await Product.create({
      title: 'Used phone',
      description: 'Phone in good condition',
      price: 500,
      originalPrice: 1000,
      currencyCode: 'INR',
      category: category._id,
      seller: seller.user._id,
      images: [{ url: 'https://example.com/phone.jpg', publicId: 'phone' }],
      aiAnalysis: {
        duplicateAssessment: {
          decision: 'REVIEW',
          reviewStatus: 'pending',
          assessedAt: new Date(),
          reasons: ['Potential image match'],
        },
      },
    });
  });

  afterAll(async () => {
    await server.close();
  });

  afterEach(async () => {
    const collections = mongoose.connection.collections;
    for (const key in collections) {
      await collections[key].deleteMany({});
    }
  });

  it('limits duplicate assessment reads to the owner or an admin', async () => {
    await request(app)
      .get(`/api/duplicates/${product._id}`)
      .set('Authorization', `Bearer ${seller.token}`)
      .expect(200);

    await request(app)
      .get(`/api/duplicates/${product._id}`)
      .set('Authorization', `Bearer ${buyer.token}`)
      .expect(403);

    const adminResponse = await request(app)
      .get(`/api/duplicates/${product._id}`)
      .set('Authorization', `Bearer ${admin.token}`)
      .expect(200);
    expect(adminResponse.body.assessment.decision).toBe('REVIEW');
  });

  it('allows only an admin to review and audit a duplicate assessment', async () => {
    await request(app)
      .patch(`/api/duplicates/${product._id}/review`)
      .set('Authorization', `Bearer ${seller.token}`)
      .send({ status: 'confirmed_duplicate' })
      .expect(403);

    const response = await request(app)
      .patch(`/api/duplicates/${product._id}/review`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ status: 'not_duplicate', note: 'Different physical item' })
      .expect(200);

    expect(response.body.assessment.reviewStatus).toBe('not_duplicate');
    expect(response.body.assessment.reviewNote).toBe('Different physical item');
    expect(await AuditLog.countDocuments({
      action: 'duplicate_assessment_reviewed',
      target: product._id,
    })).toBe(1);
  });

  it('returns a deterministic heuristic recommendation from the pricing API', async () => {
    const response = await request(app)
      .post('/api/pricing/recommend')
      .set('Authorization', `Bearer ${seller.token}`)
      .send({
        category: category._id.toString(),
        brand: 'Apple',
        originalPrice: 1000,
        yearsUsed: 1,
        condition: 'good',
        currencyCode: 'INR',
      })
      .expect(200);

    expect(response.body.success).toBe(true);
    expect(response.body.source).toBe('heuristic');
    expect(response.body.recommendedPrice).toBeGreaterThan(0);
    expect(response.body.breakdown.annualDepreciationRate).toBe(0.18);
  });
});
