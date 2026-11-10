#!/usr/bin/env node
/**
 * Cache MobileNet weights to disk to avoid 35s cold start on network fetch.
 * Run this once after npm install to pre-download the model weights.
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');

// TensorFlow.js MobileNet model URLs
const MOBILENET_BASE_URL = 'https://storage.googleapis.com/tfjs-models/savedmodel/mobilenet_v2_1.0_224';
const MODEL_FILES = [
  'model.json',
  'group1-shard1of2.bin',
  'group1-shard2of2.bin',
];

const CACHE_DIR = path.join(__dirname, '..', '..', '.mobilenet-cache', 'mobilenet_v2_1.0_224');

async function downloadFile(url, dest) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https') ? https : http;
    const file = fs.createWriteStream(dest);
    const req = client.get(url, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error(`Failed to download ${url}: ${res.statusCode}`));
        return;
      }
      res.pipe(file);
      file.on('finish', () => {
        file.close();
        resolve();
      });
    });
    req.on('error', (err) => {
      fs.unlink(dest, () => {}); // Clean up partial file
      reject(err);
    });
  });
}

async function cacheMobileNetWeights() {
  console.log('[Cache] Caching MobileNet weights...');
  console.log(`[Cache] Destination: ${CACHE_DIR}`);
  
  // Create cache directory
  if (!fs.existsSync(CACHE_DIR)) {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
  }
  
  for (const file of MODEL_FILES) {
    const url = `${MOBILENET_BASE_URL}/${file}`;
    const dest = path.join(CACHE_DIR, file);
    
    if (fs.existsSync(dest)) {
      console.log(`[Cache] ${file} already exists, skipping`);
      continue;
    }
    
    console.log(`[Cache] Downloading ${file}...`);
    try {
      await downloadFile(url, dest);
      console.log(`[Cache] Downloaded ${file}`);
    } catch (err) {
      console.error(`[Cache] Failed to download ${file}:`, err.message);
      throw err;
    }
  }
  
  console.log('[Cache] MobileNet weights cached successfully!');
  console.log(`[Cache] Set MOBILENET_MODEL_URL=file://${CACHE_DIR.replace(/\\/g, '/')}/model.json in your .env`);
}

// Run if called directly
if (require.main === module) {
  cacheMobileNetWeights().catch((err) => {
    console.error('[Cache] Fatal error:', err.message);
    process.exit(1);
  });
}

module.exports = { cacheMobileNetWeights, CACHE_DIR };