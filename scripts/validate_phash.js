/**
 * Real-Image pHash Validation (`scripts/validate_phash.js`)
 * Reads from data/real_dataset/manifest.json, evaluates transforms, multi-angle, hard negatives.
 */
process.env.UV_THREADPOOL_SIZE = String(require('os').cpus().length);

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const {
  perceptualHashFromBuffer,
  mirrorPerceptualHashFromBuffer,
  rotatePerceptualHashFromBuffer,
  verticalFlipPerceptualHashFromBuffer,
  hammingDistance,
} = require('../backend/src/services/imageHash');

const DATASET_DIR = path.resolve(__dirname, '..', 'data', 'real_dataset');
const MANIFEST_PATH = path.join(DATASET_DIR, 'manifest.json');
const RESULTS_PATH = path.join(DATASET_DIR, 'phash_validation_results.md');

async function loadManifest() {
  if (!fs.existsSync(MANIFEST_PATH)) throw new Error(`Manifest not found: ${MANIFEST_PATH}`);
  return JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
}

async function createTransforms(buf) {
  const meta = await sharp(buf).metadata();
  const transforms = { original: buf };
  transforms.jpeg_q70 = await sharp(buf).jpeg({ quality: 70 }).toBuffer();
  transforms.resized = await sharp(buf).resize(512, 512, { fit: 'inside' }).toBuffer();
  const crop5 = Math.floor(Math.min(meta.width, meta.height) * 0.05);
  if (crop5 > 0) {
    transforms.crop5pct = await sharp(buf).extract({ left: crop5, top: crop5, width: meta.width - 2 * crop5, height: meta.height - 2 * crop5 }).toBuffer();
  }
  const crop15 = Math.floor(Math.min(meta.width, meta.height) * 0.15);
  if (crop15 > 0) {
    transforms.crop15pct = await sharp(buf).extract({ left: crop15, top: crop15, width: meta.width - 2 * crop15, height: meta.height - 2 * crop15 }).toBuffer();
  }
  transforms.color_filter = await sharp(buf).modulate({ saturation: 0.6 }).tint('#8B4513').toBuffer();
  transforms.hflip = await sharp(buf).flip().toBuffer();
  transforms.rotate90 = await sharp(buf).rotate(90).toBuffer();
  return transforms;
}

async function computeHashes(buf) {
  const hash = await perceptualHashFromBuffer(buf);
  const mirrorHash = await mirrorPerceptualHashFromBuffer(buf);
  const [r90, r180, r270] = await Promise.all([
    rotatePerceptualHashFromBuffer(buf, 90),
    rotatePerceptualHashFromBuffer(buf, 180),
    rotatePerceptualHashFromBuffer(buf, 270)
  ]);
  const vflip = await verticalFlipPerceptualHashFromBuffer(buf);
  return { hash, mirrorHash, rotationHashes: [r90, r180, r270], vflipHash: vflip };
}

function getBestHamming(hashes1, hashes2) {
  const all1 = [hashes1.hash, hashes1.mirrorHash, ...hashes1.rotationHashes, hashes1.vflipHash].filter(Boolean);
  const all2 = [hashes2.hash, hashes2.mirrorHash, ...hashes2.rotationHashes, hashes2.vflipHash].filter(Boolean);
  let best = 64;
  for (const h1 of all1) for (const h2 of all2) { const d = hammingDistance(h1, h2); if (d !== null && d < best) best = d; }
  return best;
}

async function runValidation() {
  console.log('[validate_phash] Loading manifest from', MANIFEST_PATH);
  const manifest = await loadManifest();
  const items = manifest.items;
  const hardNegatives = manifest.hard_negatives;

  console.log('[validate_phash] Computing hashes for', items.length, 'images...');
  const imageHashes = {};
  for (const item of items) {
    const absPath = path.resolve(DATASET_DIR, item.localPath);
    const buf = fs.readFileSync(absPath);
    imageHashes[item.productId] = await computeHashes(buf);
  }

  // 1. Transform evaluation
  console.log('[validate_phash] Evaluating transforms...');
  const transformNames = ['jpeg_q70', 'resized', 'crop5pct', 'crop15pct', 'color_filter', 'hflip', 'rotate90'];
  const transformResults = {};
  for (const tName of transformNames) {
    const distances = [];
    for (const item of items) {
      const absPath = path.resolve(DATASET_DIR, item.localPath);
      const buf = fs.readFileSync(absPath);
      const transforms = await createTransforms(buf);
      if (transforms[tName]) {
        const tHashes = await computeHashes(transforms[tName]);
        const origHashes = imageHashes[item.productId];
        distances.push(getBestHamming(origHashes, tHashes));
      }
    }
    if (distances.length) {
      transformResults[tName] = { n: distances.length, min: Math.min(...distances), max: Math.max(...distances), mean: distances.reduce((a, b) => a + b, 0) / distances.length, within12: distances.filter(d => d <= 12).length };
    }
  }

  // 2. Multi-angle pairs
  console.log('[validate_phash] Evaluating multi-angle pairs...');
  const multiAngleDistances = [];
  for (const item of items) {
    if (item.multiAnglePath) {
      const absPath = path.resolve(DATASET_DIR, item.multiAnglePath);
      const buf = fs.readFileSync(absPath);
      const multiHashes = await computeHashes(buf);
      const origHashes = imageHashes[item.productId];
      multiAngleDistances.push({ productId: item.productId, distance: getBestHamming(origHashes, multiHashes) });
    }
  }

// 3. Hard negatives
  console.log('[validate_phash] Evaluating hard negatives...');
  const hardNegDistances = [];
  for (const hn of hardNegatives) {
    const hashesA = imageHashes[hn.productA];
    const hashesB = imageHashes[hn.productB];
    if (hashesA && hashesB) hardNegDistances.push({ category: hn.category, productA: hn.productA, productB: hn.productB, distance: getBestHamming(hashesA, hashesB) });
  }

  // 4. Different-item pairs
  console.log('[validate_phash] Evaluating inter-category pairs...');
  const diffItemDistances = [];
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < Math.min(i + 20, items.length); j++) {
      if (items[i].category !== items[j].category) {
        diffItemDistances.push(getBestHamming(imageHashes[items[i].productId], imageHashes[items[j].productId]));
      }
    }
  }

  // Generate Markdown report
  const lines = [];
  lines.push(`# Real-Image pHash Validation Results\n`);
  lines.push(`**Generated:** ${new Date().toISOString()}`);
  lines.push(`**Dataset:** ${DATASET_DIR}`);
  lines.push(`**Total images:** ${items.length}`);
  lines.push(`**Categories:** ${manifest.categories.length}\n`);

  lines.push(`## Transform Robustness\n`);
  lines.push(`| Transform | n | Min | Max | Mean | ≤12 |`);
  lines.push(`|-----------|---|-----|-----|------|-----|`);
  for (const [tName, r] of Object.entries(transformResults)) {
    lines.push(`| ${tName} | ${r.n} | ${r.min} | ${r.max} | ${r.mean.toFixed(1)} | ${r.within12} |`);
  }
  lines.push(``);

  lines.push(`## Multi-Angle Physical-Item Pairs\n`);
  lines.push(`| Product | Category | Distance | ≤12 |`);
  lines.push(`|---------|----------|----------|-----|`);
  for (const m of multiAngleDistances) {
    const item = items.find(x => x.productId === m.productId);
    lines.push(`| ${m.productId} | ${item?.category || '?'} | ${m.distance} | ${m.distance <= 12 ? 'YES' : 'NO'} |`);
  }
  if (multiAngleDistances.length) {
    const maMin = Math.min(...multiAngleDistances.map(x => x.distance));
    const maMax = Math.max(...multiAngleDistances.map(x => x.distance));
    const maMean = multiAngleDistances.reduce((a, b) => a + b.distance, 0) / multiAngleDistances.length;
    lines.push(`\n**Summary:** Min=${maMin}, Max=${maMax}, Mean=${maMean.toFixed(1)}, Within ≤12: ${multiAngleDistances.filter(x => x.distance <= 12).length}/${multiAngleDistances.length}`);
  }
  lines.push(``);

  lines.push(`## Hard Negatives (different products, same category)\n`);
  lines.push(`| Category | Product A | Product B | Distance | ≤12 |`);
  lines.push(`|----------|-----------|-----------|----------|-----|`);
  for (const hn of hardNegDistances.slice(0, 50)) {
    lines.push(`| ${hn.category} | ${hn.productA} | ${hn.productB} | ${hn.distance} | ${hn.distance <= 12 ? 'YES' : 'NO'} |`);
  }
  if (hardNegDistances.length) {
    const hnMin = Math.min(...hardNegDistances.map(x => x.distance));
    const hnMax = Math.max(...hardNegDistances.map(x => x.distance));
    const hnMean = hardNegDistances.reduce((a, b) => a + b.distance, 0) / hardNegDistances.length;
    lines.push(`\n**Summary:** Min=${hnMin}, Max=${hnMax}, Mean=${hnMean.toFixed(1)}, Within ≤12: ${hardNegDistances.filter(x => x.distance <= 12).length}/${hardNegDistances.length}`);
  }
  lines.push(``);

  lines.push(`## Inter-Category Different-Item Pairs (baseline)\n`);
  if (diffItemDistances.length) {
    const diMin = Math.min(...diffItemDistances);
    const diMax = Math.max(...diffItemDistances);
    const diMean = diffItemDistances.reduce((a, b) => a + b, 0) / diffItemDistances.length;
    lines.push(`Min=${diMin}, Max=${diMax}, Mean=${diMean.toFixed(1)}, Pairs=${diffItemDistances.length}, Within ≤12: ${diffItemDistances.filter(d => d <= 12).length}`);
  }

  const report = lines.join('\n');
  fs.writeFileSync(RESULTS_PATH, report, 'utf8');
  console.log(`[validate_phash] Results saved to ${RESULTS_PATH}`);
  console.log(report);
}

if (require.main === module) {
  runValidation().catch(err => { console.error(err); process.exit(1); });
}
module.exports = { runValidation };