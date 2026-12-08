const { Worker } = require('bullmq');
const queues = require('../queues');
const connectDB = require('../config/db');
const Product = require('../models/Product');
const Category = require('../models/Category');
const {
  perceptualHashFromBuffer,
  mirrorPerceptualHashFromBuffer,
  orientationHashesFromBuffer,
} = require('../services/imageHash');
const { createCVProvider } = require('../services/cvAdapter');
const { analyzeDetectedObjects } = require('../services/imageClassifier');
const { extractColorHistogram, downloadImageBuffer } = require('../services/imageUtils');
const cvProvider = createCVProvider();
const { calculateRecommendedPrice } = require('../services/priceRecommendation');
const { detectRisk, fuseFraudScores } = require('../services/fraudDetection');
const {
  assessCategoryAgreement,
  assessCrossCategoryImageRepost,
} = require('../services/fraudDetection');
const { cosineSimilarity } = require('../services/textSimilarity');
const dupClient = require('../services/dupClient'); // dupdetect v2 (shadow)
const { runRecoveryScan } = require('../utils/analysisRecovery');

// Local uploads expose browser-facing localhost URLs. Workers run in separate
// containers, so fetch the same backend asset through Compose DNS internally.
const workerImageUrl = (imageUrl) => {
  if (!imageUrl) return imageUrl;
  const internalBase = process.env.INTERNAL_API_URL;
  if (!internalBase) return imageUrl;
  try {
    const parsed = new URL(imageUrl);
    if (['localhost', '127.0.0.1'].includes(parsed.hostname)) {
      return ``;
    }
  } catch { /* retain the original URL and let the normal fetch report errors */ }
  return imageUrl;
};

// Register this worker's job handler with the queues module so the same
// handler runs under both BullMQ (Redis) and the Redis-free in-process
// fallback when Redis is unavailable.
queues.registerHandler('image-processing', handleImageJob);

// --- Extracted job handler (shared by BullMQ worker and in-process fallback) ---
async function handleImageJob(job) {
  // Handle recovery sweep job
  if (job.name === 'analysis-recovery-sweep') {
    const stats = await runRecoveryScan();
    return { success: true, stats };
  }

  const { productId, images, productData, correlationId } = job.data;
    const ANALYSIS_VERSION = '1.0';
    const MAX_ATTEMPTS = 3;

    // Logger with correlation ID
    const log = (level, msg, meta = {}) => {
      const entry = { correlationId, productId, ...meta };
      console[level](`[Worker] ${msg}`, entry);
    };

    try {
      log('log', `Processing images for product ${productId}`);

      // ── Idempotency & Lifecycle: Check current state ────────────────────
      // Keep a full Mongoose document: the risk-fusion phase updates and saves
      // aiAnalysis after the expensive image work. A projection here omitted
      // aiAnalysis and turned every otherwise-successful job into a retry.
      const product = await Product.findById(productId);

      if (!product) {
        log('warn', `Product ${productId} not found — skipping`);
        return { success: false, reason: 'product_not_found' };
      }

      // Skip if already completed with same or newer version
      if (product.analysisStatus === 'completed' &&
          product.analysisVersion === ANALYSIS_VERSION) {
        log('log', `Product ${productId} already analyzed at version ${ANALYSIS_VERSION} — skipping`);
        return { success: true, productId, skipped: true };
      }

      // Skip if another job is already processing (prevent concurrent processing)
      if (product.analysisStatus === 'processing') {
        log('log', `Product ${productId} already being processed — skipping`);
        return { success: true, productId, skipped: true };
      }

      // Transition: pending → processing (atomic)
      const updated = await Product.findByIdAndUpdate(
        productId,
        {
          $set: {
            analysisStatus: 'processing',
            analysisStartedAt: new Date(),
            analysisVersion: ANALYSIS_VERSION,
            lastAnalysisAttemptAt: new Date(),
          },
          $inc: { analysisAttempts: 1 },
        },
        { new: true }
      ).select('analysisAttempts');

      if (!updated) {
        console.warn(`[Worker] Product ${productId} disappeared during transition — skipping`);
        return { success: false, reason: 'product_disappeared' };
      }

      console.log(`[Worker] Processing images for product ${productId} (attempt ${updated.analysisAttempts}/${MAX_ATTEMPTS})`);

      const results = [];
      let coverBuffer = null; // raw cover-image bytes (dupdetect v2 hook)
      for (const image of images) {
        let buffer;
        if (image.buffer) {
          buffer = Buffer.from(image.buffer);
        } else if (image.url) {
          const res = await fetch(workerImageUrl(image.url));
          if (!res.ok) throw new Error(`Failed to fetch image: ${res.status}`);
          buffer = Buffer.from(await res.arrayBuffer());
        } else {
          throw new Error('No image buffer or URL provided');
        }

        // Images were already uploaded to Cloudinary during the request.
        // Reuse the existing URL/publicId instead of uploading again.
        if (!coverBuffer) coverBuffer = buffer;
        const hash = await perceptualHashFromBuffer(buffer);
        const mirrorHash = await mirrorPerceptualHashFromBuffer(buffer);
        const { rotationHashes, vflipHash } = await orientationHashesFromBuffer(buffer);

        // Extract color histogram
        const colorHistogram = await extractColorHistogram(buffer);

        const [condition, damage, classification] = await Promise.all([
          cvProvider.assessCondition(buffer),
          cvProvider.detectDamage(buffer),
          cvProvider.classifyProduct(buffer, {
            filename: image.originalname || 'image.jpg',
            title: productData.title,
          }),
        ]);

        // Multi-object analysis (README §7.12): COCO-SSD boxes → per-crop
        // MobileNet classification + CNN embedding. Best-effort and never
        // blocking — no detections or any failure yields [] and the
        // whole-image analysis above applies exactly as before.
        let detectedObjects = [];
        let detectedImageWidth = 0;
        let detectedImageHeight = 0;
        try {
          const multi = await analyzeDetectedObjects(buffer, {
            filename: image.originalname || 'image.jpg',
            title: productData.title,
          });
          if (Array.isArray(multi.objects)) detectedObjects = multi.objects;
          detectedImageWidth = multi.imageWidth || 0;
          detectedImageHeight = multi.imageHeight || 0;
        } catch (err) {
          console.warn('[Worker] Multi-object analysis warning:', err.message);
        }

        results.push({
          url: image.url,
          publicId: image.publicId,
          hash,
          mirrorHash,
          rotationHashes,
          vflipHash,
          colorHistogram,
          detectedObjects,
          detectedImageWidth,
          detectedImageHeight,
          analysis: {
            conditionScore: condition.score,
            damageScore: damage.score,
            predictedCategory: classification.category,
            classificationConfidence: classification.confidence,
          },
        });
      }

      if (results.length === 0) {
        throw new Error('No images processed successfully');
      }

      // Average CV scores across images. Unavailable analysis (null score)
      // is skipped — a missing visual estimate is never fabricated as 0.
      const conditionScores = results
        .map((r) => r.analysis?.conditionScore)
        .filter((s) => typeof s === 'number' && Number.isFinite(s));
      const damageScores = results
        .map((r) => r.analysis?.damageScore)
        .filter((s) => typeof s === 'number' && Number.isFinite(s));
      const avgCondition =
        conditionScores.length > 0
          ? conditionScores.reduce((s, v) => s + v, 0) / conditionScores.length
          : null;
      const avgDamage =
        damageScores.length > 0
          ? damageScores.reduce((s, v) => s + v, 0) / damageScores.length
          : null;
      const damageLevel =
        avgDamage === null ? null : avgDamage >= 50 ? 'high' : avgDamage >= 25 ? 'medium' : 'low';
      // Primary product selection (README §7.12): the cover image's objects
      // arrive sorted by detection score, so index 0 is the default primary.
      // A seller override (PUT primaryObjectIndex) survives re-runs: it is
      // honoured whenever it still points at a detected object.
      const coverObjects = Array.isArray(results[0]?.detectedObjects)
        ? results[0].detectedObjects
        : [];
      const multiObject = coverObjects.length >= 2;
      const storedPrimary = await Product.findById(productId)
        .select('aiAnalysis.primaryObjectIndex')
        .lean();
      const storedIndex = storedPrimary?.aiAnalysis?.primaryObjectIndex;
      const primaryObjectIndex =
        Number.isInteger(storedIndex) && storedIndex >= 0 && storedIndex < coverObjects.length
          ? storedIndex
          : 0;
      let predictedCategory = results[0]?.analysis?.predictedCategory || 'Other';
      let classificationConfidence = results[0]?.analysis?.classificationConfidence || 0;
      if (multiObject) {
        const primary = coverObjects[primaryObjectIndex];
        if (primary && primary.cropClassification && primary.cropClassification !== 'Other') {
          predictedCategory = primary.cropClassification;
          classificationConfidence = primary.cropConfidence || 0;
        }
      }
      // Bundle photo note (>= 3 objects): informational only, never a risk
      // signal. Displayed to admins/owners; stripped for other viewers.
      let bundleNote = '';
      if (coverObjects.length >= 3) {
        const labels = coverObjects.slice(0, 5).map((o) => o.label).join(', ');
        bundleNote =
          `Bundle photo: ${coverObjects.length} distinct items detected (${labels}). ` +
          'Categorized by the primary item; review the remaining items manually.';
      }

      const category = await Category.findById(productData.category);

      // Category-agreement signal (README §7.9): compare the MobileNet-predicted
      // category to the seller's chosen category. Only a confident disagreement
      // fires (+10); when it does, the suggested category is added to the pHash
      // probe pool so a miscategorised repost cannot dodge the same-category
      // gate (cross-category scan routing).
      const categoryAgreement = assessCategoryAgreement({
        predictedCategory,
        confidence: classificationConfidence,
        chosenCategoryName: category?.name,
      });
      let suggestedCategoryId = null;
      if (categoryAgreement.mismatch) {
        const escaped = String(predictedCategory).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const suggested = await Category.findOne({
          name: { $regex: `^${escaped}$`, $options: 'i' },
        }).select('_id');
        suggestedCategoryId = suggested?._id || null;
      }
      const additionalScanCategories =
        categoryAgreement.mismatch && suggestedCategoryId ? [suggestedCategoryId] : [];

      const comparables = await Product.find({
        category: productData.category,
        status: { $in: ['active', 'sold'] },
      })
        .sort({ createdAt: -1 })
        .limit(30)
        .select('price condition brand model originalPrice yearsUsed embedding');

      // Local baseline calculation
      const priceRec = await calculateRecommendedPrice({
        category,
        brand: productData.brand,
        model: productData.model,
        originalPrice: productData.originalPrice,
        yearsUsed: productData.yearsUsed,
        condition: productData.condition,
        cvConditionScore: avgCondition !== null ? Math.round(avgCondition) : null,
        damageScore: avgDamage !== null ? Math.round(avgDamage) : null,
        specifications: productData.specifications,
        comparableListings: comparables,
      });

      // ML Microservice integration: CLIP Embedding, kNN Price Estimation, Fraud Check
      const mlClient = require('../services/mlClient');
      const primaryUrl = workerImageUrl(results[0]?.url);
      let clipEmbedding = [];

      try {
        if (primaryUrl) {
          const emb = await mlClient.getEmbedding(primaryUrl, { correlationId });
          if (emb && emb.length === 512) {
            clipEmbedding = emb;
          }
        }
      } catch (err) {
        log('warn', `ML embedding failed: ${err.message}`);
      }

      // Image–text mismatch (supporting-only v1 signal, README §7.9). Requires
      // BOTH the CLIP image embedding and a CLIP text embedding of the title —
      // when the ML service is down getTextEmbedding returns null and the check
      // is skipped silently (no error, no risk points).
      let imageTextSimilarity = null;
      if (clipEmbedding.length === 512 && productData.title) {
        try {
          const titleEmbedding = await mlClient.getTextEmbedding(productData.title, { correlationId });
          if (titleEmbedding) {
            imageTextSimilarity = cosineSimilarity(clipEmbedding, titleEmbedding);
          }
        } catch (err) {
          log('warn', `Image-text similarity warning: ${err.message}`);
        }
      }

      // 1. ML Price Estimation — weighted blend with the local heuristic so
      // the transparent baseline is never wholesale-overridden.
      const { blendWithMl } = require('../services/mlClient');
      let finalSuggestedPrice = priceRec.recommendedPrice;
      let finalPriceRange = {
        min: priceRec.minPrice,
        max: priceRec.maxPrice,
        p25: priceRec.minPrice,
        p75: priceRec.maxPrice,
      };
      let priceExplanation = priceRec.explanation;
      let priceFactors = priceRec.factors;
      let priceSource = priceRec.source;
      let priceConfidence = priceRec.confidence;

      try {
        const mlPrice = await mlClient.estimatePrice({
          listing: {
            ...productData,
            condition: productData.condition,
            originalPrice: productData.originalPrice,
            yearsUsed: productData.yearsUsed,
            category: productData.category,
          },
          embedding: clipEmbedding.length === 512 ? clipEmbedding : null,
          imageUrl: primaryUrl,
          comparables: comparables.map((c) => ({
            id: c._id.toString(),
            price: c.price,
            originalPrice: c.originalPrice,
            condition: c.condition,
            category: c.category?.toString(),
            embedding: c.embedding,
          })),
        }, { correlationId });

        if (mlPrice) {
          const blended = blendWithMl(priceRec, mlPrice);
          finalSuggestedPrice = blended.recommendedPrice;
          finalPriceRange = {
            min: blended.minPrice,
            max: blended.maxPrice,
            p25: blended.minPrice,
            p75: blended.maxPrice,
          };
          priceExplanation = blended.explanation;
          priceFactors = blended.factors;
          priceSource = blended.source;
          priceConfidence = blended.confidence;
        }
      } catch (err) {
        log('warn', `ML price estimation warning: ${err.message}`);
      }

      // 2. ML Multi-Modal Fraud Check
      const candidateListingsForFraud = await Product.find({
        _id: { $ne: productId },
        status: { $in: ['active', 'sold', 'pendingReview'] },
      })
        .select('title seller price images embedding aiAnalysis.imageHashes createdAt')
        .limit(100)
        .lean();

      let mlFraud = {
        fraudScore: 0,
        riskLevel: 'low',
        isFlagged: false,
        statusRecommendation: 'active',
        fraudReasons: [],
      };

      try {
        mlFraud = await mlClient.checkFraud({
          listing: {
            _id: productId,
            title: productData.title,
            price: productData.price,
            sellerId: productData.seller || '',
            perceptualHash: results[0]?.hash || '',
            embedding: clipEmbedding,
            imageUrl: primaryUrl,
            images: results.map((r) => ({ url: r.url, hash: r.hash })),
          },
          candidateListings: candidateListingsForFraud.map((cand) => ({
            _id: cand._id.toString(),
            title: cand.title,
            sellerId: cand.seller?.toString() || '',
            embedding: cand.embedding || [],
            imageHashes: cand.aiAnalysis?.imageHashes || (cand.images || []).map((i) => i.perceptualHash).filter(Boolean),
          })),
          categoryMedianPrice: finalSuggestedPrice,
        }, { correlationId });
      } catch (err) {
        log('warn', `ML fraud check warning: ${err.message}`);
      }

      // If fraudScore >= 70 or ML recommended pendingReview, transition listing to pendingReview
      const isHighRisk = mlFraud.fraudScore >= 70 || mlFraud.statusRecommendation === 'pendingReview';
      const updatedStatus = isHighRisk ? 'pendingReview' : 'active';
      const isFlagged = isHighRisk || mlFraud.isFlagged;
      const flagReason = mlFraud.fraudReasons?.length > 0 ? mlFraud.fraudReasons.join('; ') : '';

      // Preserve previously stored hashes — the edit path may have stored
      // mirror/rotation/vflip hashes, and overwriting here would silently erase
      // them (data loss on every background run). Merge: keep all existing
      // entries, add the new unique normal + mirror + orientation hashes.
      const stored = await Product.findById(productId)
        .select('aiAnalysis.imageHashes aiAnalysis.rotationHashes aiAnalysis.vflipHash')
        .lean();
      const newHashes = results.flatMap((r) => [r.hash, r.mirrorHash]).filter(Boolean);
      const mergedHashes = [
        ...new Set([...(stored?.aiAnalysis?.imageHashes || []), ...newHashes]),
      ];
      const newRotations = results.flatMap((r) => r.rotationHashes || []).filter(Boolean);
      const mergedRotations = [
        ...new Set([...(stored?.aiAnalysis?.rotationHashes || []), ...newRotations]),
      ];
      const newVflips = results
        .flatMap((r) => (r.vflipHash ? [r.vflipHash] : []))
        .filter(Boolean);
      const mergedVflips = [
        ...new Set([...(stored?.aiAnalysis?.vflipHash || []), ...newVflips]),
      ];

      const updatedProduct = await Product.findByIdAndUpdate(
        productId,
        {
          embedding: clipEmbedding,
          fraudScore: mlFraud.fraudScore,
          fraudReasons: mlFraud.fraudReasons || [],
          suggestedPrice: finalSuggestedPrice,
          priceRange: finalPriceRange,
          status: updatedStatus,
          isFlagged,
          ...(flagReason ? { flagReason } : {}),
          images: results.map((r, idx) => ({
            url: r.url,
            publicId: r.publicId,
            isPrimary: idx === 0,
            perceptualHash: r.hash,
            colorHistogram: r.colorHistogram,
            productType: 'unknown',
          })),
          aiAnalysis: {
            classification: {
              predictedCategory,
              confidence: classificationConfidence,
            },
            conditionScore: avgCondition !== null ? Math.round(avgCondition) : 0,
            conditionConfidence: conditionScores.length > 0 ? 0.65 : 0.3,
            damageScore: avgDamage !== null ? Math.round(avgDamage) : 0,
            damageLevel,
            damageConfidence: damageScores.length > 0 ? 0.6 : 0.3,
            visualAnalysisAvailable: avgCondition !== null || avgDamage !== null,
            damageDescription: '',
            imageHashes: mergedHashes,
            rotationHashes: mergedRotations,
            vflipHash: mergedVflips,
            priceRecommendation: {
              recommendedPrice: finalSuggestedPrice,
              minPrice: finalPriceRange.min,
              maxPrice: finalPriceRange.max,
              confidence: priceConfidence,
              explanation: priceExplanation,
              factors: priceFactors,
              source: priceSource,
              generatedAt: new Date(),
              // Keep the sweep counter — this $set replaces the whole object.
              refinementAttempts: product.aiAnalysis?.priceRecommendation?.refinementAttempts || 0,
            },
            // Image↔title CLIP cosine similarity (null when the ML service was
            // down). Persisted so later edit re-scores reproduce the signal.
            imageTextSimilarity:
              typeof imageTextSimilarity === 'number' ? imageTextSimilarity : null,
            // Cover-image multi-object detections (§7.12). The primary
            // (first) image drives the listing-level objects; per-image crop
            // detail is recomputed on demand, never persisted per image.
            detectedObjects: Array.isArray(results[0]?.detectedObjects)
              ? results[0].detectedObjects
              : [],
            detectedImageWidth: results[0]?.detectedImageWidth || 0,
            detectedImageHeight: results[0]?.detectedImageHeight || 0,
            multiObject,
            primaryObjectIndex: coverObjects.length > 0 ? primaryObjectIndex : null,
            bundleNote,
            riskAssessment: {
              riskScore: mlFraud.fraudScore,
              riskLevel: mlFraud.riskLevel,
              factors: mlFraud.fraudReasons || [],
              assessedAt: new Date(),
            },
            lastAnalyzedAt: new Date(),
          },
        },
        { new: true }
      );

      if (!updatedProduct) {
        throw new Error('Product not found');
      }

      // Extract CNN features for duplicate detection (async, non-blocking)
      // This is done in background to not slow down the worker. The visual
      // risk assessment below waits for the main flow's riskAssessment write
      // to complete first (mainFlowDone), so the supporting visual signal can
      // never be overwritten by the main flow's product.save() — and can
      // never overwrite it either.
      let resolveMainFlowDone;
      const mainFlowDone = new Promise((resolve) => {
        resolveMainFlowDone = resolve;
      });

      setImmediate(async () => {
        try {
          const axios = require('axios');
          // The ML FastAPI service listens on 8000; 5000 is the backend itself
          // and has no /extract-cnn route (the wrong fallback silently broke
          // CNN feature extraction whenever ML_SERVICE_URL was unset).
          const mlServiceUrl = process.env.ML_SERVICE_URL || 'http://localhost:8000';
          const mlClient = axios.create({ baseURL: mlServiceUrl, timeout: 15000 });

          for (const image of images) {
            if (image.url) {
              try {
                const response = await mlClient.post('/extract-cnn', { imageUrl: workerImageUrl(image.url) });
                if (response.data?.features?.length) {
                  // Update product with CNN features
                  await Product.findByIdAndUpdate(productId, {
                    $set: {
                      'images.$[elem].cnnFeatures': response.data.features,
                      'images.$[elem].productType': response.data.product_type || 'unknown',
                    },
                  }, {
                    arrayFilters: [{ 'elem.url': image.url }],
                  });
                }
              } catch (e) {
                // ML unavailability is a warning, never a fraud signal —
                // listing creation does not depend on the ML service.
                console.warn(`[Worker] CNN extraction failed for ${image.url}:`, e.message);
              }
            }
          }

          // Wait until the main flow has finished writing its riskAssessment
          // so the visual signal below cannot be lost or clobbered.
          await mainFlowDone;

          // Visual product fingerprint comparison (SCRUM-25): CNN features
          // are compared crosswise against other listings. Supporting risk
          // signal only — a visual match never blocks or flags on its own.
          // Best-effort: failures here are warnings, never job failures.
          try {
            const { assessVisualSimilarity } = require('../services/fraudDetection');
            const {
              assessRepeatRelistPattern,
              recordSupportingRiskSignal,
            } = require('../services/fraudDetection');
            const visual = await assessVisualSimilarity({ productId });
            if (visual.available && visual.signal) {
              // Persist through the shared atomic helper so the score, raw
              // factor, and owner-facing generalized category stay in sync.
              // AIAnalysisPanel renders riskFactorCategories when present;
              // omitting it made this supporting signal invisible in the UI.
              await recordSupportingRiskSignal({
                productId,
                ...visual,
                category: 'possible_duplicate_image',
              });
            }

            const repeatRelist = await assessRepeatRelistPattern({ productId });
            if (repeatRelist) {
              await recordSupportingRiskSignal({ productId, ...repeatRelist });
            }
          } catch (e) {
            console.warn(`[Worker] Visual fingerprint comparison failed for ${productId}:`, e.message);
          }
        } catch (e) {
          console.warn(`[Worker] Background CNN extraction failed for ${productId}:`, e.message);
        }
      });

      // Cross-category CLIP image-repost scan (README §7.11): platform-wide and
      // cross-seller. Requires a 512-D CLIP embedding — skipped silently when
      // the ML service is down. detectRisk suppresses it when pHash already
      // fired so it can never exceed the pHash duplicate weight.
      let crossCategoryRepost = null;
      if (clipEmbedding.length === 512) {
        crossCategoryRepost = await assessCrossCategoryImageRepost({
          productId: product._id,
          embedding: clipEmbedding,
          sellerId: product.seller?._id || product.seller,
        });
      }

      try {
        const risk = await detectRisk({
          product,
          hashes: product.aiAnalysis.imageHashes,
          aiAnalysis: product.aiAnalysis,
          imageTextSimilarity,
          categoryMismatch: categoryAgreement.mismatch,
          additionalScanCategories,
          crossCategoryRepost,
        });

        // v1/v2 score fusion (README §8.4): when the ML service returned a
        // calibrated v2 probability, take the max of the two engines so either
        // can escalate but neither can downgrade the other. Legacy pipeline or
        // ML-unavailable -> v1 only.
        const fusion = fuseFraudScores({
          v1RiskScore: risk.riskScore,
          v2FraudProbability: mlFraud.fraudProbability,
        });

        product.aiAnalysis.riskAssessment = {
          riskScore: fusion.riskScore,
          riskLevel: fusion.riskLevel,
          factors: risk.factors,
          riskFactorCategories: risk.riskFactorCategories,
          v1RiskScore: fusion.v1RiskScore,
          v2FraudProbability: fusion.v2FraudProbability,
          fusionMode: fusion.fusionMode,
          assessedAt: new Date(),
        };

        await product.save();

        // Live ANN updates are intentionally fire-and-forget: duplicate and
        // fraud analysis must remain available if the ML service is offline.
        if (clipEmbedding.length === 512) {
          const axios = require('axios');
          axios.post(`${process.env.ML_SERVICE_URL || 'http://localhost:8000'}/ann/add`, {
            id: String(productId), embedding: clipEmbedding,
            category: String(product.category || productData.category || '_global'),
            sellerId: String(product.seller?._id || product.seller || ''),
          }, { timeout: 5000, headers: process.env.ML_SERVICE_API_KEY ? { 'X-API-Key': process.env.ML_SERVICE_API_KEY } : {} })
            .catch((err) => log('warn', `ANN live add failed: ${err.message}`));
        }

        // Transition: processing → completed (atomic)
        await Product.findByIdAndUpdate(productId, {
          $set: {
            analysisStatus: 'completed',
            analysisCompletedAt: new Date(),
            analysisError: '',
          },
        });

        // ---- DupDetect v2 shadow hook (new pipeline, log-only) ----------
        // Ask the v2 service for a verdict on the cover image + text and
        // register the listing in its store. SHADOW mode: verdicts are only
        // logged next to the legacy assessment; status is never changed.
        try {
          const verdict = await dupClient.queryDuplicate({
            listingId: productId,
            sellerId: product.seller?._id || product.seller,
            imageBuffer: coverBuffer,
            title: productData.title,
            description: productData.description,
          }, { correlationId });
          dupClient.logShadowVerdict(productId, verdict, {
            legacy: product.aiAnalysis?.duplicateAssessment?.decision || 'n/a',
          });
          if (dupClient.shouldEnforce(verdict)) {
            const reasons = verdict.reasons || [];
            await Product.findByIdAndUpdate(productId, {
              $set: {
                status: 'pendingReview',
                isFlagged: true,
                flagReason: `DupDetect v2: ${reasons.join('; ') || 'block verdict'}`,
                'aiAnalysis.duplicateAssessment': {
                  decision: verdict.decision, score: verdict.score,
                  match: verdict.match || null, reasons,
                  source: 'dupdetect-v2', assessedAt: new Date(),
                },
              },
            });
          }
          await dupClient.addListing({
            listingId: productId,
            sellerId: product.seller?._id || product.seller,
            imageBuffer: coverBuffer,
            title: productData.title,
            description: productData.description,
          }, { correlationId });
        } catch (dupErr) {
          log('warn', `dupdetect v2 shadow hook failed for ${productId}: ${dupErr.message}`);
        }
      } finally {
        // The main flow's riskAssessment write is done (or has failed) —
        // the background visual block may proceed. Always resolve so it can
        // never hang the worker's event loop.
        resolveMainFlowDone();
      }

      try {
        const { priceAnalysisQueue } = require('../queues');
        await priceAnalysisQueue.add('reprice', { productId }, { delay: 30000 });
      } catch (err) {
        console.warn(`[Worker] Could not enqueue price-analysis job for ${productId}: ${err.message}`);
      }

      console.log(`[Worker] Completed processing for product ${productId}`);
      return { success: true, productId };
    } catch (error) {
      // ── Error handling: Transition to failed if retries exhausted ──────
      const current = await Product.findById(productId)
        .select('analysisAttempts')
        .lean();

      const attempts = current?.analysisAttempts || 1;

      if (attempts >= MAX_ATTEMPTS) {
        // Exhausted retries — mark as failed
        await Product.findByIdAndUpdate(productId, {
          $set: {
            analysisStatus: 'failed',
            analysisFailedAt: new Date(),
            analysisError: error.message.slice(0, 500), // Truncate for safety
          },
        });
        console.error(`[Worker] Product ${productId} analysis FAILED after ${attempts} attempts: ${error.message}`);
      } else {
        // Retries remaining — mark as pending for retry
        await Product.findByIdAndUpdate(productId, {
          $set: {
            analysisStatus: 'pending',
            analysisError: error.message.slice(0, 500),
          },
        });
        console.warn(`[Worker] Product ${productId} analysis error (attempt ${attempts}/${MAX_ATTEMPTS}), will retry: ${error.message}`);
      }
      throw error;
    }
  }
  // When run directly as a worker process, start the BullMQ consumer.
  // When imported as a module, handleImageJob is already registered with
  // queues.registerHandler above — the in-process fallback in queues/index.js
  // will process jobs using this handler when Redis is unavailable.
  if (require.main === module) {
    (async () => {
      try {
        await queues.whenConnected;
        await connectDB();
      } catch (err) {
        console.error(
          '[ImageWorker] Redis or MongoDB unavailable — in-process queue will handle jobs instead:',
          err.message
        );
        return;
      }

      const { connection } = queues;

      const imageProcessingWorker = new Worker(
        'image-processing',
        handleImageJob,
        { connection, concurrency: 2 }
      );

      imageProcessingWorker.on('completed', (job) => {
        console.log(`[ImageWorker] Job ${job.id} completed`);
      });

      imageProcessingWorker.on('failed', (job, err) => {
        console.error(`[ImageWorker] Job ${job?.id} failed:`, err.message);
      });

      console.log('[ImageWorker] Image processing worker started');

      process.on('SIGINT', async () => {
        console.log('[ImageWorker] Shutting down...');
        await imageProcessingWorker.close();
        process.exit(0);
      });

      process.on('SIGTERM', async () => {
        console.log('[ImageWorker] Shutting down...');
        await imageProcessingWorker.close();
        process.exit(0);
      });
    })();
  }
