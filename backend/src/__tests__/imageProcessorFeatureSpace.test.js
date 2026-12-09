const path = require('path');
const fs = require('fs');

const mongoose = require('mongoose');

const CNN_FEATURE_DIM = 1280;
const CLIP_EMBEDDING_DIM = 512;

const mockClipVector = Array.from({ length: CLIP_EMBEDDING_DIM }, (_, i) => Math.sin(i / 17));
const mockCnnVector = Array.from({ length: CNN_FEATURE_DIM }, (_, i) => Math.cos(i / 29));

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

const imageClassifier = require('../services/imageClassifier');
const { extractMobileNetFeatures } = imageClassifier;

const Product = require('../models/Product');
const Category = require('../models/Category');
const User = require('../models/User');
const { cosineSimilarity } = require('../services/productFingerprint');
const { handleImageJob } = require('../workers/imageProcessor');

const SEED_IMAGE = path.resolve(
  __dirname,
  '..',
  '..',
  'public',
  'seed-images',
  'dumbbells-pair.jpg'
);

const MOBILENET_CACHE = path.resolve(
  __dirname,
  '..',
  '..',
  '..',
  '.mobilenet-cache',
  'mobilenet_v2_1.0_224',
  'model.json'
);

const cacheAvailable = fs.existsSync(MOBILENET_CACHE);
const describeIfCache = cacheAvailable ? describe : describe.skip;

const toFileUrl = (nativePath) => {
  const posix = nativePath.replace(/\\/g, '/');
  const driveMatch = posix.match(/^([A-Za-z]):\/(.*)$/);
  if (driveMatch) return `file:///${driveMatch[1].toLowerCase()}:/${driveMatch[2]}`;
  return `file://${posix}`;
};

if (cacheAvailable) {
  process.env.MOBILENET_MODEL_URL = toFileUrl(MOBILENET_CACHE);
}

describe('imageProcessor CNN/CLIP feature separation (SCRUM-36)', () => {
  let categoryId;
  let sellerId;

  beforeAll(async () => {
    const category = await Category.create({
      name: `SCRUM36 ${Date.now()}`,
      slug: `scrum36-${Date.now()}`,
    });
    categoryId = category._id;
    const seller = await User.create({
      name: 'SCRUM36 Seller',
      email: `scrum36-${Date.now()}@example.com`,
      password: 'password123',
    });
    sellerId = seller._id;
  });

  afterAll(async () => {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await mongoose.connection.close();
  });

  const createProduct = async (imageUrl) =>
    Product.create({
      title: 'Dumbbells Pair',
      description: 'Adjustable dumbbells, sold as a pair.',
      price: 120,
      originalPrice: 200,
      category: categoryId,
      brand: 'Generic',
      condition: 'good',
      yearsUsed: 1,
      images: [{ url: imageUrl, publicId: 'scrum36', isPrimary: true }],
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

  it('stores the MobileNetV2 vector in cnnFeatures and the CLIP vector in embedding', async () => {
    extractMobileNetFeatures.mockResolvedValue(mockCnnVector);

    const product = await createProduct('https://example.com/dumbbells.jpg');
    const buffer = fs.readFileSync(SEED_IMAGE);
    await runWorker(product, buffer);

    const stored = await Product.findById(product._id);
    const cnnFeatures = stored.images[0].cnnFeatures;

    expect(Array.isArray(cnnFeatures)).toBe(true);
    expect(cnnFeatures).toHaveLength(CNN_FEATURE_DIM);
    expect(stored.embedding).toHaveLength(CLIP_EMBEDDING_DIM);
    expect(stored.embedding).not.toEqual(cnnFeatures);
  });

  it('leaves cnnFeatures empty and the pipeline intact when MobileNet extraction fails', async () => {
    extractMobileNetFeatures.mockResolvedValue(null);

    const product = await createProduct('https://example.com/dumbbells-broken.jpg');
    const buffer = fs.readFileSync(SEED_IMAGE);
    const result = await runWorker(product, buffer);

    expect(result?.success).toBe(true);

    const stored = await Product.findById(product._id);
    expect(stored.images[0].cnnFeatures || []).toHaveLength(0);
    expect(stored.embedding).toHaveLength(CLIP_EMBEDDING_DIM);
    expect(stored.analysisStatus).toBe('completed');
  });

  it('compares a worker-processed image against a backfilled product with a numeric score', async () => {
    extractMobileNetFeatures.mockResolvedValue(mockCnnVector);

    const workerProduct = await createProduct('https://example.com/worker.jpg');
    const backfilledProduct = await createProduct('https://example.com/backfilled.jpg');

    const buffer = fs.readFileSync(SEED_IMAGE);
    await runWorker(workerProduct, buffer);

    const storedWorker = await Product.findById(workerProduct._id);
    const workerFeatures = storedWorker.images[0].cnnFeatures;

    const backfilledFeatures = Array.from({ length: CNN_FEATURE_DIM }, (_, i) =>
      Math.cos(i / 29) + (i % 7) * 1e-4
    );
    await Product.findByIdAndUpdate(backfilledProduct._id, {
      $set: { 'images.0.cnnFeatures': backfilledFeatures },
    });

    const storedBackfilled = await Product.findById(backfilledProduct._id);
    const score = cosineSimilarity(
      workerFeatures,
      storedBackfilled.images[0].cnnFeatures
    );

    expect(score).not.toBeNull();
    expect(Number.isFinite(score)).toBe(true);
    expect(score).toBeGreaterThan(0.99);
  });

  it('returns null for a score between vectors of different dimensionality', () => {
    const score = cosineSimilarity(mockCnnVector, mockClipVector);
    expect(score).toBeNull();
  });

  describeIfCache('with the local MobileNetV2 cache available', () => {
    it('extracts a genuine 1280-D vector from a real image buffer', async () => {
      const actual = jest.requireActual('../services/imageClassifier');
      const features = await actual.extractMobileNetFeatures(fs.readFileSync(SEED_IMAGE));
      expect(Array.isArray(features)).toBe(true);
      expect(features).toHaveLength(CNN_FEATURE_DIM);
    }, 120000);

    it('returns null instead of throwing for a corrupt image buffer', async () => {
      const actual = jest.requireActual('../services/imageClassifier');
      const features = await actual.extractMobileNetFeatures(Buffer.from('not-an-image'));
      expect(features).toBeNull();
    }, 120000);
  });
});
