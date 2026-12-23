/**
 * SSCD Duplicate Image Detection Service (Stage 4)
 *
 * Replaces the multi-layer pHash/D4/LSH upload gate with Meta SSCD ResNet-50
 * (512-dim L2-normalized copy-detection embeddings) executed in-process via
 * onnxruntime-node plus exact in-memory cosine similarity search.
 *
 * Stage 4 keeps this service additive and flag-gated (`SSCD_ENABLED=true`):
 * the legacy pHash/D4/LSH pipeline remains intact until Stage 5 approval.
 *
 * Thresholds default to the Stage 3 tuning-split optima (zero BLOCKs on
 * tuning same-model queries and unrelated controls):
 *   - BLOCK:  cosine >= 0.72
 *   - REVIEW: 0.55 <= cosine < 0.72
 *   - ALLOW:  cosine < 0.55
 *
 * Weights license note: Meta pretrained SSCD weights are CC-BY-NC 4.0
 * (academic / research / non-commercial use with attribution).
 */

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const SSCD_INPUT_SIZE = 320;
const SSCD_EMBEDDING_DIM = 512;
const IMAGENET_MEAN = [0.485, 0.456, 0.406];
const IMAGENET_STD = [0.229, 0.224, 0.225];

const DEFAULT_MODEL_PATH = path.resolve(__dirname, '../../../eval/models/sscd_disc_mixup.onnx');
const DECISION = { ALLOW: 'ALLOW', REVIEW: 'REVIEW', BLOCK: 'BLOCK' };

const envNum = (name, fallback) => {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const getConfig = () => {
  const rawEnabled = process.env.SSCD_ENABLED;
  // Stage 5: SSCD is the default primary upload/edit gate in dev/prod.
  // In NODE_ENV=test it stays opt-in unless SSCD_ENABLED=true so legacy pHash
  // integration tests continue to run unaffected (and avoid Jest vm-realm
  // Float32Array checks inside onnxruntime-node).
  const enabled =
    rawEnabled !== undefined && rawEnabled !== ''
      ? String(rawEnabled).toLowerCase() === 'true'
      : process.env.NODE_ENV !== 'test';

  return {
    enabled,
    modelPath: process.env.SSCD_MODEL_PATH
      ? path.resolve(process.env.SSCD_MODEL_PATH)
      : DEFAULT_MODEL_PATH,
    blockThreshold: envNum('SSCD_BLOCK_THRESHOLD', 0.72),
    reviewThreshold: envNum('SSCD_REVIEW_THRESHOLD', 0.55),
    intraOpThreads: Math.max(1, Math.floor(envNum('SSCD_INTRA_OP_THREADS', 4))),
  };
};

/**
 * L2-normalize a numeric array or Float32Array into a Float32Array.
 * Returns null if the input is empty or has zero norm.
 */
function l2Normalize(vec) {
  if (!vec || vec.length === 0) return null;
  const out = new Float32Array(vec.length);
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = Number(vec[i]);
    if (!Number.isFinite(v)) return null;
    out[i] = v;
    sumSq += v * v;
  }
  if (sumSq === 0) return null;
  const invNorm = 1 / Math.sqrt(sumSq);
  for (let i = 0; i < out.length; i++) {
    out[i] *= invNorm;
  }
  return out;
}

/**
 * Exact dot product between two equal-length vectors.
 * Equals cosine similarity when both inputs are L2-normalized.
 */
function dotProduct(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    sum += a[i] * b[i];
  }
  return sum;
}

/**
 * Map a cosine similarity score to ALLOW / REVIEW / BLOCK.
 */
function classifySimilarity(similarity, options = {}) {
  const cfg = getConfig();
  const blockThreshold = options.blockThreshold ?? cfg.blockThreshold;
  const reviewThreshold = options.reviewThreshold ?? cfg.reviewThreshold;
  if (similarity >= blockThreshold) return DECISION.BLOCK;
  if (similarity >= reviewThreshold) return DECISION.REVIEW;
  return DECISION.ALLOW;
}

/**
 * Convert an encoded image Buffer into an ImageNet-normalized NCHW Float32Array
 * matching torchvision.transforms.Resize((320, 320)) + ToTensor + Normalize.
 */
async function preprocessImageBuffer(buffer) {
  const size = SSCD_INPUT_SIZE;
  const planeSize = size * size;
  const { data, info } = await sharp(buffer)
    .toColorspace('srgb')
    .removeAlpha()
    .resize(size, size, { fit: 'fill', kernel: 'cubic' })
    .raw()
    .toBuffer({ resolveWithObject: true });

  const channels = info.channels;
  const tensor = new Float32Array(3 * planeSize);
  for (let i = 0; i < planeSize; i++) {
    const base = i * channels;
    const r = data[base] / 255.0;
    const g = channels > 1 ? data[base + 1] / 255.0 : r;
    const b = channels > 2 ? data[base + 2] / 255.0 : r;
    tensor[i] = (r - IMAGENET_MEAN[0]) / IMAGENET_STD[0];
    tensor[planeSize + i] = (g - IMAGENET_MEAN[1]) / IMAGENET_STD[1];
    tensor[2 * planeSize + i] = (b - IMAGENET_MEAN[2]) / IMAGENET_STD[2];
  }
  return tensor;
}

/**
 * In-memory exact cosine similarity index for listing SSCD embeddings.
 * Supports multiple images per listing; a query matches each listing by
 * the maximum cosine similarity across that listing's stored embeddings.
 */
class SSCDIndex {
  constructor() {
    this.entries = new Map();
    this.dim = SSCD_EMBEDDING_DIM;
    this.loaded = false;
  }

  /**
   * Insert or replace all embeddings for a listing.
   * @param {string|Object} productId
   * @param {Array<number[]|Float32Array>} embeddings
   * @param {{ title?: string, sellerId?: string }} meta
   */
  upsert(productId, embeddings, meta = {}) {
    const id = String(productId || '');
    if (!id || !Array.isArray(embeddings)) return false;

    const normalized = [];
    for (const vec of embeddings) {
      const n = l2Normalize(vec);
      if (n && n.length === this.dim) {
        normalized.push(n);
      }
    }
    if (normalized.length === 0) {
      this.entries.delete(id);
      return false;
    }

    this.entries.set(id, {
      productId: id,
      title: meta.title || '',
      sellerId: meta.sellerId ? String(meta.sellerId) : null,
      embeddings: normalized,
    });
    return true;
  }

  remove(productId) {
    return this.entries.delete(String(productId || ''));
  }

  clear() {
    this.entries.clear();
    this.loaded = false;
  }

  size() {
    return this.entries.size;
  }

  embeddingCount() {
    let total = 0;
    for (const entry of this.entries.values()) {
      total += entry.embeddings.length;
    }
    return total;
  }

  /**
   * Exact cosine search across indexed listings.
   * Returns up to `limit` listings sorted by descending similarity.
   */
  search(queryEmbedding, options = {}) {
    const { excludeProductId = null, limit = 5 } = options;
    const query = l2Normalize(queryEmbedding);
    if (!query || query.length !== this.dim) return [];

    const excluded = excludeProductId ? String(excludeProductId) : null;
    const matches = [];

    for (const entry of this.entries.values()) {
      if (excluded && entry.productId === excluded) continue;
      let maxSim = -1;
      for (const vec of entry.embeddings) {
        const sim = dotProduct(query, vec);
        if (sim > maxSim) maxSim = sim;
      }
      matches.push({
        productId: entry.productId,
        title: entry.title,
        sellerId: entry.sellerId,
        similarity: maxSim,
      });
    }

    matches.sort((a, b) => b.similarity - a.similarity);
    return matches.slice(0, Math.max(1, limit));
  }

  /**
   * Populate the index from active MongoDB Product documents that carry
   * `aiAnalysis.sscdEmbeddings`.
   */
  async loadFromProducts(ProductModel) {
    const docs = await ProductModel.find({
      status: { $nin: ['removed', 'rejected'] },
      'aiAnalysis.sscdEmbeddings.0': { $exists: true },
    })
      .select('title seller aiAnalysis.sscdEmbeddings')
      .lean();

    this.entries.clear();
    for (const doc of docs) {
      this.upsert(doc._id, doc.aiAnalysis?.sscdEmbeddings || [], {
        title: doc.title,
        sellerId: doc.seller,
      });
    }
    this.loaded = true;
    return { listings: this.size(), embeddings: this.embeddingCount() };
  }
}

// ── Lazy ONNX Runtime Session Management ────────────────────────────────────

let _ort = null;
let _session = null;
let _sessionModelPath = null;
let _sessionLoadPromise = null;
const defaultIndex = new SSCDIndex();

function isEnabled() {
  return getConfig().enabled;
}

function modelFileExists() {
  return fs.existsSync(getConfig().modelPath);
}

function getOrt() {
  if (!_ort) {
    _ort = require('onnxruntime-node');
  }
  return _ort;
}

async function getSession(overrideModelPath = null) {
  const cfg = getConfig();
  const targetPath = overrideModelPath ? path.resolve(overrideModelPath) : cfg.modelPath;

  if (_session && _sessionModelPath === targetPath) {
    return _session;
  }
  if (_sessionLoadPromise && _sessionModelPath === targetPath) {
    return _sessionLoadPromise;
  }

  if (!fs.existsSync(targetPath)) {
    throw new Error(`SSCD ONNX model not found at ${targetPath}`);
  }

  _sessionModelPath = targetPath;
  _sessionLoadPromise = (async () => {
    const ort = getOrt();
    const session = await ort.InferenceSession.create(targetPath, {
      executionProviders: ['cpu'],
      intraOpNumThreads: cfg.intraOpThreads,
      interOpNumThreads: 1,
      graphOptimizationLevel: 'all',
    });
    _session = session;
    return session;
  })();

  try {
    return await _sessionLoadPromise;
  } catch (err) {
    _session = null;
    _sessionModelPath = null;
    _sessionLoadPromise = null;
    throw err;
  }
}

/**
 * Compute an L2-normalized 512-dim SSCD embedding from an image Buffer.
 * @param {Buffer} buffer
 * @param {{ modelPath?: string }} options
 * @returns {Promise<number[]>}
 */
async function embedBuffer(buffer, options = {}) {
  const session = await getSession(options.modelPath);
  const ort = getOrt();
  const inputName = session.inputNames[0];
  const outputName = session.outputNames[0];

  const tensorData = await preprocessImageBuffer(buffer);
  const inputTensor = new ort.Tensor('float32', tensorData, [1, 3, SSCD_INPUT_SIZE, SSCD_INPUT_SIZE]);
  const outputs = await session.run({ [inputName]: inputTensor });
  const raw = outputs[outputName].data;
  const normalized = l2Normalize(raw);
  if (!normalized) {
    throw new Error('SSCD inference returned an invalid or zero-norm embedding');
  }
  return Array.from(normalized);
}

/**
 * Run the SSCD upload-gate check on a batch of incoming image buffers.
 * Gracefully returns `{ available: false }` when disabled or when the ONNX
 * model file is missing so callers can fall back to the legacy pHash gate.
 */
async function evaluateUploadGate(buffers, options = {}) {
  const cfg = getConfig();
  const index = options.index || defaultIndex;
  const blockThreshold = options.blockThreshold ?? cfg.blockThreshold;
  const reviewThreshold = options.reviewThreshold ?? cfg.reviewThreshold;

  if (!options.force && (!cfg.enabled || !fs.existsSync(cfg.modelPath))) {
    return { available: false, reason: !cfg.enabled ? 'disabled' : 'model_missing', results: [], blocked: null, review: [] };
  }

  const startMs = Date.now();
  const results = [];
  for (let i = 0; i < buffers.length; i++) {
    const embedding = await embedBuffer(buffers[i], { modelPath: options.modelPath });
    const topMatches = index.search(embedding, {
      excludeProductId: options.excludeProductId || null,
      limit: 3,
    });
    const best = topMatches[0] || null;
    const decision = best
      ? classifySimilarity(best.similarity, { blockThreshold, reviewThreshold })
      : DECISION.ALLOW;

    results.push({
      index: i,
      embedding,
      decision,
      best: best
        ? {
            productId: best.productId,
            title: best.title,
            sellerId: best.sellerId,
            similarity: best.similarity,
          }
        : null,
    });
  }

  const blocked = results.find((r) => r.decision === DECISION.BLOCK && r.best) || null;
  const review = results.filter((r) => r.decision === DECISION.REVIEW && r.best);

  return {
    available: true,
    results,
    blocked,
    review,
    thresholds: { block: blockThreshold, review: reviewThreshold },
    elapsedMs: Date.now() - startMs,
  };
}

function resetSession() {
  _session = null;
  _sessionModelPath = null;
  _sessionLoadPromise = null;
}

module.exports = {
  SSCD_INPUT_SIZE,
  SSCD_EMBEDDING_DIM,
  DECISION,
  getConfig,
  isEnabled,
  modelFileExists,
  l2Normalize,
  dotProduct,
  classifySimilarity,
  preprocessImageBuffer,
  SSCDIndex,
  defaultIndex,
  embedBuffer,
  evaluateUploadGate,
  resetSession,
};
