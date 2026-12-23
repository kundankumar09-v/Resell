/**
 * Stage 4: Verify Node.js (sharp + onnxruntime-node) SSCD embeddings match
 * Python ONNX FP32 embeddings on real benchmark images and measure real
 * end-to-end CPU upload-gate latency inside Node.js.
 *
 * Updates eval/results/onnx_verification.json with a `node_onnxruntime_fp32` block.
 */

const fs = require('fs');
const path = require('path');
const { performance } = require('perf_hooks');
const {
  embedBuffer,
  dotProduct,
  SSCDIndex,
} = require('../../backend/src/services/sscdDuplicateService');

const BASE_DIR = path.resolve(__dirname, '../..');
const MANIFEST_PATH = path.join(BASE_DIR, 'eval/manifest.json');
const MODEL_PATH = path.join(BASE_DIR, 'eval/models/sscd_disc_mixup.onnx');
const ONNX_JSON_PATH = path.join(BASE_DIR, 'eval/results/onnx_verification.json');
const PY_EMB_PATH = path.join(BASE_DIR, 'eval/results/embeddings/temp_sscd_database.npy');

function parseNpyFloat32(filePath) {
  const buf = fs.readFileSync(filePath);
  const headerLen = buf.readUInt16LE(8);
  const header = buf.toString('ascii', 10, 10 + headerLen);
  const shapeMatch = header.match(/'shape':\s*\((\d+),\s*(\d+)\)/);
  if (!shapeMatch) throw new Error(`Unsupported NPY header: ${header}`);
  const rows = Number(shapeMatch[1]);
  const cols = Number(shapeMatch[2]);
  const offset = 10 + headerLen;
  const data = new Float32Array(buf.buffer, buf.byteOffset + offset, rows * cols);
  return { rows, cols, data };
}

function stats(ms) {
  const sorted = [...ms].sort((a, b) => a - b);
  const mean = ms.reduce((a, b) => a + b, 0) / ms.length;
  const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
  return {
    n: ms.length,
    mean_ms: Number(mean.toFixed(2)),
    p50_ms: Number(pct(50).toFixed(2)),
    p95_ms: Number(pct(95).toFixed(2)),
    min_ms: Number(sorted[0].toFixed(2)),
    max_ms: Number(sorted[sorted.length - 1].toFixed(2)),
  };
}

async function main() {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const baseItems = manifest.database_index.filter((it) => it.role === 'database_base');
  const rawBuffers = baseItems.map((it) => fs.readFileSync(path.join(BASE_DIR, it.file_path)));

  // Warmup
  for (let i = 0; i < 3; i++) {
    await embedBuffer(rawBuffers[i], { modelPath: MODEL_PATH });
  }

  const nodeEmbs = [];
  const latMs = [];
  for (let i = 0; i < rawBuffers.length; i++) {
    const t0 = performance.now();
    const emb = await embedBuffer(rawBuffers[i], { modelPath: MODEL_PATH });
    latMs.push(performance.now() - t0);
    nodeEmbs.push(emb);
  }

  // Compare against Python Stage 3 base embeddings (first 20 rows of temp_sscd_database.npy)
  const cosines = [];
  if (fs.existsSync(PY_EMB_PATH)) {
    const py = parseNpyFloat32(PY_EMB_PATH);
    for (let i = 0; i < nodeEmbs.length; i++) {
      const pyVec = py.data.subarray(i * py.cols, (i + 1) * py.cols);
      cosines.push(dotProduct(nodeEmbs[i], pyVec));
    }
  }

  // Measure in-memory cosine search latency across 280 embeddings
  const index = new SSCDIndex();
  const dbCount = fs.existsSync(PY_EMB_PATH) ? parseNpyFloat32(PY_EMB_PATH) : null;
  if (dbCount) {
    for (let i = 0; i < dbCount.rows; i++) {
      index.upsert(`item_${i}`, [dbCount.data.subarray(i * dbCount.cols, (i + 1) * dbCount.cols)]);
    }
  } else {
    nodeEmbs.forEach((e, i) => index.upsert(`item_${i}`, [e]));
  }
  const searchMs = [];
  for (let i = 0; i < nodeEmbs.length; i++) {
    const t0 = performance.now();
    index.search(nodeEmbs[i], { limit: 5 });
    searchMs.push(performance.now() - t0);
  }

  const latStats = stats(latMs);
  const searchStats = stats(searchMs);
  const parity = cosines.length
    ? {
        n: cosines.length,
        min_cosine_sim: Number(Math.min(...cosines).toFixed(6)),
        mean_cosine_sim: Number((cosines.reduce((a, b) => a + b, 0) / cosines.length).toFixed(6)),
      }
    : null;

  const result = {
    runtime: `Node.js ${process.version} + sharp + onnxruntime-node`,
    model_file: 'eval/models/sscd_disc_mixup.onnx',
    parity_vs_python_torchscript_base_n20: parity,
    end_to_end_cpu_latency: latStats,
    in_memory_search_latency_280_items: searchStats,
  };

  console.log(JSON.stringify(result, null, 2));

  if (fs.existsSync(ONNX_JSON_PATH)) {
    const existing = JSON.parse(fs.readFileSync(ONNX_JSON_PATH, 'utf8'));
    existing.node_onnxruntime_fp32 = result;
    fs.writeFileSync(ONNX_JSON_PATH, JSON.stringify(existing, null, 2));
    console.log(`Updated ${ONNX_JSON_PATH}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
