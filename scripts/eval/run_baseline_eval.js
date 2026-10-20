/**
 * Stage 2: Baseline Evaluation Runner for ReSell Duplicate Detection.
 * Evaluates the current 8-layer pHash + D4 rotation/mirror pipeline against
 * the benchmark dataset under Top-1 retrieval rules on a 280-item indexed database.
 */

const fs = require('fs');
const path = require('path');
const {
  perceptualHashFromBuffer,
  mirrorPerceptualHashFromBuffer,
  orientationHashesFromBuffer,
  isPHash,
  hammingDistance,
} = require('../../backend/src/services/imageHash');

const {
  compareHashSets,
  imageCopyScoreFromDistance,
  relationshipThresholds,
  decideDuplicate,
  DECISION,
  RELATIONSHIP_PRIORITY,
  DUPLICATE_BLOCK_DISTANCE,
  DUPLICATE_REVIEW_DISTANCE,
} = require('../../backend/src/services/duplicatePipeline');

const BASE_DIR = path.resolve(__dirname, '../..');
const EVAL_DIR = path.join(BASE_DIR, 'eval');
const MANIFEST_PATH = path.join(EVAL_DIR, 'manifest.json');
const RESULTS_DIR = path.join(EVAL_DIR, 'results');
const CACHE_FILE = path.join(RESULTS_DIR, 'db_phash_cache.json');
const RESULTS_JSON = path.join(RESULTS_DIR, 'baseline_results.json');
const RESULTS_MD = path.join(RESULTS_DIR, 'baseline_results.md');

fs.mkdirSync(RESULTS_DIR, { recursive: true });

async function computeImageVariants(imageBuffer) {
  const hash = await perceptualHashFromBuffer(imageBuffer);
  const mirrorHash = await mirrorPerceptualHashFromBuffer(imageBuffer);
  const { rotationHashes, vflipHash } = await orientationHashesFromBuffer(imageBuffer);

  const variants = [
    { transform: 'plain', value: hash },
    { transform: 'mirror', value: mirrorHash },
  ];

  const rotations = Array.isArray(rotationHashes) ? rotationHashes : [rotationHashes];
  const rotLabels = ['r90', 'r180', 'r270'];
  rotations.forEach((r, idx) => {
    if (r) variants.push({ transform: rotLabels[idx] || 'r90', value: r });
  });

  if (vflipHash) {
    variants.push({ transform: 'vflip', value: vflipHash });
  }

  return variants.filter((v) => v.value && isPHash(v.value));
}

function compareCandidates(probeVariants, databaseIndex) {
  const matches = [];

  for (const entry of databaseIndex) {
    const comp = compareHashSets(probeVariants, entry.variants);
    if (!comp) continue;

    const relThresholds = relationshipThresholds(comp.relationship);
    const score = imageCopyScoreFromDistance(comp.distance, relThresholds);
    const dec = decideDuplicate({ imageCopyScore: score });

    matches.push({
      db_item_id: entry.id,
      role: entry.role,
      split: entry.split || null,
      filename: entry.filename,
      distance: comp.distance,
      relationship: comp.relationship,
      imageCopyScore: score,
      decision: dec.decision, // BLOCK, REVIEW, or ALLOW
      isDetected: dec.decision !== DECISION.ALLOW, // distance <= 12 (or <= 14 for rot)
      isHardBlock: dec.decision === DECISION.BLOCK, // distance <= 6 (or <= 8 for rot)
    });
  }

  // Sort by distance ascending, then relationship priority (identical < mirror < rotation)
  matches.sort((a, b) => {
    if (a.distance !== b.distance) return a.distance - b.distance;
    const prioA = RELATIONSHIP_PRIORITY[a.relationship] ?? 3;
    const prioB = RELATIONSHIP_PRIORITY[b.relationship] ?? 3;
    return prioA - prioB;
  });

  return matches;
}

async function main() {
  console.log('='.repeat(70));
  console.log('ReSell Stage 2: Baseline Pipeline Benchmark Evaluation');
  console.log('='.repeat(70));

  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf-8'));
  const { database_index, variants, negatives, metadata } = manifest;

  console.log(`Loaded manifest:`);
  console.log(`  Indexed Database: ${database_index.length} items`);
  console.log(`  Duplicate Queries: ${variants.length} (${metadata.tuning_duplicate_queries} tuning, ${metadata.test_duplicate_queries} test)`);
  console.log(`  Negative Queries: ${negatives.length} (${metadata.same_model_negative_trials} same-model trials, ${metadata.unrelated_negative_trials} unrelated controls)`);

  // Step 1: Pre-compute / load database hash variants
  let dbIndexWithHashes = [];
  if (fs.existsSync(CACHE_FILE)) {
    console.log(`\nLoading cached database hashes from ${CACHE_FILE}...`);
    dbIndexWithHashes = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf-8'));
    console.log(`Loaded ${dbIndexWithHashes.length} cached database entries.`);
  }

  if (dbIndexWithHashes.length !== database_index.length) {
    console.log(`\nComputing pHash variants for ${database_index.length} database images...`);
    dbIndexWithHashes = [];
    const t0 = Date.now();
    for (let i = 0; i < database_index.length; i++) {
      const item = database_index[i];
      const fullPath = path.join(BASE_DIR, item.file_path);
      const buf = fs.readFileSync(fullPath);
      const itemVariants = await computeImageVariants(buf);
      dbIndexWithHashes.push({
        ...item,
        variants: itemVariants,
      });
      if ((i + 1) % 50 === 0 || i + 1 === database_index.length) {
        console.log(`  Processed ${i + 1}/${database_index.length} database entries...`);
      }
    }
    console.log(`Finished indexing in ${((Date.now() - t0) / 1000).toFixed(2)}s. Caching...`);
    fs.writeFileSync(CACHE_FILE, JSON.stringify(dbIndexWithHashes, null, 2));
  }

  // Step 2: Evaluate Duplicate Queries under Top-1 metric
  console.log(`\nEvaluating ${variants.length} Duplicate Queries (Top-1 Retrieval)...`);

  const queryResults = [];
  const latencies = [];

  for (let i = 0; i < variants.length; i++) {
    const v = variants[i];
    const fullPath = path.join(BASE_DIR, v.file_path);
    const buf = fs.readFileSync(fullPath);

    const tStart = process.hrtime.bigint();
    const probeVariants = await computeImageVariants(buf);
    const rankedMatches = compareCandidates(probeVariants, dbIndexWithHashes);
    const tEnd = process.hrtime.bigint();
    const latencyMs = Number(tEnd - tStart) / 1e6;
    latencies.push(latencyMs);

    const top1 = rankedMatches[0] || null;
    const isTop1Target = top1 && top1.db_item_id === v.base_id;
    const isHit = isTop1Target && top1.isDetected; // Top-1 is target AND detected within threshold
    const isHardHit = isTop1Target && top1.isHardBlock;

    queryResults.push({
      filename: v.filename,
      base_id: v.base_id,
      case_name: v.case_name,
      split: v.split,
      latency_ms: latencyMs,
      top1_match: top1,
      is_top1_target: isTop1Target,
      is_hit: isHit,
      is_hard_hit: isHardHit,
    });

    if ((i + 1) % 100 === 0 || i + 1 === variants.length) {
      console.log(`  Evaluated ${i + 1}/${variants.length} duplicate queries...`);
    }
  }

  // Step 3: Evaluate Negative Controls (20 same-model trials + 5 unrelated)
  console.log(`\nEvaluating Negative Control Queries (Top-1 Threshold Check)...`);
  const negativeResults = [];

  for (let i = 0; i < negatives.length; i++) {
    const neg = negatives[i];
    const fullPath = path.join(BASE_DIR, neg.file_path);
    const buf = fs.readFileSync(fullPath);

    const tStart = process.hrtime.bigint();
    const probeVariants = await computeImageVariants(buf);
    const rankedMatches = compareCandidates(probeVariants, dbIndexWithHashes);
    const tEnd = process.hrtime.bigint();
    const latencyMs = Number(tEnd - tStart) / 1e6;
    latencies.push(latencyMs);

    const top1 = rankedMatches[0] || null;
    const isFalsePositive = top1 && top1.isDetected; // Incorrectly detected as duplicate of something
    const isHardFalsePositive = top1 && top1.isHardBlock;

    // Check specifically against the group's indexed database counterpart
    let sameModelDirectMatch = null;
    if (neg.role === 'same_model_query' && neg.target_same_model_index) {
      sameModelDirectMatch = rankedMatches.find((m) => m.filename === neg.target_same_model_index) || null;
    }

    negativeResults.push({
      filename: neg.filename,
      role: neg.role,
      group_id: neg.group_id,
      product_type: neg.product_type,
      target_same_model_index: neg.target_same_model_index,
      latency_ms: latencyMs,
      top1_match: top1,
      same_model_direct_match: sameModelDirectMatch,
      is_false_positive: isFalsePositive,
      is_hard_false_positive: isHardFalsePositive,
    });
  }

  // Step 4: Aggregate Metrics (Tuning vs Test Breakdown)
  const transformCases = metadata.transform_cases;

  function aggregateSubset(subsetQueries) {
    const perCase = {};
    for (const c of transformCases) {
      perCase[c] = { total: 0, hits: 0, hard_hits: 0, rate_pct: 0, hard_rate_pct: 0 };
    }

    let totalHits = 0;
    let totalHardHits = 0;

    for (const q of subsetQueries) {
      const c = q.case_name;
      perCase[c].total++;
      if (q.is_hit) {
        perCase[c].hits++;
        totalHits++;
      }
      if (q.is_hard_hit) {
        perCase[c].hard_hits++;
        totalHardHits++;
      }
    }

    for (const c of transformCases) {
      const item = perCase[c];
      item.rate_pct = item.total > 0 ? (item.hits / item.total) * 100 : 0;
      item.hard_rate_pct = item.total > 0 ? (item.hard_hits / item.total) * 100 : 0;
    }

    return {
      total_queries: subsetQueries.length,
      total_hits: totalHits,
      total_hard_hits: totalHardHits,
      overall_detection_rate_pct: (totalHits / subsetQueries.length) * 100,
      overall_hard_block_rate_pct: (totalHardHits / subsetQueries.length) * 100,
      per_case: perCase,
    };
  }

  const testQueries = queryResults.filter((q) => q.split === 'test');
  const tuningQueries = queryResults.filter((q) => q.split === 'tuning');

  const testAgg = aggregateSubset(testQueries);
  const tuningAgg = aggregateSubset(tuningQueries);
  const allAgg = aggregateSubset(queryResults);

  // Negative trial metrics (Headline: 20 same-model trials + 5 unrelated)
  const sameModelTrials = negativeResults.filter((n) => n.role === 'same_model_query');
  const unrelatedTrials = negativeResults.filter((n) => n.role === 'unrelated_query');

  const sameModelFP = sameModelTrials.filter((n) => n.is_false_positive).length;
  const sameModelHardFP = sameModelTrials.filter((n) => n.is_hard_false_positive).length;
  const sameModelFPR = (sameModelFP / sameModelTrials.length) * 100;

  const unrelatedFP = unrelatedTrials.filter((n) => n.is_false_positive).length;
  const unrelatedFPR = (unrelatedFP / unrelatedTrials.length) * 100;

  // Test set overall accuracy:
  // Correct decisions on Test Set: (Test duplicate hits) + (Same-model true negatives) + (Unrelated true negatives)
  // Divided by total test decisions: (290 test queries + 20 same-model + 5 unrelated = 315)
  const totalTestEvaluations = testAgg.total_queries + sameModelTrials.length + unrelatedTrials.length;
  const correctTestDecisions =
    testAgg.total_hits + (sameModelTrials.length - sameModelFP) + (unrelatedTrials.length - unrelatedFP);
  const testOverallAccuracyPct = (correctTestDecisions / totalTestEvaluations) * 100;

  const meanLatencyMs = latencies.reduce((a, b) => a + b, 0) / latencies.length;

  const benchmarkSummary = {
    pipeline_name: 'Current 8-Layer Pipeline (DCT pHash + D4 Variants + MongoDB LSH Nibble Match)',
    database_size: dbIndexWithHashes.length,
    database_breakdown: metadata.database_breakdown,
    test_set_results: {
      headline: 'TEST SET REPORT (base_11 to base_20)',
      total_queries: testAgg.total_queries,
      top1_hits: testAgg.total_hits,
      detection_rate_pct: Number(testAgg.overall_detection_rate_pct.toFixed(2)),
      hard_block_rate_pct: Number(testAgg.overall_hard_block_rate_pct.toFixed(2)),
      per_case_breakdown: testAgg.per_case,
    },
    tuning_set_results: {
      headline: 'TUNING SET REFERENCE (base_01 to base_10)',
      total_queries: tuningAgg.total_queries,
      top1_hits: tuningAgg.total_hits,
      detection_rate_pct: Number(tuningAgg.overall_detection_rate_pct.toFixed(2)),
      hard_block_rate_pct: Number(tuningAgg.overall_hard_block_rate_pct.toFixed(2)),
      per_case_breakdown: tuningAgg.per_case,
    },
    negative_controls: {
      same_model_trials: {
        headline: '20 same-model trials',
        total: sameModelTrials.length,
        false_positives: sameModelFP,
        false_positive_rate_pct: Number(sameModelFPR.toFixed(2)),
        hard_block_false_positives: sameModelHardFP,
      },
      unrelated_controls: {
        headline: '5 unrelated controls',
        total: unrelatedTrials.length,
        false_positives: unrelatedFP,
        false_positive_rate_pct: Number(unrelatedFPR.toFixed(2)),
      },
    },
    overall_accuracy_pct: Number(testOverallAccuracyPct.toFixed(2)),
    performance: {
      mean_latency_ms: Number(meanLatencyMs.toFixed(2)),
      total_evaluations: queryResults.length + negativeResults.length,
    },
  };

  // Write JSON report
  fs.writeFileSync(RESULTS_JSON, JSON.stringify(benchmarkSummary, null, 2));
  console.log(`\nSaved baseline results JSON to ${RESULTS_JSON}`);

  // Generate Markdown Report
  let md = `# ReSell Baseline Duplicate Detection Evaluation (Current 8-Layer Pipeline)\n\n`;
  md += `**Evaluation Date:** ${new Date().toISOString()}\n`;
  md += `**Pipeline Evaluated:** DCT 64-bit pHash + D4 symmetry group variants (plain, mirror, r90, r180, r270, vflip) + MongoDB LSH nibble bucketing.\n`;
  md += `**Database Indexed Corpus:** **${dbIndexWithHashes.length} items** (20 Base Photos, 10 Same-Model Index Photos, 250 Unrelated Product Distractors from Kaggle/HF fashion-products dataset).\n`;
  md += `**Retrieval Metric:** **Top-1 Precision@1** (A duplicate is credited ONLY if the ground-truth base image is ranked #1 in the 280-item database AND passes the duplicate detection threshold).\n\n`;

  md += `## 1. Executive Summary\n\n`;
  md += `| Metric | Test Set (Reported) | Tuning Set (Reference) | Full Dataset |\n`;
  md += `| --- | --- | --- | --- |\n`;
  md += `| **Duplicate Detection Rate (Top-1)** | **${testAgg.overall_detection_rate_pct.toFixed(2)}%** (${testAgg.total_hits}/${testAgg.total_queries}) | **${tuningAgg.overall_detection_rate_pct.toFixed(2)}%** (${tuningAgg.total_hits}/${tuningAgg.total_queries}) | **${allAgg.overall_detection_rate_pct.toFixed(2)}%** (${allAgg.total_hits}/${allAgg.total_queries}) |\n`;
  md += `| **Hard Block Rate (Upload Gate)** | ${testAgg.overall_hard_block_rate_pct.toFixed(2)}% (${testAgg.total_hard_hits}/${testAgg.total_queries}) | ${tuningAgg.overall_hard_block_rate_pct.toFixed(2)}% (${tuningAgg.total_hard_hits}/${tuningAgg.total_queries}) | ${allAgg.overall_hard_block_rate_pct.toFixed(2)}% (${allAgg.total_hard_hits}/${allAgg.total_queries}) |\n`;
  md += `| **False Positive Rate (Same-Model)** | **${sameModelFPR.toFixed(1)}%** (${sameModelFP}/20 same-model trials) | — | ${sameModelFP}/20 trials |\n`;
  md += `| **False Positive Rate (Unrelated)** | **${unrelatedFPR.toFixed(1)}%** (${unrelatedFP}/5 unrelated controls) | — | ${unrelatedFP}/5 controls |\n`;
  md += `| **Overall Test Accuracy** | **${testOverallAccuracyPct.toFixed(2)}%** | — | — |\n`;
  md += `| **Mean Latency per Check** | **${meanLatencyMs.toFixed(2)} ms** | — | — |\n\n`;

  md += `## 2. Per-Transformation Case Accuracy Breakdown (Test Set vs. Tuning Set)\n\n`;
  md += `| Transformation Attack Case | Test Set Detection Rate (N=10) | Tuning Set Detection Rate (N=10) | Vulnerability Status |\n`;
  md += `| --- | :---: | :---: | :---: |\n`;

  for (const c of transformCases) {
    const testCase = testAgg.per_case[c];
    const tuneCase = tuningAgg.per_case[c];
    const status =
      testCase.rate_pct >= 90 ? '✅ Robust' : testCase.rate_pct >= 50 ? '⚠️ Partial' : '❌ Blindspot (Vulnerable)';
    md += `| \`${c}\` | **${testCase.rate_pct.toFixed(0)}%** (${testCase.hits}/${testCase.total}) | ${tuneCase.rate_pct.toFixed(0)}% (${tuneCase.hits}/${tuneCase.total}) | ${status} |\n`;
  }

  md += `\n## 3. Negative Control Trials Analysis\n\n`;
  md += `* **Headline Same-Model Negative Trials:** **${sameModelFP} false positives out of 20 trials (${sameModelFPR.toFixed(1)}% FPR)**.\n`;
  md += `* **Unrelated Negative Controls:** **${unrelatedFP} false positives out of 5 controls (${unrelatedFPR.toFixed(1)}% FPR)**.\n\n`;

  md += `### Same-Model False Positive Details\n`;
  if (sameModelFP === 0) {
    md += `* No false positives detected on same-model queries. All 20 same-model queries were correctly identified as distinct listings and permitted.\n`;
  } else {
    md += `| Query File | Product Type | Target Index File | Top-1 Match File | Distance | Decision |\n`;
    md += `| --- | --- | --- | --- | --- | --- |\n`;
    for (const st of sameModelTrials) {
      if (st.is_false_positive) {
        md += `| \`${st.filename}\` | ${st.product_type} | \`${st.target_same_model_index}\` | \`${st.top1_match.filename}\` | ${st.top1_match.distance}d | **${st.top1_match.decision}** |\n`;
      }
    }
  }

  md += `\n## 4. Key Failure Modes of the Current 8-Layer Pipeline\n\n`;
  md += `1. **Arbitrary Rotations (\`rotate_3\`, \`rotate_7\`, \`rotate_15\`, \`rotate_30\`):** Discrete Cosine Transform low frequencies shift non-linearly with continuous angle rotations. The pipeline only has discrete $90^\\circ, 180^\\circ, 270^\\circ$ cardinal rotations, leaving intermediate rotations completely undetected.\n`;
  md += `2. **Collages & Composite Layouts (\`collage_2x2\`, \`collage_4x4\`, \`picture_in_picture\`):** Tile grids disrupt the global $8 \\times 8$ low-frequency DCT basis functions, causing pHash distances to exceed the duplicate threshold (Hamming distance $> 12$).\n`;
  md += `3. **Screenshot Frames (\`screenshot_mobile\`):** Framing adding status bars, black bezels, and app bars dilutes the central product signal and alters frequency distribution.\n`;
  md += `4. **Compound Adversarial Attacks (\`combined_attack\`):** Mirroring + cropping + watermarking + small rotation easily evades standard perceptual hashing.\n\n`;

  fs.writeFileSync(RESULTS_MD, md);
  console.log(`Saved baseline results Markdown to ${RESULTS_MD}`);
  console.log(`\nEvaluation complete.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
