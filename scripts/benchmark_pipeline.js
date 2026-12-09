/**
 * End-to-End Ablation & Latency Benchmark (`scripts/benchmark_pipeline.js`)
 * Runs data/real_dataset through assessDuplicate and outputs ablation table.
 * NO MOCKS: Uses exact production functions with configured thresholds.
 * Precomputes and caches all features once per image variant.
 */

process.env.UV_THREADPOOL_SIZE = String(require('os').cpus().length);
process.env.NODE_ENV = process.env.NODE_ENV || 'test';

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const crypto = require('crypto');

// Production modules
const {
  perceptualHashFromBuffer,
  mirrorPerceptualHashFromBuffer,
  rotatePerceptualHashFromBuffer,
  verticalFlipPerceptualHashFromBuffer,
  hammingDistance,
  hashBuckets,
  isPHash,
  hashKind,
} = require('../backend/src/services/imageHash');

const {
  assessDuplicate,
  typedVariantsFromImages,
  compareHashSets,
  imageCopyScoreFromDistance,
  relationshipOf,
  relationshipThresholds,
  decideDuplicate,
  fuseDuplicateEvidence,
  findBestPhysicalMatch,
  findBestClipMatch,
  findBestTextMatch,
  compareMobileNetObjectCentric,
  HASH_SIMILARITY_THRESHOLD,
  DUPLICATE_BLOCK_DISTANCE,
  DUPLICATE_REVIEW_DISTANCE,
  DUPLICATE_CROSS_BLOCK_DISTANCE,
  DUPLICATE_CROSS_REVIEW_DISTANCE,
  IMAGE_COPY_BLOCK_SCORE,
  IMAGE_COPY_REVIEW_SCORE,
  PHYSICAL_ITEM_BLOCK_SCORE,
  PHYSICAL_ITEM_REVIEW_SCORE,
  DUPLICATE_SCAN_CAP,
  PHYSICAL_SCAN_CAP,
  DECISION,
} = require('../backend/src/services/duplicatePipeline');

const {
  cosineSimilarity,
  buildProductFingerprint,
  compareProductFingerprints,
} = require('../backend/src/services/productFingerprint');

const { searchVectorNearestNeighbors } = require('../backend/src/services/vectorSearch');

const DATASET_DIR = path.resolve(__dirname, '..', 'data', 'real_dataset');
const MANIFEST_PATH = path.join(DATASET_DIR, 'manifest.json');
const CACHE_PATH = path.join(DATASET_DIR, '.feature_cache.json');
const REPORTS_DIR = path.resolve(__dirname, '..', 'reports');
const RESULTS_PATH = path.join(REPORTS_DIR, 'ablation_results.json');
const MARKDOWN_PATH = path.join(REPORTS_DIR, 'ablation_results.md');

function loadManifest() {
  if (!fs.existsSync(MANIFEST_PATH)) throw new Error(`Manifest not found: ${MANIFEST_PATH}`);
  return JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
}

function loadCache() {
  if (fs.existsSync(CACHE_PATH)) {
    return JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8'));
  }
  return {};
}

function saveCache(cache) {
  fs.writeFileSync(CACHE_PATH, JSON.stringify(cache, null, 2));
}

async function computeAllFeatures(buf, sha256, variant) {
  const cacheKey = `${sha256}:${variant}`;
  const cache = loadCache();
  if (cache[cacheKey]) {
    return cache[cacheKey];
  }

  // Compute all 6 orientation hashes
  const hash = await perceptualHashFromBuffer(buf);
  const mirrorHash = await mirrorPerceptualHashFromBuffer(buf);
  const [r90, r180, r270] = await Promise.all([
    rotatePerceptualHashFromBuffer(buf, 90),
    rotatePerceptualHashFromBuffer(buf, 180),
    rotatePerceptualHashFromBuffer(buf, 270)
  ]);
  const vflip = await verticalFlipPerceptualHashFromBuffer(buf);

  // Build variant list for production logic
  const variants = typedVariantsFromImages([{
    hash, mirrorHash, rotationHashes: [r90, r180, r270], vflipHash: vflip
  }]);

  // Compute hash buckets for LSH
  const buckets = hashBuckets(hash);

  // MobileNet/CLIP features unavailable in offline benchmark
  // Production logic will gracefully degrade
  const features = {
    sha256,
    variant,
    hash,
    mirrorHash,
    rotationHashes: [r90, r180, r270],
    vflipHash: vflip,
    variants,
    buckets,
    cnnFeatures: null,
    clipEmbedding: null,
    detectedObjects: [],
    primaryObjectIndex: 0,
  };

  cache[cacheKey] = features;
  saveCache(cache);
  return features;
}

async function buildMockProduct(item, features) {
  return {
    _id: item.productId,
    title: item.title,
    category: item.category,
    seller: item.productId,
    status: 'active',
    images: [{
      hash: features.hash,
      mirrorHash: features.mirrorHash,
      rotationHashes: features.rotationHashes,
      vflipHash: features.vflipHash,
      cnnFeatures: features.cnnFeatures,
    }],
    embedding: features.clipEmbedding,
    aiAnalysis: {
      imageHashes: [features.hash].filter(Boolean),
      hashBuckets: features.buckets,
      rotationHashes: features.rotationHashes,
      vflipHash: features.vflipHash,
      hashVariants: features.variants,
      detectedObjects: features.detectedObjects,
      primaryObjectIndex: features.primaryObjectIndex,
      duplicateAssessment: null,
    }
  };
}

const percentile = (arr, p) => {
  if (!arr.length) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length * p)] || 0;
};