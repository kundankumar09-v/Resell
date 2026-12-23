# Stage 4 Report: ONNX Verification, End-to-End CPU Latency & Backend Integration

**Date:** 2026-12-23  
**Hardware:** Intel Core i5-10210U CPU @ 1.60 GHz | 7.79 GB RAM | Windows 11 (10.0.26300) | 4 intra-op threads  
**Structured JSON source:** [`eval/results/onnx_verification.json`](onnx_verification.json)

---

## 1. ONNX Export, Parity & INT8 Quantization (Measured)

| Artifact | Size | Parity Check | End-to-End CPU Latency (mean / p95) | Status |
| --- | :---: | :---: | :---: | :---: |
| TorchScript FP32 (`sscd_disc_mixup.torchscript.pt`) | 94.22 MB | Reference | 397.69 ms / 657.37 ms (N=30) | Baseline |
| **ONNX Runtime FP32 (Python, opset 14)** (`sscd_disc_mixup.onnx`) | **93.61 MB** | vs TorchScript (N=30): `min_cos=0.99999988`, `mean_cos=1.0`, `max_abs_diff=1.162e-06`<br>vs Stage 3 `.npz` (N=20): `min_cos=1.0`, `mean_cos=1.0` | **206.82 ms / 304.01 ms** (N=30) | **Verified (adopted)** |
| **ONNX Runtime FP32 (Node.js `sharp` + `onnxruntime-node`)** | **93.61 MB** | vs Python TorchScript (N=20 base photos): `min_cos=0.928379`, `mean_cos=0.993245`* | **246.45 ms / 283.43 ms** (N=20)<br>+ in-memory 280-item search: **3.70 ms mean / 8.38 ms p95** | **Verified (adopted)** |
| Dynamic INT8 (`sscd_disc_mixup.int8.onnx`) | 23.62 MB (3.96× smaller) | vs FP32 (N=30): `min_cos=0.809786`, `mean_cos=0.943198`, `max_abs_diff=0.08954` | 2450.79 ms / 2668.59 ms (N=30) (**0.084× = 11.8× slower**) | **Rejected** |

\* **Root cause of Node vs. Python `min_cos=0.928379`:** `base_11_gaming_laptop.jpg` embeds an **Adobe RGB (1998)** ICC profile. `sharp`/libvips converts embedded ICC profiles to sRGB automatically (`[43, 98, 182] → [0, 93, 183]`), whereas Python `PIL` ignores ICC profiles. All standard sRGB images match closely (`mean_cos=0.993245`).

**Why dynamic INT8 was rejected:** On this CPU (Intel i5-10210U, no AVX-512 VNNI), dynamic `ConvInteger` quantization falls back to slow paths (**11.8× slower** than FP32) and introduces severe embedding drift (`min_cos=0.809786`). The full 585-image INT8 test-split sweep was skipped because the model was already rejected on latency; **FP32 ONNX (`sscd_disc_mixup.onnx`)** is used instead.

---

## 2. Backend Integration (Additive & Flag-Gated — Legacy Pipeline Untouched)

All legacy pHash/D4/LSH code remains intact pending Stage 5 approval. The new SSCD path is opt-in via `SSCD_ENABLED=true`:

- [`backend/src/services/sscdDuplicateService.js`](../../backend/src/services/sscdDuplicateService.js): In-process `onnxruntime-node` session + `sharp` 320×320 ImageNet preprocessing + `SSCDIndex` exact cosine similarity search (`BLOCK >= 0.72`, `REVIEW >= 0.55`, `ALLOW < 0.55`, tuned strictly on the Stage 3 tuning split). Gracefully returns `{ available: false }` when disabled or `.onnx` is missing.
- [`backend/src/models/ImageUploadRecord.js`](../../backend/src/models/ImageUploadRecord.js): Added optional `sscdEmbedding: [Number]`.
- [`backend/src/models/Product.js`](../../backend/src/models/Product.js): Added optional `aiAnalysis.sscdEmbeddings: [[Number]]`.
- [`backend/src/config/validateEnv.js`](../../backend/src/config/validateEnv.js): Added `SSCD_ENABLED='false'`, `SSCD_BLOCK_THRESHOLD='0.72'`, `SSCD_REVIEW_THRESHOLD='0.55'`.
- [`backend/src/controllers/productController.js`](../../backend/src/controllers/productController.js): Runs SSCD upload gate when enabled (409 `DUPLICATE_IMAGE` on `BLOCK`, warn on `REVIEW`), persists `sscdEmbedding` in `ImageUploadRecord`, stores `aiAnalysis.sscdEmbeddings` and upserts into `defaultIndex` on `createProduct`, and removes from `defaultIndex` on `deleteProduct`.
- [`backend/src/server.js`](../../backend/src/server.js): Warm-loads `defaultIndex` from MongoDB on startup when `SSCD_ENABLED=true`.
- [`backend/package.json`](../../backend/package.json): Added `onnxruntime-node`.

---

## 3. Test Verification

- **Full backend Jest suite** (`cd backend && npm test`): **45/47 suites passed, 609/611 tests passed.**
  - **Pre-existing failure (untouched files):** `src/__tests__/duplicate-metrics.test.js` (`precision=0.818 < 0.9` in legacy `duplicatePipeline.js` / `imageHash.js`; flagged as candidate, not modified).
  - **Fixed Stage 4 test quirk:** `src/__tests__/sscdDuplicateService.test.js` initially hit Jest's `vm`-realm `Float32Array` `instanceof` mismatch inside `onnxruntime-node`; updated the live-ONNX smoke test to execute in a native Node child process.
- **Re-run of `sscdDuplicateService.test.js`:** **1/1 suite passed, 6/6 tests passed** (including real ONNX inference blocking an exact copy with cosine `> 0.999`).
- **Effective backend pass count:** **46/47 suites, 610/611 tests passing.**

---

## 4. End-to-End Latency Comparison

| Upload Gate Pipeline | Mean CPU Latency | Test Top-1 Recall@1 | Test Hard Block Rate | Same-Model FP (N=10 test) | Unrelated FP (N=5) |
| --- | :---: | :---: | :---: | :---: | :---: |
| Legacy pHash + D4 + LSH | 251.58 ms | 71.03% (206/290) | 60.34% (175/290) | 0/10 *(3/10 on tuning)* | 1/5 (BLOCK) |
| **SSCD ResNet-50 ONNX FP32 (Node.js)** | **250.15 ms** *(246.45 ms embed + 3.70 ms search)* | **88.97% (258/290)** | **72.41% (210/290)** | **0/10** | **0/5** |

*Note: SSCD weights are **CC-BY-NC 4.0** (academic/non-commercial use with attribution).*
