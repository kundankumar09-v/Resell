const { Worker } = require('bullmq');
const queues = require('../queues');
const connectDB = require('../config/db');
const Product = require('../models/Product');
const { calculateRecommendedPrice } = require('../services/priceRecommendation');
const { sweepStalePrices } = require('../services/priceSweep');
const { estimatePrice, blendWithMl } = require('../services/mlClient');

const SWEEP_NAME = 'price-refinement-sweep';

// Register this worker's job handler with the queues module so the same
// handler runs under both BullMQ (Redis) and the Redis-free in-process
// fallback when Redis is unavailable.
queues.registerHandler('price-analysis', handlePriceJob);

// --- Extracted job handler (shared by BullMQ worker and in-process fallback) ---
async function handlePriceJob(job) {
  // Dispatch based on job name
  if (job.name === SWEEP_NAME) {
    console.log('[PriceWorker] Running price-refinement-sweep');
    const result = await sweepStalePrices({
      enqueue: async (productId) => {
        await queues.priceAnalysisQueue.add('refine-price', { productId }, { delay: 1000 });
      },
    });
    console.log(`[PriceWorker] Sweep result: ${JSON.stringify(result)}`);
    return result;
  }

  // Default: single-product price refinement
  const { productId } = job.data;
  console.log(`[PriceWorker] Re-analyzing price for product ${productId}`);

  await refinePrice(productId);

  console.log(`[PriceWorker] Completed price analysis for product ${productId}`);
  return { success: true, productId };
}

async function refinePrice(productId) {
  const product = await Product.findById(productId).populate('category');
  if (!product) throw new Error('Product not found');

  const comparableFilter = {
    category: product.category?._id,
    status: 'sold',
    currencyCode: product.currencyCode || 'USD',
  };
  if (product.brand) {
    const escapedBrand = String(product.brand).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    comparableFilter.brand = new RegExp(`^${escapedBrand}$`, 'i');
  }
  const comparables = await Product.find(comparableFilter)
    .sort({ createdAt: -1 })
    .limit(100)
    .select('price condition brand model specifications currencyCode category');

  const priceRec = await calculateRecommendedPrice({
    category: product.category,
    brand: product.brand,
    model: product.model,
    originalPrice: product.originalPrice,
    yearsUsed: product.yearsUsed,
    condition: product.condition,
    cvConditionScore: product.aiAnalysis?.conditionScore == null ? null : product.aiAnalysis.conditionScore,
    damageScore: product.aiAnalysis?.damageScore == null ? null : product.aiAnalysis.damageScore,
    specifications: product.specifications,
    currencyCode: product.currencyCode || 'USD',
    comparableListings: comparables,
  });

  // ML-Primary price blend: fetch ML quantile estimate and blend with local heuristic
  let finalPriceRec = priceRec;
  try {
    const mlPrice = await estimatePrice({
      listing: {
        category: product.category?.name,
        brand: product.brand,
        model: product.model,
        originalPrice: product.originalPrice,
        yearsUsed: product.yearsUsed,
        condition: product.condition,
      },
      embedding: product.embedding,
      imageUrl: product.images?.[0]?.url,
      comparables: comparables.map((c) => ({
        price: c.price,
        originalPrice: c.originalPrice,
        condition: c.condition,
        category: c.category?.toString(),
        brand: c.brand,
        model: c.model,
      })),
    });

    if (mlPrice) {
      finalPriceRec = blendWithMl(priceRec, mlPrice);
    }
  } catch (err) {
    console.warn(`[PriceWorker] ML price blend failed for ${productId}, using local heuristic: ${err.message}`);
  }

  await Product.findByIdAndUpdate(productId, {
    'aiAnalysis.priceRecommendation': {
      recommendedPrice: finalPriceRec.recommendedPrice,
      minPrice: finalPriceRec.minPrice,
      maxPrice: finalPriceRec.maxPrice,
      confidence: finalPriceRec.confidence,
      explanation: finalPriceRec.explanation,
      factors: finalPriceRec.factors,
      breakdown: finalPriceRec.breakdown,
      source: finalPriceRec.source,
      generatedAt: product.aiAnalysis?.priceRecommendation?.generatedAt || new Date(),
      refinedAt: new Date(),
      // Keep the sweep counter — this assignment replaces the whole object.
      refinementAttempts: product.aiAnalysis?.priceRecommendation?.refinementAttempts || 0,
    },
  });
}

if (require.main === module) {
  (async () => {
  // The queue module resolves its shared Redis connection asynchronously —
  // wait for it before constructing the BullMQ Worker. When Redis is
  // unavailable, don't exit: the in-process queue in queues/index.js will
  // process jobs using handlePriceJob (registered above).
  try {
    await queues.whenConnected;
    await connectDB();
  } catch (err) {
    console.error(
      '[PriceWorker] Redis or MongoDB unavailable — in-process queue will handle jobs instead:',
      err.message
    );
    return;
  }

  const { connection } = queues;

  const priceAnalysisWorker = new Worker(
    'price-analysis',
    handlePriceJob,
    { connection, concurrency: 2 }
  );

  priceAnalysisWorker.on('completed', (job) => {
    console.log(`[PriceWorker] Job ${job.id} (${job.name || 'refine-price'}) completed`);
  });

  priceAnalysisWorker.on('failed', (job, err) => {
    console.error(`[PriceWorker] Job ${job?.id} (${job?.name || 'refine-price'}) failed:`, err.message);
  });

  console.log('[PriceWorker] Price analysis worker started');

  process.on('SIGINT', async () => {
    await priceAnalysisWorker.close();
    process.exit(0);
  });

  process.on('SIGTERM', async () => {
    await priceAnalysisWorker.close();
    process.exit(0);
  });
})();
}
