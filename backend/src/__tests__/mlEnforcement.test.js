/**
 * SCRUM-40 — Active ML enforcement.
 *
 * DupDetect v2 shadow/enforce gating, the §3.1 cross-seller block invariant,
 * the silent fallback to the local four-layer duplicate pipeline, and the
 * fraud v2 max-fusion with public risk-factor redaction.
 */

const path = require('path');
const fs = require('fs');

const request = require('supertest');

const CLIP_EMBEDDING_DIM = 512;

const mockClipVector = Array.from({ length: CLIP_EMBEDDING_DIM }, (_, i) => Math.sin(i / 17));

jest.mock('../services/imageClassifier', () => {
  const actual = jest.requireActual('../services/imageClassifier');
  return {
    ...actual,
    analyzeDetectedObjects: jest.fn(async () => ({ objects: [], imageWidth: 0, imageHeight: 0 })),
    extractMobileNetFeatures: jest.fn(async () => null),
  };
});

jest.mock('../services/mlClient', () => ({
  getEmbedding: jest.fn(async () => mockClipVector),
  getTextEmbedding: jest.fn(async () => null),
  estimatePrice: jest.fn(async () => null),
  blendWithMl: jest.fn((local) => local),
  checkFraud: jest.fn(async () => ({
    fraudScore: 0,
    riskLevel: 'low',
    isFlagged: false,
    statusRecommendation: 'active',
    fraudReasons: [],
  })),
  checkHealth: jest.fn(async () => false),
}));

jest.mock('../services/dupClient', () => {
  const actual = jest.requireActual('../services/dupClient');
  return {
    ...actual,
    queryDuplicate: jest.fn(async () => null),
    addListing: jest.fn(async () => null),
    deleteListing: jest.fn(async () => null),
    logShadowVerdict: jest.fn(),
    checkHealth: jest.fn(async () => false),
  };
});

const dupClient = require('../services/dupClient');
const { fuseFraudScores, redactRiskAssessment } = require('../services/fraudDetection');
const { assessDuplicate } = require('../services/duplicatePipeline');
const Product = require('../models/Product');
const Category = require('../models/Category');
const User = require('../models/User');
const { handleImageJob } = require('../workers/imageProcessor');
const { app, server } = require('../server');

const SEED_IMAGE = path.resolve(
  __dirname,
  '..',
  '..',
  'public',
  'seed-images',
  'dumbbells-pair.jpg'
);

const CORROBORATED_BLOCK_VERDICT = {
  decision: 'block',
  score: 0.94,
  match: 'listing-42',
  reasons: ['hash_hit', 'embedding_above_block'],
};

const SINGLE_SIGNAL_BLOCK_VERDICT = {
  decision: 'block',
  score: 0.91,
  match: 'listing-43',
  reasons: ['embedding_above_block'],
};

const TOMBSTONE_BLOCK_VERDICT = {
  decision: 'block',
  score: 0.97,
  match: 'listing-44',
  reasons: ['repost_after_delete', 'hash=true', 'sim=0.981'],
};

const IDENTIFIER_BLOCK_VERDICT = {
  decision: 'block',
  score: 0.88,
  match: 'listing-45',
  reasons: ['identifier_match', 'sim=0.884'],
};

const REVIEW_VERDICT = {
  decision: 'review',
  score: 0.42,
  match: 'listing-46',
  reasons: ['embedding_in_review_band'],
};

const extractToken = (res) => {
  const setCookie = res.headers['set-cookie'] || [];
  const cookie = setCookie.find((entry) => entry.startsWith('access_token='));
  return cookie ? cookie.split(';')[0].split('=')[1] : null;
};

const setShadow = (shadow, allowBlock) => {
  process.env.DUPDETECT_SHADOW = shadow ? 'true' : 'false';
  process.env.DUPDETECT_ALLOW_BLOCK = allowBlock ? 'true' : 'false';
};

describe('SCRUM-40 active ML enforcement', () => {
  const originalShadow = process.env.DUPDETECT_SHADOW;
  const originalAllowBlock = process.env.DUPDETECT_ALLOW_BLOCK;

  afterEach(() => {
    if (originalShadow === undefined) delete process.env.DUPDETECT_SHADOW;
    else process.env.DUPDETECT_SHADOW = originalShadow;
    if (originalAllowBlock === undefined) delete process.env.DUPDETECT_ALLOW_BLOCK;
    else process.env.DUPDETECT_ALLOW_BLOCK = originalAllowBlock;
    jest.clearAllMocks();
  });

  afterAll(async () => {
    await server.close();
  });

  describe('DupDetect v2 decision resolution', () => {
    it('keeps the local decision in shadow mode', () => {
      setShadow(true, false);

      const allowResolution = dupClient.resolveDuplicateDecision({
        verdict: CORROBORATED_BLOCK_VERDICT,
        localDecision: 'ALLOW',
      });

      expect(allowResolution.decision).toBe('ALLOW');
      expect(allowResolution.shadowed).toBe(true);
      expect(allowResolution.enforced).toBe(false);
      expect(allowResolution.reasons).toEqual([]);

      const reviewResolution = dupClient.resolveDuplicateDecision({
        verdict: CORROBORATED_BLOCK_VERDICT,
        localDecision: 'REVIEW',
      });

      expect(reviewResolution.decision).toBe('REVIEW');
      expect(reviewResolution.enforced).toBe(false);
    });

    it('caps a corroborated remote block at review while blocks are disallowed', () => {
      setShadow(false, false);

      const resolution = dupClient.resolveDuplicateDecision({
        verdict: CORROBORATED_BLOCK_VERDICT,
        localDecision: 'ALLOW',
      });

      expect(resolution.decision).toBe('REVIEW');
      expect(resolution.remoteDecision).toBe('BLOCK');
      expect(resolution.remoteDecisionEffective).toBe('REVIEW');
      expect(resolution.capped).toBe(true);
      expect(resolution.downgraded).toBe(false);
      expect(resolution.enforced).toBe(false);
    });

    it('promotes a remote review to review when blocks are disallowed', () => {
      setShadow(false, false);

      const resolution = dupClient.resolveDuplicateDecision({
        verdict: REVIEW_VERDICT,
        localDecision: 'ALLOW',
      });

      expect(resolution.decision).toBe('REVIEW');
      expect(resolution.invariantSatisfied).toBe(true);
    });

    it('permits a corroborated two-signal block when blocks are allowed', () => {
      setShadow(false, true);

      const resolution = dupClient.resolveDuplicateDecision({
        verdict: CORROBORATED_BLOCK_VERDICT,
        localDecision: 'ALLOW',
      });

      expect(resolution.decision).toBe('BLOCK');
      expect(resolution.enforced).toBe(true);
      expect(resolution.corroboratingSignals).toEqual(['hash', 'embedding']);
      expect(resolution.invariantSatisfied).toBe(true);
    });

    it('downgrades a single-signal cross-seller block to review', () => {
      setShadow(false, true);

      const resolution = dupClient.resolveDuplicateDecision({
        verdict: SINGLE_SIGNAL_BLOCK_VERDICT,
        localDecision: 'ALLOW',
      });

      expect(resolution.decision).toBe('REVIEW');
      expect(resolution.downgraded).toBe(true);
      expect(resolution.enforced).toBe(false);
      expect(resolution.invariantSatisfied).toBe(false);
      expect(resolution.corroboratingSignals).toEqual(['embedding']);
    });

    it('permits a repost-after-delete tombstone block', () => {
      setShadow(false, true);

      const resolution = dupClient.resolveDuplicateDecision({
        verdict: TOMBSTONE_BLOCK_VERDICT,
        localDecision: 'ALLOW',
      });

      expect(resolution.decision).toBe('BLOCK');
      expect(resolution.invariantSatisfied).toBe(true);
    });

    it('permits an identifier match with visual support', () => {
      setShadow(false, true);

      const resolution = dupClient.resolveDuplicateDecision({
        verdict: IDENTIFIER_BLOCK_VERDICT,
        localDecision: 'ALLOW',
      });

      expect(resolution.decision).toBe('BLOCK');
      expect(resolution.invariantSatisfied).toBe(true);
    });

    it('falls back to the local decision when the remote verdict is unavailable', () => {
      setShadow(false, true);

      const resolution = dupClient.resolveDuplicateDecision({
        verdict: null,
        localDecision: 'REVIEW',
      });

      expect(resolution.decision).toBe('REVIEW');
      expect(resolution.remoteDecision).toBeNull();
      expect(resolution.source).toBe('local-fallback');
      expect(resolution.enforced).toBe(false);
    });

    it('merges decisions by the rank ALLOW < REVIEW < BLOCK', () => {
      expect(dupClient.mergeDecisions('ALLOW', 'REVIEW')).toBe('REVIEW');
      expect(dupClient.mergeDecisions('REVIEW', 'BLOCK')).toBe('BLOCK');
      expect(dupClient.mergeDecisions('BLOCK', 'REVIEW')).toBe('BLOCK');
      expect(dupClient.mergeDecisions('ALLOW', 'ALLOW')).toBe('ALLOW');
    });
  });

  describe('image worker duplicate enforcement', () => {
    let categoryId;
    let sellerId;

    beforeAll(async () => {
      const category = await Category.create({
        name: `SCRUM40 ${Date.now()}`,
        slug: `scrum40-${Date.now()}`,
      });
      categoryId = category._id;
      const seller = await User.create({
        name: 'SCRUM40 Seller',
        email: `scrum40-${Date.now()}@example.com`,
        password: 'password123',
      });
      sellerId = seller._id;
    });

    beforeEach(async () => {
      await Product.deleteMany({});
      dupClient.queryDuplicate.mockReset();
      dupClient.queryDuplicate.mockResolvedValue(null);
    });

    const createProduct = async (title) =>
      Product.create({
        title,
        description: 'Adjustable dumbbells, sold as a pair.',
        price: 120,
        originalPrice: 200,
        category: categoryId,
        brand: 'Generic',
        condition: 'good',
        yearsUsed: 1,
        images: [{ url: 'https://example.com/dumbbells.jpg', publicId: 'scrum40', isPrimary: true }],
        seller: sellerId,
        status: 'active',
      });

    const runWorker = async (product, buffer) =>
      handleImageJob({
        name: 'analyze-product',
        data: {
          productId: product._id.toString(),
          images: [{ url: product.images[0].url, publicId: product.images[0].publicId, buffer }],
          productData: {
            title: product.title,
            description: product.description,
            price: product.price,
            originalPrice: product.originalPrice,
            category: categoryId.toString(),
            brand: product.brand,
            condition: product.condition,
            yearsUsed: product.yearsUsed,
            specifications: [],
            seller: sellerId.toString(),
          },
        },
      });

    it('falls back to the local duplicate assessment when the remote service is unreachable', async () => {
      setShadow(false, true);
      const connectionRefused = new Error('connect ECONNREFUSED 127.0.0.1:8100');
      connectionRefused.code = 'ECONNREFUSED';
      dupClient.queryDuplicate.mockRejectedValue(connectionRefused);

      const product = await createProduct('Dumbbells fallback');
      const buffer = fs.readFileSync(SEED_IMAGE);
      const result = await runWorker(product, buffer);

      expect(result?.success).toBe(true);

      const expected = await assessDuplicate({ product: await Product.findById(product._id) });
      const stored = await Product.findById(product._id);

      expect(stored.aiAnalysis.duplicateAssessment).toBeTruthy();
      expect(stored.aiAnalysis.duplicateAssessment.decision).toBe(expected.decision);
      expect(stored.aiAnalysis.duplicateAssessment.assessedAt).toBeTruthy();
      expect(stored.status).not.toBe('pendingReview');
    }, 120000);

    it('falls back to the local duplicate assessment when the remote query times out', async () => {
      setShadow(false, true);
      const timeoutError = new Error('timeout of 15000ms exceeded');
      timeoutError.code = 'ECONNABORTED';
      dupClient.queryDuplicate.mockRejectedValue(timeoutError);

      const product = await createProduct('Dumbbells timeout');
      const buffer = fs.readFileSync(SEED_IMAGE);
      const result = await runWorker(product, buffer);

      expect(result?.success).toBe(true);

      const expected = await assessDuplicate({ product: await Product.findById(product._id) });
      const stored = await Product.findById(product._id);

      expect(stored.aiAnalysis.duplicateAssessment.decision).toBe(expected.decision);
      expect(stored.status).not.toBe('pendingReview');
    }, 120000);

    it('holds a corroborated remote block for moderation when blocks are allowed', async () => {
      setShadow(false, true);
      dupClient.queryDuplicate.mockResolvedValue(CORROBORATED_BLOCK_VERDICT);

      const product = await createProduct('Dumbbells corroborated');
      const buffer = fs.readFileSync(SEED_IMAGE);
      await runWorker(product, buffer);

      const stored = await Product.findById(product._id);

      expect(stored.aiAnalysis.duplicateAssessment.decision).toBe('BLOCK');
      expect(stored.aiAnalysis.duplicateAssessment.reasons).toEqual(
        expect.arrayContaining(['dupdetect-v2: hash_hit', 'dupdetect-v2: embedding_above_block'])
      );
      expect(stored.status).toBe('pendingReview');
      expect(stored.isFlagged).toBe(true);
      expect(stored.flagReason).not.toMatch(/hash_hit|embedding_above_block/);
    }, 120000);

    it('caps a corroborated remote block at review when blocks are disallowed', async () => {
      setShadow(false, false);
      dupClient.queryDuplicate.mockResolvedValue(CORROBORATED_BLOCK_VERDICT);

      const product = await createProduct('Dumbbells capped');
      const buffer = fs.readFileSync(SEED_IMAGE);
      await runWorker(product, buffer);

      const stored = await Product.findById(product._id);

      expect(stored.aiAnalysis.duplicateAssessment.decision).toBe('REVIEW');
      expect(stored.aiAnalysis.duplicateAssessment.reviewStatus).toBe('pending');
      expect(stored.status).not.toBe('pendingReview');
      expect(stored.isFlagged).toBe(false);
    }, 120000);

    it('keeps the local decision when shadow mode is enabled', async () => {
      setShadow(true, true);
      dupClient.queryDuplicate.mockResolvedValue(CORROBORATED_BLOCK_VERDICT);

      const product = await createProduct('Dumbbells shadow');
      const buffer = fs.readFileSync(SEED_IMAGE);
      await runWorker(product, buffer);

      const expected = await assessDuplicate({ product: await Product.findById(product._id) });
      const stored = await Product.findById(product._id);

      expect(stored.aiAnalysis.duplicateAssessment.decision).toBe(expected.decision);
      expect(stored.aiAnalysis.duplicateAssessment.reasons.join(' ')).not.toMatch(/dupdetect-v2/);
      expect(stored.status).not.toBe('pendingReview');
      expect(stored.isFlagged).toBe(false);
      expect(dupClient.logShadowVerdict).toHaveBeenCalled();
    }, 120000);
  });

  describe('fraud v2 fusion and public risk redaction', () => {
    let sellerToken;
    let adminToken;
    let productId;

    beforeAll(async () => {
      const seller = await User.create({
        name: 'SCRUM40 Risk Seller',
        email: `scrum40-risk-${Date.now()}@example.com`,
        password: 'password123',
        role: 'seller',
      });
      const admin = await User.create({
        name: 'SCRUM40 Risk Admin',
        email: `scrum40-admin-${Date.now()}@example.com`,
        password: 'password123',
        role: 'admin',
      });
      const category = await Category.create({
        name: `SCRUM40 Risk ${Date.now()}`,
        slug: `scrum40-risk-${Date.now()}`,
      });
      const product = await Product.create({
        title: 'Risk fixture',
        description: 'A listing used for the redaction assertions.',
        price: 120,
        originalPrice: 200,
        category: category._id,
        condition: 'good',
        yearsUsed: 1,
        images: [{ url: 'https://example.com/risk.jpg', publicId: 'scrum40-risk', isPrimary: true }],
        seller: seller._id,
        status: 'active',
        aiAnalysis: {
          riskAssessment: {
            riskScore: 45,
            riskLevel: 'medium',
            factors: ['Price is suspiciously low (<15% of original price)'],
            riskFactorCategories: ['pricing_anomaly'],
            assessedAt: new Date(),
          },
        },
      });
      productId = product._id;

      const sellerRes = await request(app)
        .post('/api/auth/login')
        .send({ email: seller.email, password: 'password123' });
      sellerToken = extractToken(sellerRes);

      const adminRes = await request(app)
        .post('/api/auth/login')
        .send({ email: admin.email, password: 'password123' });
      adminToken = extractToken(adminRes);
    });

    it('fuses the heuristic score with the v2 probability by maximum', () => {
      const fused = fuseFraudScores({ v1RiskScore: 42, v2FraudProbability: 0.83 });

      expect(fused.riskScore).toBe(83);
      expect(fused.riskLevel).toBe('high');
      expect(fused.fusionMode).toBe('v1+v2-max');
      expect(fused.v1RiskScore).toBe(42);
      expect(fused.v2FraudProbability).toBe(0.83);
    });

    it('never lets the v2 score downgrade the heuristic score', () => {
      const fused = fuseFraudScores({ v1RiskScore: 72, v2FraudProbability: 0.05 });

      expect(fused.riskScore).toBe(72);
      expect(fused.riskLevel).toBe('high');
      expect(fused.fusionMode).toBe('v1+v2-max');
    });

    it('redacts granular factor strings into categories', () => {
      const redacted = redactRiskAssessment({
        riskScore: 45,
        riskLevel: 'medium',
        factors: ['Price is suspiciously low (<15% of original price)'],
        riskFactorCategories: ['pricing_anomaly'],
      });

      expect(redacted.factors).toEqual([]);
      expect(redacted.riskFactorCategories).toEqual(['pricing_anomaly']);
      expect(redacted.riskScore).toBe(45);
    });

    it('derives the categories when the stored assessment has none', () => {
      const redacted = redactRiskAssessment({
        riskScore: 100,
        riskLevel: 'high',
        factors: ['Product identifier reported as stolen'],
      });

      expect(redacted.factors).toEqual([]);
      expect(redacted.riskFactorCategories).toEqual(['identity_concern']);
    });

    it('hides the granular factors from the seller payload', async () => {
      const res = await request(app)
        .get(`/api/products/${productId}`)
        .set('Cookie', [`access_token=${sellerToken}`])
        .expect(200);

      const assessment = res.body.product.aiAnalysis.riskAssessment;
      expect(assessment.factors).toEqual([]);
      expect(assessment.riskFactorCategories).toEqual(['pricing_anomaly']);
    });

    it('hides the granular factors from the listing payload', async () => {
      const res = await request(app).get('/api/products').expect(200);

      const item = res.body.items.find((entry) => entry._id === String(productId));
      expect(item.aiAnalysis.riskAssessment.factors).toEqual([]);
      expect(item.aiAnalysis.riskAssessment.riskFactorCategories).toEqual(['pricing_anomaly']);
    });

    it('keeps the granular factors for an admin', async () => {
      const res = await request(app)
        .get(`/api/products/${productId}`)
        .set('Cookie', [`access_token=${adminToken}`])
        .expect(200);

      const assessment = res.body.product.aiAnalysis.riskAssessment;
      expect(assessment.factors).toEqual(['Price is suspiciously low (<15% of original price)']);
    });

    it('keeps the granular factors out of the anonymous payload', async () => {
      const res = await request(app).get(`/api/products/${productId}`).expect(200);

      expect(res.body.product.aiAnalysis.riskAssessment).toBeUndefined();
      expect(res.body.product.aiAnalysis.duplicateAssessment).toBeUndefined();
    });
  });
});
