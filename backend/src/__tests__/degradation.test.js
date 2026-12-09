/**
 * SCRUM-38 — Graceful degradation when every optional dependency is down.
 *
 * Listing creation and the background analysis pipeline must survive the loss
 * of Redis, the Python ML service (:8000) and the standalone DupDetect v2
 * service (:8100). The local Sharp / pHash / MobileNetV2 path keeps producing
 * evidence, the deterministic local price estimate stays available, and the
 * server-side hash authority still ignores client-echoed perceptual hashes in
 * favour of the ImageUploadRecord values.
 */

const path = require('path');
const fs = require('fs');

const mockConnectionRefused = (url) => {
  const error = new Error(`connect ECONNREFUSED ${url}`);
  error.code = 'ECONNREFUSED';
  return error;
};

let mockAxiosInstance;

jest.mock('axios', () => {
  mockAxiosInstance = {
    post: jest.fn((url) => Promise.reject(mockConnectionRefused(url))),
    get: jest.fn((url) => Promise.reject(mockConnectionRefused(url))),
    put: jest.fn((url) => Promise.reject(mockConnectionRefused(url))),
    delete: jest.fn((url) => Promise.reject(mockConnectionRefused(url))),
  };
  return {
    create: jest.fn(() => mockAxiosInstance),
    post: mockAxiosInstance.post,
    get: mockAxiosInstance.get,
    put: mockAxiosInstance.put,
    delete: mockAxiosInstance.delete,
    defaults: { headers: { common: {} } },
    interceptors: { request: { use: jest.fn() }, response: { use: jest.fn() } },
    isAxiosError: () => false,
  };
});

jest.mock('../config/cloudinary', () => {
  const actual = jest.requireActual('../config/cloudinary');
  return { ...actual, uploadToCloudinary: jest.fn() };
});

jest.mock('../services/imageClassifier', () => {
  const actual = jest.requireActual('../services/imageClassifier');
  return {
    ...actual,
    analyzeDetectedObjects: jest.fn(async () => ({ objects: [], imageWidth: 0, imageHeight: 0 })),
  };
});

const MOBILENET_CACHE = path.resolve(
  __dirname,
  '..',
  '..',
  '..',
  '.mobilenet-cache',
  'mobilenet_v2_1.0_224',
  'model.json'
);

const toFileUrl = (nativePath) => {
  const posix = nativePath.replace(/\\/g, '/');
  const driveMatch = posix.match(/^([A-Za-z]):\/(.*)$/);
  if (driveMatch) return `file:///${driveMatch[1].toLowerCase()}:/${driveMatch[2]}`;
  return `file://${posix}`;
};

if (fs.existsSync(MOBILENET_CACHE)) {
  process.env.MOBILENET_MODEL_URL = toFileUrl(MOBILENET_CACHE);
}

process.env.REDIS_URL = 'redis://127.0.0.1:6399';
process.env.ML_SERVICE_URL = 'http://127.0.0.1:8000';
process.env.DUPDETECT_SERVICE_URL = 'http://127.0.0.1:8100';

const request = require('supertest');
const mongoose = require('mongoose');
const sharp = require('sharp');

const { app, server } = require('../server');
const User = require('../models/User');
const Category = require('../models/Category');
const Product = require('../models/Product');
const ImageUploadRecord = require('../models/ImageUploadRecord');
const queues = require('../queues');
const {
  perceptualHashFromBuffer,
  mirrorPerceptualHashFromBuffer,
} = require('../services/imageHash');
const { handleImageJob } = require('../workers/imageProcessor');

const CNN_FEATURE_DIM = 1280;
const SPOOFED_HASH = 'f'.repeat(16);

const extractToken = (res) => {
  const setCookie = res.headers['set-cookie'] || [];
  const cookie = setCookie.find((c) => c.startsWith('access_token='));
  return cookie ? cookie.split(';')[0].split('=')[1] : null;
};

describe('SCRUM-38 graceful degradation with every optional dependency down', () => {
  let seller;
  let sellerToken;
  let category;

  const makeImage = (r, g, b, size = 120) =>
    sharp({
      create: { width: size, height: size, channels: 3, background: { r, g, b } },
    })
      .png()
      .toBuffer();

  const seedRecord = async (publicId, buffer) => {
    const hash = await perceptualHashFromBuffer(buffer);
    const mirrorHash = await mirrorPerceptualHashFromBuffer(buffer);
    await ImageUploadRecord.create({
      user: seller._id,
      publicId,
      url: `http://x.com/${publicId}.png`,
      hash,
      mirrorHash,
    });
    return { hash, mirrorHash };
  };

  const createListing = (images) =>
    request(app)
      .post('/api/products')
      .set('Cookie', `access_token=${sellerToken}`)
      .send({
        title: 'Degraded Listing',
        description: 'Created while every optional dependency is offline.',
        price: 80,
        originalPrice: 200,
        category: category._id.toString(),
        images,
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

  beforeEach(async () => {
    seller = await User.create({
      name: 'Degraded Seller',
      email: `degraded-${Date.now()}-${Math.random()}@example.com`,
      password: 'password123',
      role: 'seller',
    });

    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: seller.email, password: 'password123' });
    sellerToken = extractToken(login);

    category = await Category.create({
      name: 'Degraded Cat',
      slug: `degraded-cat-${Date.now()}-${Math.random()}`,
      icon: 'box',
    });
  });

  it('keeps Redis optional — the queue falls back to the in-process runner', async () => {
    expect(queues.connection).toBeNull();

    const queued = await queues.imageProcessingQueue.add('analyze-product', {
      productId: '000000000000000000000001',
    });

    expect(queued).toBeTruthy();
    expect(String(queued.id)).toContain('inprocess-');
  });

  it('creates the listing with 201 and ignores spoofed client hashes', async () => {
    const imgA = await makeImage(30, 140, 255);
    const imgB = await makeImage(255, 80, 20);
    const imgC = await makeImage(90, 40, 200);

    const recA = await seedRecord('deg-a', imgA);
    const recB = await seedRecord('deg-b', imgB);
    const recC = await seedRecord('deg-c', imgC);

    const res = await createListing([
      {
        url: 'http://x.com/deg-a.png',
        publicId: 'deg-a',
        hash: SPOOFED_HASH,
        mirrorHash: SPOOFED_HASH,
      },
      {
        url: 'http://x.com/deg-b.png',
        publicId: 'deg-b',
        hash: SPOOFED_HASH,
        mirrorHash: SPOOFED_HASH,
      },
      {
        url: 'http://x.com/deg-c.png',
        publicId: 'deg-c',
        hash: SPOOFED_HASH,
        mirrorHash: SPOOFED_HASH,
      },
    ]).expect(201);

    expect(res.body.success).toBe(true);

    const storedHashes = res.body.product.aiAnalysis.imageHashes;
    expect(storedHashes).not.toContain(SPOOFED_HASH);
    expect(storedHashes).toContain(recA.hash);
    expect(storedHashes).toContain(recA.mirrorHash);
    expect(storedHashes).toContain(recB.hash);
    expect(storedHashes).toContain(recC.mirrorHash);
    expect(res.body.product.aiAnalysis.hashesUnverified).toBe(false);
  });

  it('finishes the local Sharp / pHash / MobileNet analysis while the ML service is unreachable', async () => {
    const imgA = await makeImage(30, 140, 255);
    const imgB = await makeImage(255, 80, 20);
    const imgC = await makeImage(90, 40, 200);

    const recA = await seedRecord('deg-a', imgA);
    await seedRecord('deg-b', imgB);
    await seedRecord('deg-c', imgC);

    const created = await createListing([
      { url: 'http://x.com/deg-a.png', publicId: 'deg-a', hash: SPOOFED_HASH },
      { url: 'http://x.com/deg-b.png', publicId: 'deg-b' },
      { url: 'http://x.com/deg-c.png', publicId: 'deg-c' },
    ]).expect(201);

    const productId = created.body.product._id;

    const result = await handleImageJob({
      name: 'analyze-product',
      data: {
        productId,
        images: [
          { url: 'http://x.com/deg-a.png', publicId: 'deg-a', buffer: imgA },
          { url: 'http://x.com/deg-b.png', publicId: 'deg-b', buffer: imgB },
          { url: 'http://x.com/deg-c.png', publicId: 'deg-c', buffer: imgC },
        ],
        productData: {
          title: 'Degraded Listing',
          description: 'Created while every optional dependency is offline.',
          price: 80,
          category: category._id.toString(),
          brand: '',
          condition: 'good',
          yearsUsed: 1,
          specifications: [],
          seller: seller._id.toString(),
        },
      },
    });

    expect(result.success).toBe(true);

    const analyzed = await Product.findById(productId);

    expect(analyzed.analysisStatus).toBe('completed');
    expect(analyzed.analysisError).toBe('');

    expect(analyzed.images[0].cnnFeatures).toHaveLength(CNN_FEATURE_DIM);
    expect(analyzed.embedding).toHaveLength(0);

    expect(typeof analyzed.aiAnalysis.conditionScore).toBe('number');
    expect(typeof analyzed.aiAnalysis.damageScore).toBe('number');
    expect(analyzed.aiAnalysis.imageHashes).toContain(recA.hash);
    expect(analyzed.aiAnalysis.imageHashes).not.toContain(SPOOFED_HASH);

    expect(analyzed.aiAnalysis.priceRecommendation.source).toBe('heuristic');
    expect(analyzed.aiAnalysis.priceRecommendation.recommendedPrice).toBeGreaterThan(0);

    const attemptedUrls = mockAxiosInstance.post.mock.calls.map((call) => String(call[0]));
    expect(attemptedUrls.length).toBeGreaterThan(0);
    expect(
      attemptedUrls.some(
        (url) =>
          url.includes('/embed') ||
          url.includes('/fraud-check') ||
          url.includes('/price-estimate') ||
          url.includes('/ann/add')
      )
    ).toBe(true);
  }, 180000);
});
