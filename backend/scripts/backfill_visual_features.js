#!/usr/bin/env node

/**
 * Backfill stored visual features for existing listings.
 *
 * Two distinct feature spaces are populated, each from the model that owns it:
 *
 *   images[].cnnFeatures  -> 1280-D MobileNetV2 local CNN embedding, produced by
 *                             the backend's own extractMobileNetFeatures() so the
 *                             values live in the same space the duplicate pipeline
 *                             compares against (cosine over these vectors).
 *   embedding              -> 512-D CLIP ViT-B/32 image embedding, produced by the
 *                             ML service /embed endpoint.
 *
 * Writes are idempotent: a product whose images already carry features and whose
 * embedding is already populated is skipped unless --force is passed.
 *
 * Usage:
 *   node scripts/backfill_visual_features.js [--force] [--limit N]
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const axios = require('axios');

const Product = require('../src/models/Product');
const { extractMobileNetFeatures } = require('../src/services/imageClassifier');

const SEED_IMAGE_DIR = path.resolve(__dirname, '..', 'public', 'seed-images');

const CNN_FEATURE_DIM = 1280;
const CLIP_EMBEDDING_DIM = 512;

const parseArgs = () => {
  const args = process.argv.slice(2);
  const options = { force: false, limit: null };
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--force') options.force = true;
    else if (args[i] === '--limit') {
      options.limit = Number.parseInt(args[i + 1], 10);
      i += 1;
    }
  }
  return options;
};

const resolveLocalImagePath = (imageUrl) => {
  if (!imageUrl) return null;
  const marker = '/public/seed-images/';
  const index = imageUrl.indexOf(marker);
  if (index === -1) return null;
  const fileName = imageUrl.slice(index + marker.length).split('?')[0];
  const resolved = path.join(SEED_IMAGE_DIR, path.basename(fileName));
  return fs.existsSync(resolved) ? resolved : null;
};

const fetchClipEmbedding = async (localPath, mlServiceUrl, attempts = 3) => {
  const client = axios.create({ baseURL: mlServiceUrl, timeout: 60000 });
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await client.post('/embed', { imageUrl: localPath });
      const embedding = response.data?.embedding;
      if (!Array.isArray(embedding) || embedding.length !== CLIP_EMBEDDING_DIM) {
        throw new Error(`expected ${CLIP_EMBEDDING_DIM}-D CLIP embedding, got ${embedding?.length ?? 0}`);
      }
      return embedding;
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
      }
    }
  }
  throw lastError;
};

const main = async () => {
  const options = parseArgs();
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!uri) throw new Error('MONGODB_URI (or MONGO_URI) is required');

  const mlServiceUrl = process.env.ML_SERVICE_URL || 'http://localhost:8000';

  await mongoose.connect(uri);
  console.log(`[backfill] connected to ${uri}`);
  console.log(`[backfill] ML service: ${mlServiceUrl}`);

  const filter = {};
  if (options.limit) filter._id = { $exists: true };
  const products = await Product.find(filter).sort({ createdAt: 1 }).limit(options.limit || 0);
  console.log(`[backfill] products found: ${products.length}`);

  const summary = {
    processed: 0,
    skipped: 0,
    cnnWritten: 0,
    clipWritten: 0,
    failed: 0,
    failures: [],
  };

  for (const product of products) {
    const images = Array.isArray(product.images) ? product.images : [];
    const hasCnn = images.every(
      (image) => Array.isArray(image.cnnFeatures) && image.cnnFeatures.length === CNN_FEATURE_DIM
    ) && images.length > 0;
    const hasClip = Array.isArray(product.embedding) && product.embedding.length === CLIP_EMBEDDING_DIM;

    if (!options.force && hasCnn && hasClip) {
      summary.skipped += 1;
      continue;
    }

    summary.processed += 1;
    let changed = false;

    for (const image of images) {
      const existing = Array.isArray(image.cnnFeatures) ? image.cnnFeatures : [];
      if (!options.force && existing.length === CNN_FEATURE_DIM) {
        continue;
      }
      if (existing.length > 0) {
        console.log(`[backfill] ${product._id} replacing ${existing.length}-D cnnFeatures (expected ${CNN_FEATURE_DIM}-D)`);
      }
      const localPath = resolveLocalImagePath(image.url);
      if (!localPath) {
        summary.failures.push(`${product._id} image ${image.url}: local file not found`);
        continue;
      }
      try {
        const buffer = fs.readFileSync(localPath);
        const features = await extractMobileNetFeatures(buffer);
        if (!Array.isArray(features) || features.length !== CNN_FEATURE_DIM) {
          throw new Error(`expected ${CNN_FEATURE_DIM}-D CNN feature vector, got ${features?.length ?? 0}`);
        }
        image.cnnFeatures = features;
        summary.cnnWritten += 1;
        changed = true;
        console.log(`[backfill] ${product._id} cnnFeatures[${image.url}] -> ${features.length}D`);
      } catch (error) {
        summary.failed += 1;
        summary.failures.push(`${product._id} cnn ${image.url}: ${error.message}`);
      }
    }

    if (!options.force && Array.isArray(product.embedding) && product.embedding.length === CLIP_EMBEDDING_DIM) {
      continue;
    }
    const primaryLocalPath = resolveLocalImagePath(images[0]?.url);
    if (!primaryLocalPath) {
      if (!summary.failures.some((f) => f.startsWith(`${product._id} clip`))) {
        summary.failed += 1;
        summary.failures.push(`${product._id} clip: local file not found for ${images[0]?.url}`);
      }
      continue;
    }
    try {
      const embedding = await fetchClipEmbedding(primaryLocalPath, mlServiceUrl);
      product.embedding = embedding;
      summary.clipWritten += 1;
      changed = true;
      console.log(`[backfill] ${product._id} embedding -> 512D`);
    } catch (error) {
      summary.failed += 1;
      summary.failures.push(`${product._id} clip ${primaryLocalPath}: ${error.message}`);
    }

    if (changed) {
      await product.save();
    }
  }

  console.log('[backfill] summary:', JSON.stringify(summary, null, 2));
  await mongoose.disconnect();
  process.exitCode = summary.failed > 0 ? 1 : 0;
};

main().catch((error) => {
  console.error(`[backfill] failed: ${error.message}`);
  process.exitCode = 1;
  mongoose.disconnect().catch(() => {});
});
