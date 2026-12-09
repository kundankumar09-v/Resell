/**
 * SCRUM-38 — Cross-seller duplicate gate: no single visual signal auto-blocks.
 *
 * A single high OpenCLIP similarity or a single high MobileNetV2 similarity
 * between two different sellers resolves to REVIEW, never BLOCK. Only
 * corroborating evidence reaches BLOCK: a copied image (D4 pHash) together
 * with a second matching signal, or a very strong physical-item match backed
 * by non-visual evidence.
 */

const request = require('supertest');
const mongoose = require('mongoose');

const { app, server } = require('../server');
const User = require('../models/User');
const Category = require('../models/Category');
const Product = require('../models/Product');
const { hashIndexFromVariants } = require('../services/duplicatePipeline');

const CLIP_DIM = 512;
const CNN_DIM = 1280;

const FAR_HASH_A = '0123456789abcdef';
const FAR_HASH_B = 'fedcba9876543210';
const NEAR_HASH_A = '0000000000000000';
const NEAR_HASH_B = '0000000000000003';

const clipVector = (seed) =>
  Array.from({ length: CLIP_DIM }, (_, i) => Math.sin((i + seed) / 17));
const cnnVector = (seed) =>
  Array.from({ length: CNN_DIM }, (_, i) => Math.cos((i + seed) / 29));

const extractToken = (res) => {
  const setCookie = res.headers['set-cookie'] || [];
  const cookie = setCookie.find((c) => c.startsWith('access_token='));
  return cookie ? cookie.split(';')[0].split('=')[1] : null;
};

describe('SCRUM-38 cross-seller duplicate gate never blocks on one visual signal', () => {
  let sellerA;
  let sellerB;
  let tokenA;
  let tokenB;
  let category;

  const createListing = async ({
    seller,
    title,
    description,
    hash,
    cnn = [],
    clip = [],
    model = '',
    status = 'active',
  }) => {
    const variants = [
      { transform: 'plain', value: hash },
      { transform: 'mirror', value: hash },
    ];
    const index = hashIndexFromVariants(variants);

    return Product.create({
      title,
      description,
      price: 100,
      originalPrice: 150,
      category: category._id,
      brand: 'Generic',
      model,
      condition: 'good',
      yearsUsed: 1,
      images: [
        {
          url: `http://x.com/${title}.jpg`,
          publicId: `pub-${title}`,
          isPrimary: true,
          perceptualHash: hash,
          cnnFeatures: cnn,
        },
      ],
      embedding: clip,
      seller: seller._id,
      status,
      aiAnalysis: {
        imageHashes: [hash, hash],
        hashVariants: index.hashVariants,
        hashBuckets: index.hashBuckets,
        rotationHashes: [],
        vflipHash: [],
        hashesUnverified: false,
      },
    });
  };

  const analyze = (productId, token) =>
    request(app)
      .post('/api/duplicates/analyze')
      .set('Cookie', `access_token=${token}`)
      .send({ productId: productId.toString() });

  afterAll(async () => {
    await server.close();
  });

  afterEach(async () => {
    const collections = mongoose.connection.collections;
    for (const key in collections) {
      await collections[key].deleteMany({});
    }
  });

  beforeEach(async () => {
    sellerA = await User.create({
      name: 'Gate Seller A',
      email: `gate-a-${Date.now()}-${Math.random()}@example.com`,
      password: 'password123',
      role: 'seller',
    });
    sellerB = await User.create({
      name: 'Gate Seller B',
      email: `gate-b-${Date.now()}-${Math.random()}@example.com`,
      password: 'password123',
      role: 'seller',
    });

    const loginA = await request(app)
      .post('/api/auth/login')
      .send({ email: sellerA.email, password: 'password123' });
    tokenA = extractToken(loginA);

    const loginB = await request(app)
      .post('/api/auth/login')
      .send({ email: sellerB.email, password: 'password123' });
    tokenB = extractToken(loginB);

    category = await Category.create({
      name: 'Gate Cat',
      slug: `gate-cat-${Date.now()}-${Math.random()}`,
      icon: 'box',
    });
  });

  it('resolves to REVIEW, not BLOCK, when only OpenCLIP similarity is high', async () => {
    const shared = clipVector(3);

    const listingA = await createListing({
      seller: sellerA,
      title: 'Vintage Film Camera 35mm',
      description: 'Mechanical 35mm camera with a fast 50mm lens and leather case.',
      hash: FAR_HASH_A,
      clip: shared,
    });

    await createListing({
      seller: sellerB,
      title: 'Vintage Film Camera 35mm',
      description: 'Mechanical 35mm camera with a fast 50mm lens and leather case.',
      hash: FAR_HASH_B,
      clip: shared,
    });

    const res = await analyze(listingA._id, tokenA).expect(200);
    const assessment = res.body.assessment;

    expect(assessment.clipSimilarity).toBeGreaterThanOrEqual(0.85);
    expect(assessment.imageCopyScore).toBe(0);
    expect(assessment.physicalItemScore).toBe(0);
    expect(assessment.corroborated).toBe(false);
    expect(assessment.decision).toBe('REVIEW');
    expect(assessment.decision).not.toBe('BLOCK');
  });

  it('resolves to REVIEW, not BLOCK, when only MobileNetV2 similarity is high', async () => {
    const shared = cnnVector(11);

    const listingA = await createListing({
      seller: sellerA,
      title: 'Cast Iron Skillet 10 inch',
      description: 'Pre-seasoned cast iron skillet, oven safe, bought new last year.',
      hash: FAR_HASH_A,
      cnn: shared,
    });

    await createListing({
      seller: sellerB,
      title: 'Cast Iron Skillet 10 inch',
      description: 'Pre-seasoned cast iron skillet, oven safe, bought new last year.',
      hash: FAR_HASH_B,
      cnn: shared,
    });

    const res = await analyze(listingA._id, tokenA).expect(200);
    const assessment = res.body.assessment;

    expect(assessment.physicalItemScore).toBeGreaterThanOrEqual(0.92);
    expect(assessment.imageCopyScore).toBe(0);
    expect(assessment.corroborated).toBe(false);
    expect(assessment.decision).toBe('REVIEW');
    expect(assessment.decision).not.toBe('BLOCK');
  });

  it('resolves to BLOCK when a copied image matches a second signal', async () => {
    const sharedCnn = cnnVector(5);
    const sharedClip = clipVector(9);

    const listingA = await createListing({
      seller: sellerA,
      title: 'Oak Dining Table Seats Six',
      description: 'Solid oak dining table in good condition, seats six comfortably.',
      hash: NEAR_HASH_A,
      cnn: sharedCnn,
      clip: sharedClip,
    });

    await createListing({
      seller: sellerB,
      title: 'Oak Dining Table Seats Six',
      description: 'Solid oak dining table in good condition, seats six comfortably.',
      hash: NEAR_HASH_B,
      cnn: sharedCnn,
      clip: sharedClip,
    });

    const res = await analyze(listingA._id, tokenA).expect(200);
    const assessment = res.body.assessment;

    expect(assessment.imageCopy.distance).toBeLessThanOrEqual(6);
    expect(assessment.imageCopyScore).toBeGreaterThanOrEqual(0.9);
    expect(assessment.physicalItemScore).toBeGreaterThanOrEqual(0.92);
    expect(assessment.clipSimilarity).toBeGreaterThanOrEqual(0.85);
    expect(assessment.decision).toBe('BLOCK');
  });

  it('resolves to BLOCK when a strong visual match is corroborated by non-visual evidence', async () => {
    const shared = cnnVector(17);
    const sharedDescription = 'Blue wool winter coat, size medium, worn twice.';

    const listingA = await createListing({
      seller: sellerA,
      title: 'Blue Wool Winter Coat',
      description: sharedDescription,
      hash: FAR_HASH_A,
      cnn: shared,
    });

    await createListing({
      seller: sellerA,
      title: 'Blue Wool Winter Coat',
      description: sharedDescription,
      hash: FAR_HASH_B,
      cnn: shared,
    });

    const res = await analyze(listingA._id, tokenA).expect(200);
    const assessment = res.body.assessment;

    expect(assessment.imageCopyScore).toBe(0);
    expect(assessment.physicalItemScore).toBeGreaterThanOrEqual(0.97);
    expect(assessment.evidence.sameSeller).toBe(true);
    expect(assessment.evidence.sameDescription).toBe(true);
    expect(assessment.corroborated).toBe(true);
    expect(assessment.decision).toBe('BLOCK');
  });
});
