/**
 * Analysis Recovery Utility
 * Identifies and recovers stuck/failed analysis jobs
 */

const Product = require('../models/Product');
const { imageProcessingQueue } = require('../queues');

const STALE_PROCESSING_THRESHOLD_MS = 30 * 60 * 1000;

/**
 * Find products with stale analysis status
 * @returns {Promise<Array>} List of stale products
 */
async function findStaleAnalysisJobs() {
  const cutoff = new Date(Date.now() - STALE_PROCESSING_THRESHOLD_MS);

  const staleProducts = await Product.find({
    analysisStatus: 'processing',
    analysisStartedAt: { $lt: cutoff },
  }).select('_id analysisAttempts analysisVersion');

  return staleProducts;
}

/**
 * Find products that failed but have retries remaining
 * @returns {Promise<Array>} List of recoverable failed products
 */
async function findRecoverableFailedJobs() {
  const products = await Product.find({
    analysisStatus: 'failed',
    analysisAttempts: { $lt: 3 },
  }).select('_id analysisAttempts analysisVersion');

  return products;
}

/**
 * Re-enqueue a product for analysis
 * @param {string} productId
 * @returns {Promise<boolean>} True if re-enqueued successfully
 */
async function reenqueueAnalysis(productId) {
  try {
    const product = await Product.findById(productId).lean();
    if (!product) {
      console.warn(`[Recovery] Product ${productId} not found`);
      return false;
    }

    await Product.findByIdAndUpdate(productId, {
      $set: {
        analysisStatus: 'pending',
        analysisError: '',
      },
    });

    const { imageProcessingQueue } = require('../queues');
    await imageProcessingQueue.add('analyze-product', {
      productId: productId,
      images: product.images?.map(img => ({
        url: img.url,
        publicId: img.publicId,
        hash: img.perceptualHash,
      })) || [],
      productData: {
        title: product.title,
        description: product.description,
        price: product.price,
        originalPrice: product.originalPrice,
        currencyCode: product.currencyCode,
        category: product.category,
        brand: product.brand,
        model: product.model,
        condition: product.condition,
        yearsUsed: product.yearsUsed,
        specifications: product.specifications,
        location: product.location,
      },
    });

    console.log(`[Recovery] Re-enqueued analysis for product ${productId}`);
    return true;
  } catch (err) {
    console.error(`[Recovery] Failed to re-enqueue ${productId}:`, err.message);
    return false;
  }
}

/**
 * Run full recovery scan
 * @returns {Promise<Object>} Recovery statistics
 */
async function runRecoveryScan() {
  const stats = {
    staleProcessing: 0,
    recoverableFailed: 0,
    reenqueued: 0,
    errors: 0,
  };

  const staleJobs = await findStaleAnalysisJobs();
  stats.staleProcessing = staleJobs.length;

  for (const job of staleJobs) {
    console.log(`[Recovery] Found stale processing job: ${job._id} (started ${job.analysisStartedAt})`);
    const success = await reenqueueAnalysis(job._id);
    if (success) stats.reenqueued++;
    else stats.errors++;
  }

  const failedJobs = await findRecoverableFailedJobs();
  stats.recoverableFailed = failedJobs.length;

  for (const job of failedJobs) {
    console.log(`[Recovery] Found recoverable failed job: ${job._id} (attempts: ${job.analysisAttempts})`);
    const success = await reenqueueAnalysis(job._id);
    if (success) stats.reenqueued++;
    else stats.errors++;
  }

  console.log(`[Recovery] Scan complete: ${JSON.stringify(stats)}`);
  return stats;
}

/**
 * Express endpoint handler for manual recovery trigger
 */
async function handleRecoveryRequest(req, res) {
  try {
    const stats = await runRecoveryScan();
    res.json({ success: true, stats });
  } catch (err) {
    console.error('[Recovery] Manual recovery failed:', err);
    res.status(500).json({ success: false, error: err.message });
  }
}

module.exports = {
  findStaleAnalysisJobs,
  findRecoverableFailedJobs,
  reenqueueAnalysis,
  runRecoveryScan,
  handleRecoveryRequest,
  STALE_PROCESSING_THRESHOLD_MS,
};
