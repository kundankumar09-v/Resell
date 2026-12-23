# Stage 5 Final Report: SSCD Promoted to Primary Duplicate-Image Gate

**Date:** 2026-12-23  
**Hardware:** Intel Core i5-10210U CPU @ 1.60 GHz | 7.79 GB RAM | Windows 11 (10.0.26300)

---

## 1. What Changed in Stage 5

- **SSCD ONNX FP32 is now the default primary upload and edit duplicate gate** (`SSCD_ENABLED=true` default in dev/production):
  - [`backend/src/config/validateEnv.js`](../../backend/src/config/validateEnv.js): `SSCD_ENABLED` default changed from `'false'` to `'true'`.
  - [`backend/src/services/sscdDuplicateService.js`](../../backend/src/services/sscdDuplicateService.js): defaults `enabled = true` outside `NODE_ENV=test` (opt-in inside Jest so legacy pHash tests remain clean). Explicit `SSCD_ENABLED=false` remains available as a kill-switch.
  - [`backend/src/controllers/productController.js`](../../backend/src/controllers/productController.js):
    - `uploadImages`: skips the legacy `evaluateDuplicateGate` DB scan whenever SSCD is available (SSCD is the sole upload-gate decision maker).
    - `updateProduct`: runs SSCD on newly added images during edit, updates `product.aiAnalysis.sscdEmbeddings` (including retained images when buffers are fetched), and upserts into `defaultIndex`.
  - [`backend/.env.example`](../../backend/.env.example): documented `SSCD_ENABLED`, `SSCD_MODEL_PATH`, `SSCD_BLOCK_THRESHOLD`, `SSCD_REVIEW_THRESHOLD`, and `SSCD_INTRA_OP_THREADS`.
- **Legacy modules marked `@deprecated` for upload-gate use (safely retained — NOT deleted):**
  - [`backend/src/services/duplicatePipeline.js`](../../backend/src/services/duplicatePipeline.js) and [`backend/src/services/imageHash.js`](../../backend/src/services/imageHash.js) are kept in place because `fraudDetection.js`, `visualAdvisory.js`, `imageProcessor.js`, and 12+ existing test suites still import them, and because they serve as the automatic fallback when `SSCD_ENABLED=false` or `eval/models/sscd_disc_mixup.onnx` is absent.

---

## 2. Complete Benchmark Summary (Stages 1–5)

| Pipeline | Mean CPU Latency | Top-1 Recall@1 (`N=290` test) | Hard Block Rate (`N=290`) | Same-Model FP (`N=10` test) | Unrelated FP (`N=5`) |
| --- | :---: | :---: | :---: | :---: | :---: |
| Legacy pHash + D4 + LSH | 251.58 ms | 71.03% (206/290) `[65.6–76.0%]` | 60.34% (175/290) `[54.6–65.8%]` | 0/10 *(3/10 REVIEW on tuning `g04/g05`)* | 1/5 (hard **BLOCK**) |
| **SSCD R50 ONNX FP32 (Primary)** | **250.15 ms** *(246.45 ms embed + 3.70 ms search)* | **88.97% (258/290)** `[84.8–92.1%]` | **72.41% (210/290)** `[67.0–77.2%]` | **0/10** `[0.0–27.8%]` *(0 blocks)* | **0/5** `[0.0–43.5%]` *(0 blocks)* |

- **24/29 transformation cases** passed **10/10** on SSCD (vs. 18/29 on legacy).
- **Remaining known blindspots:** `collage_2x2` (0/10), `collage_4x4` (0/10), `picture_in_picture` (4/10), `combined_attack` (5/10), `rotate_30` (9/10).
- **Dynamic INT8:** tested and **rejected** (`2450.79 ms` mean = `11.8×` slower on this CPU, `min_cos=0.809786`).
- **Node vs. Python parity (N=20 base photos):** `mean_cos=0.993245`, `min_cos=0.928379` (sole outlier `base_11_gaming_laptop.jpg` embeds an Adobe RGB (1998) ICC profile; `sharp` converts ICC to sRGB while `PIL` ignores it).

---

## 3. Verification (Stage 5)

- Targeted Jest run across all 7 affected duplicate/upload/edit suites (`sscdDuplicateService`, `upload-duplicate-block`, `product-edit-verification`, `hash-authority`, `mirror-hash-creation`, `duplicatePipeline`, `duplicate-detection`): **7/7 suites passed, 107/107 tests passed** (including real ONNX inference blocking an exact copy at cosine `> 0.999` and `getConfig` default-flag tests).
- Full backend suite run in Stage 4 (with legacy untouched): **46/47 suites, 610/611 tests passing** (sole pre-existing unrelated failure: `duplicate-metrics.test.js`, `precision=0.818 < 0.9`).

---

## 4. Reproducible Artifacts & License Notes

- **Scripts:** `scripts/eval/{download_benchmark_data,download_distractors,generate_variants,run_baseline_eval,extract_sscd,extract_query_variants,benchmark_sscd,export_and_verify_sscd_onnx,verify_node_sscd_parity}.*`
- **Reports:** `eval/results/{baseline_results,sscd_results,onnx_verification}.json`, `eval/results/{baseline_results,sscd_comparison,stage4_report,stage5_report}.md`.
- **Excluded from git:** `eval/generated/`, `eval/models/*.pt`, `eval/models/*.onnx`, `eval/base/`, `eval/negatives/`, `eval/distractors/`.
- **Licenses:**
  - `facebookresearch/sscd-copy-detection` code: **MIT License**.
  - Pretrained SSCD weights (`sscd_disc_mixup.torchscript.pt` / `.onnx`): **CC-BY-NC 4.0** (academic / research / non-commercial use with attribution; replace/retrain weights before any commercial deployment).
  - Distractor dataset: Hugging Face `ceyda/fashion-products-small` has **no explicit license tag**; source Kaggle card `paramaggarwal/fashion-product-images-dataset` lists **MIT License** (Myntra catalog URLs).
