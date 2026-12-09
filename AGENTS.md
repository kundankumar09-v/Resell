# AGENTS.md — ReSell Agent Guide

Working conventions for AI agents and contributors on this repo.

## SCRUM story convention

- Work is tracked as `SCRUM-n` stories; commits are prefixed `SCRUM-n` (e.g. `SCRUM-27 mirror-hash duplicate detection: ...`).
- **Next free number: SCRUM-40** (1–25 are historical; 26–29 are the SCRUM-26..29 fix series on branch `fix/scrum-26-29`; 30–39 are now taken — SCRUM-30/31 on `audit/full-engineering-audit`, SCRUM-31 server-side hash authority, SCRUM-32 non-pHash hamming guard, SCRUM-33 ML v2 pricing + duplicate fusion, SCRUM-34 Windows MobileNet local-cache loader, SCRUM-35 jest `--maxWorkers=2` runner, SCRUM-36 worker writes true 1280-D MobileNetV2 `cnnFeatures`, SCRUM-37 repository-wide AI guardrail specification, SCRUM-38 degradation + duplicate-gate integration tests, SCRUM-39 ML pipeline benchmark harness).
- New bugs discovered during a story go to a `SCRUM-40+` candidate list — do **not** fix them inside an unrelated story's commit.
- One commit per story. Run the test suites before committing and report pass/fail counts.

### SCRUM-27 semantics note

Implemented per platform semantics: 409 at upload gate only; createProduct stores flat hash list + feeds detectRisk(). Do NOT add a creation-time hard block — deliberate semantic change requiring updates to fraud.test.js / identity.test.js per README §7.4.

Candidate note: createProduct trusts client-echoed hash/mirrorHash — now implemented as SCRUM-31 (mark resolved when the session completes).

## Commit hygiene

- Commit ONLY files touched by the current story, with explicit `git add <paths>`.
- **Never** `git add -A` or `git add .` — the tree regularly carries uncommitted WIP from other stories.
- Untracked throwaway data (`__pycache__/`, `ml-service/eval/data/`) is gitignored — keep it that way.

## Current SCRUM-40+ candidate backlog

1. **Pre-existing frontend test failure:** `frontend/src/test/__tests__/theme-call.test.jsx` — `ThemeContext` does not persist `'light'` to `localStorage` on init (`expect(localStorage.getItem('resell-theme')).toBe('light')` fails; verified failing on the clean baseline before any SCRUM-26..29 changes).
2. **First backend boot takes ~35s** while MobileNet weights are fetched over the network (`server.js` warm-up) — consider caching weights to disk or pinning a local copy. (Partly addressed by SCRUM-34's local-cache loader; the ~70 s ML-service CLIP warm-up remains.)
3. **`cvAdapter.js:31–69` `RemoteMLProvider` is an explicit stub** — logs a warning and always falls back to local heuristics, even when `ML_SERVICE_URL` is set. Real remote CV integration is deferred. (Resolved by SCRUM-33 — the stub was removed.)
4. **Dead config remnants:** `CNN_SIMILARITY_THRESHOLD`, `SIFT_THRESHOLD`, `DUPLICATE_CHECK_TIMEOUT` are defaulted in `validateEnv.js` but never read anywhere.
5. **Dead code:** `backend/src/services/chatService.js` exports broadcast helpers imported by no file — `sockets/index.js` reimplements equivalent logic inline (drift-prone).
6. **`hashing sha256 fallback` in `imageHash.js:113,115`** — when sharp is unavailable, a non-perceptual sha256 slice is stored; those images are invisible to pHash duplicate checks. (Resolved by SCRUM-32 — the sha256 fallback no longer feeds hamming comparisons.)
7. **Backend full-suite flakiness under `jest --runInBand`:** the old `backend/package.json` test script was `jest --runInBand --detectOpenHandles --forceExit`. A full run took ~50 min and failed 19/630 tests with 30 s `beforeEach` hook timeouts (e.g. `possession.test.js`); the identical suite passes 635/635 under `jest --maxWorkers=2`. Note: the suites do **not** share the live `resell` database — `jest.global.setup.js` boots a per-run `mongodb-memory-server` and overrides `MONGODB_URI` (verified: zero test-fixture categories in the live DB). The cause is the single long-lived Jest process retaining TF.js/sharp handles under `--detectOpenHandles`, not application logic. **Resolved by SCRUM-35** — `test` is now `jest --maxWorkers=2` (`forceExit`/`detectOpenHandles` remain set in the `jest` config block; `--runInBand` and `--maxWorkers` are mutually exclusive in Jest).
8. **`images[].cnnFeatures` holds two different vector spaces (pre-existing, found during SCRUM-35 verification):** the live worker (`backend/src/workers/imageProcessor.js:542–548`) posts to the ML service `/extract-cnn`, which is a compatibility shim over `extract_image_embedding()` and therefore returns **512-D CLIP** (verified: byte-identical to `/embed`, L2 = 1.0000) — it writes those 512-D vectors into the field the schema documents as "1280D MobileNetV2 features" (`backend/src/models/Product.js:60`). Meanwhile `backend/scripts/backfill_visual_features.js` (SCRUM-33) writes true **1280-D MobileNetV2** vectors there via the backend's own `extractMobileNetFeatures()`. `productFingerprint.cosineSimilarity` returns `null` on a length mismatch, so a worker-processed listing (512-D) compared against a backfilled listing (1280-D) is silently skipped — the "MobileNetV2" duplicate layer reports unavailable rather than matching. Fix direction: have the worker call the in-process `extractMobileNetFeatures()` (the ML service has no MobileNet — it is CLIP-only), matching the schema and the SCRUM-33 benchmark, and re-backfill existing listings. **Resolved by SCRUM-36** — the worker now extracts the 1280-D vector in-process (`extractMobileNetFeatures()`) and persists it atomically with the rest of the `images[]` entry (so the job never reports `analysisStatus: 'completed'` before the vector is stored); `backfill_visual_features.js` replaces any non-1280-D vector; `backend/src/__tests__/imageProcessorFeatureSpace.test.js` locks the 1280-D/512-D separation in place.
9. **Price v2 interval over-covers its own quantile target (found by SCRUM-39):** the active artifact family is `lightgbm_price_low|high` (quantiles 0.15/0.85 → nominal 70% coverage), but `models_saved/price_v2_conformal.json` still carries `width = 0.27665` / `alpha = 0.2` from the legacy `price_v2_p10|p90` fit and `price_v2.py` applies that delta on top of the already-wider 0.15/0.85 quantiles. Measured over 80 rows of `real_eval/pricing_test.csv`: empirical coverage **0.90** vs nominal **0.70**, mean interval width 268.64, MdAPE 13.84%, p50/p95 latency 14.22 ms / 17.89 ms. Fix direction: refit the conformal delta against the active quantile family (or drop the double widening), then re-measure coverage before widening anything.
10. **Fraud v2 recall at the 0.75 operating point trails the legacy heuristic (found by SCRUM-39):** over 200 labelled rows of `ml-service/eval/data/synthetic_dataset.json`, v2 at 0.75 scores precision 1.0 / recall 0.56 / F1 0.7179 (PR-AUC 0.9279, Brier 0.1746) while the legacy heuristic on the same rows scores 1.0 / 1.0 / 1.0 (Brier 0.0049 on the normalised 0-1 scale); Pearson 0.6922, Spearman 0.7388, decision agreement 0.78. The persisted serving thresholds are stricter still (`fraud_v2_thresholds.json`: flag 0.95 / review 0.475). Caveat: this fixture is the synthetic corpus the v2 model was trained on, so it is **not** a held-out set — re-run `ml-service/scripts/benchmark_pipeline.py` against a held-out suite before acting. The feature space is clean: all 14 engineered features are served, with no missing or unexpected names.
11. **DupDetect review band is permissive against a large corpus (found by SCRUM-39):** with 150 anchors indexed, 62 queries from `real_eval/manifest_test.csv` + `real_eval/manifest_calibration.csv` gave BLOCK-only precision 0.4146 / recall 0.4474 / F1 0.4304 and REVIEW+BLOCK precision 0.4667 / recall 0.5526 / F1 0.506, with every hard/easy negative flagged (24 false positives, 0 true negatives) against `review_from = 0.2185`. p95 latency 3525.70 ms. The §3.1 invariant held on this fixture: 44 cross-seller BLOCKs, 0 single-signal BLOCKs, 0 violations.

## Out of scope (deferred — do not touch without an explicit story)

- `ml-service/` Python FastAPI microservice (CLIP, LightGBM v2 pipelines, HNSW ANN index, shadow mode)
- Redis/BullMQ behavior beyond what exists (queues already degrade gracefully when Redis is down)
- Stripe checkout, offers, orders
- Identity/provenance beyond what exists, seller trust score
- Admin panel, multi-currency / exchange rates
- `cvAdapter.js` RemoteMLProvider stub (resolved by SCRUM-33 — see SCRUM-35+ #3)

## Commands

| Task | Command |
|---|---|
| Backend tests | `cd backend && npm test` |
| Frontend tests | `cd frontend && npm test` |
| Backend dev | `cd backend && npm run dev` (port 5000) |
| Frontend dev | `cd frontend && npm run dev` (port 3000, proxies `/api` + `/socket.io` to :5000) |
| Backend syntax check | `node --check backend/src/<file>` |
| ML service tests | `python -m pytest ml-service/tests -q` |
| ML pipeline benchmark | `python ml-service/scripts/benchmark_pipeline.py --suite <suite.json> --out <report.json>` |
