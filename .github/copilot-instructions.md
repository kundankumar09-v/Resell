# ReSell — Engineering & AI Guardrail Specification

> ReSell is an AI-powered peer-to-peer secondhand marketplace: a React SPA, a Node.js/Express REST + Socket.IO API, Node-based Trust/CV workers, and a Python FastAPI ML microservice for multi-layer duplicate detection, CLIP semantic search, fraud risk scoring, product provenance, and price recommendations.

This file is the permanent, authoritative engineering specification for the repository. It applies to every human contributor and every AI coding agent (Copilot, Claude Code, OpenCode, or otherwise) operating in this tree.

**Rule zero:** correctness of the guardrails below outranks completing the requested task. If a task would violate an invariant, stop and surface the conflict instead of implementing it.

---

## Table of Contents

1. [Repository Map](#1-repository-map)
2. [System Architecture & Service Boundaries](#2-system-architecture--service-boundaries)
3. [Non-Negotiable Architectural Invariants](#3-non-negotiable-architectural-invariants)
4. [Environment & Configuration Reference](#4-environment--configuration-reference)
5. [Code Conventions](#5-code-conventions)
6. [Testing & Verification](#6-testing--verification)
7. [Contribution Workflow](#7-contribution-workflow)
8. [Known Traps for AI Agents](#8-known-traps-for-ai-agents)

---

## 1. Repository Map

```text
Resell/
├── frontend/                 React 18 + Vite 6 SPA (port 3000)
│   └── src/
│       ├── App.jsx           Route table (26 routes + 404 catch-all)
│       ├── contexts/         AuthContext, SocketContext, CurrencyContext, ThemeContext
│       ├── pages/            Route-level screens (Marketplace, ProductDetail, Sell, …)
│       ├── services/         api.js (Axios), services.js, productVerification.js
│       └── test/             Vitest setup
├── backend/                  Node.js 24 + Express 4 REST/Socket.IO API (port 5000)
│   ├── src/
│   │   ├── server.js         App bootstrap: Helmet CSP, CORS, rate limits, sanitize, Socket.IO
│   │   ├── config/           db.js, cloudinary.js, corsOrigins.js, validateEnv.js
│   │   ├── controllers/      Request orchestration per domain
│   │   ├── middleware/       auth, validate, upload, audit, correlationId, rateLimiters
│   │   ├── models/           Mongoose schemas
│   │   ├── routes/           Express routers
│   │   ├── services/         Trust, CV, ML-client, payments, notifications
│   │   ├── sockets/          Socket.IO rooms, chat, offers, product status
│   │   ├── queues/           BullMQ queue definitions
│   │   ├── workers/          imageProcessor.js, priceAnalyzer.js
│   │   └── __tests__/        Jest suites
│   └── scripts/              seed.js, backfill_visual_features.js, …
├── ml-service/               Python FastAPI inference service (port 8000)
│   ├── main.py               HTTP API surface
│   ├── models/               clip_model.py (OpenCLIP)
│   ├── pipeline/             price_v2, fraud_v2, ann_index, embedding_cache, dupdetect/
│   └── training/             train_price.py, train_price_v2.py, train_fraud_v2.py, retrain.py
├── docs/                     Architecture, audits, release notes
├── benchmark/ real_eval/ data/   Evaluation corpora (largely gitignored)
├── docker-compose.yml
└── AGENTS.md                 Agent working conventions (SCRUM story workflow)
```

Root `npm run dev` starts backend and frontend concurrently. `npm test` runs the backend Jest suite.

---

## 2. System Architecture & Service Boundaries

### 2.1 Frontend — `frontend/src/` (port 3000)

| Concern | Location | Contract |
|---|---|---|
| Routing | `App.jsx` | 26 route declarations plus a `*` → `NotFound` catch-all. Public: `/`, `/login`, `/register`, `/marketplace`, `/product/:id`, `/seller/:id`. Authenticated: `/favorites`, `/offers`, `/checkout/:id`, `/order-success`, `/order-cancelled`, `/orders`, `/orders/:id`, `/profile`, `/chat`, `/chat/:id`. Seller/admin-gated: `/sell`, `/edit/:id`, `/my-products`. Admin-gated: `/admin/dashboard`, `/admin/users`, `/admin/products`, `/admin/appeals`, `/admin/reports`, `/admin/analytics`, `/admin/categories`. |
| Session state | `contexts/AuthContext.jsx` | JWT **cookie** sessions. The API sets `access_token` and `refresh_token` as cookies — there is **no JSON token field** in the login response. Refresh-token rotation is handled here. |
| Real-time state | `contexts/SocketContext.jsx` | Socket.IO client, room joins, chat/offer/product-status events. |
| Presentation state | `contexts/CurrencyContext.jsx`, `contexts/ThemeContext.jsx` | Multi-currency display formatting and light/dark theme persistence in `localStorage` under `resell-theme`. |
| HTTP client | `services/api.js` | Centralized Axios instance. All REST traffic goes through it; do not create ad-hoc Axios instances. |
| Build | `vite.config.js` | Dev server proxies `/api` and `/socket.io` to `http://localhost:5000`. |

The frontend never receives granular risk factors or internal thresholds — only the generalized fields described in [§3.4](#34-admin-vs-public-factor--pii-redaction).

### 2.2 Backend API — `backend/src/` (port 5000)

`server.js` bootstraps the app in this order:

1. `helmet()` with an explicit `contentSecurityPolicy` configuration.
2. `cors()` with an allowlist resolved by `config/corsOrigins.js` (`CLIENT_ORIGINS`, `isOriginAllowed`). The Socket.IO engine **also** validates the origin on the websocket handshake, not just on the HTTP polling handshake.
3. `cookieParser()` — required before any cookie-authenticated route (checkout in particular).
4. `express-rate-limit` — a global limiter plus dedicated `authLimiter`, `productCreateLimiter`, and `chatLimiter`.
5. `express-mongo-sanitize()` — applied globally before every router.
6. Socket.IO via `sockets/index.js`.
7. MongoDB connection via `config/db.js`. A failed Mongo connection **is fatal** outside of `NODE_ENV=test` — the process exits with code 1. The only retry loop in the bootstrap path is on the **port bind**: an `EADDRINUSE` is retried up to 5 times at 2-second intervals (so a nodemon restart does not crash-loop) before the process gives up.

**Routers** (`routes/`) → **Controllers** (`controllers/`):

| Router | Controller | Responsibility |
|---|---|---|
| `authRoutes.js` | `authController.js` | Register, login, refresh rotation, logout, cookies. |
| `productRoutes.js` | `productController.js` | Listing CRUD; orchestrates duplicate checks, identity verification, media upload, worker enqueue, ML calls, and notifications. |
| `duplicateRoutes.js` | `duplicateAssessmentController.js` | `GET /api/duplicates`, `POST /api/duplicates/analyze`, `PATCH /api/duplicates/:id`, `GET /api/duplicates/:id`. |
| `categoryRoutes.js` | `categoryController.js` | Category CRUD. |
| `chatRoutes.js` | `chatController.js` | Conversations and messages. |
| `checkoutRoutes.js` | `checkoutController.js` | Stripe Checkout session creation and webhook settlement. |
| `offerRoutes.js` | `offerController.js` | Offers on listings. |
| `orderRoutes.js` | `orderController.js` | Order lifecycle after payment. |
| `pricingRoutes.js` | `pricingController.js` | Price recommendation surfaces. |
| `notificationRoutes.js` | `notificationController.js` | In-app notification read state. |
| `reportRoutes.js` | `reportController.js` | User reports. |
| `sellerRoutes.js` | `sellerController.js` | Seller profiles and trust score. |
| `favoriteRoutes.js` | `favoriteController.js` | Wishlists. |
| `exchangeRoutes.js` | `exchangeController.js` | FX rates. |
| `adminRoutes.js` | `adminController.js` | Moderation (products, users, reports, appeals, categories, analytics, audit logs) and async DupDetect tombstone deletion. |
| — | `appealController.js` | Seller appeals against moderation decisions. |

`productController.js` is the listing orchestrator. In order, it: validates the payload, resolves duplicate risk through `services/duplicatePipeline.js`, verifies physical serial/IMEI/VIN ownership through `services/identityVerification.js`, stores media via `config/cloudinary.js`, enqueues background analysis on the BullMQ image queue, calls the Python ML service through `services/mlClient.js`, persists the document, and dispatches user-facing alerts through `services/notificationService.js`.

`services/stripeService.js` creates Stripe Checkout sessions and verifies webhook signatures. `sockets/index.js` owns Socket.IO rooms, message delivery, typing indicators, offer updates, and live product-status events.

### 2.3 Node Trust & CV Layer — `backend/src/services/` and `backend/src/workers/`

The duplicate pipeline is a four-layer graded detector producing a single `ALLOW` / `REVIEW` / `BLOCK` decision (`services/duplicatePipeline.js`):

| Layer | Signal | Implementation | Thresholds |
|---|---|---|---|
| 1 | Orientation-aware DCT pHash | `services/imageHash.js` — 64-bit DCT pHash computed over **6 dihedral variants**: `plain`, `mirror`, `r90`, `r180`, `r270`, `vflip`. Typed LSH buckets with an uncovered-pair fallback scan. The pipeline also classifies the dihedral relationship between two matching variants. | `DUPLICATE_BLOCK_DISTANCE=6`, `DUPLICATE_REVIEW_DISTANCE=12` (same-seller); `DUPLICATE_CROSS_BLOCK_DISTANCE=8`, `DUPLICATE_CROSS_REVIEW_DISTANCE=14` (cross-seller) |
| 2 | MobileNetV2 visual similarity | `services/imageClassifier.js` — TF.js MobileNet v2 (alpha 1.0) producing **1280-D** `extractMobileNetFeatures()`, plus COCO-SSD multi-object crop extraction (`score ≥ 0.5`, NMS IoU `0.6`, max `8` crops). `services/productFingerprint.js` computes crop and whole-image cosine similarity for primary-item classification and same-seller relist / double-sell detection. | `SAME_SELLER_SIM_THRESHOLD=0.82`, `SAME_SELLER_WHOLE_SIM_THRESHOLD=0.85`, `SAME_SELLER_CROP_COLOR_COSINE=0.78`, `SAME_SELLER_COLOR_CORR=0.85`; score-side `IMAGE_COPY_BLOCK_SCORE=0.90`, `IMAGE_COPY_REVIEW_SCORE=0.75`, `PHYSICAL_ITEM_BLOCK_SCORE=0.97`, `PHYSICAL_ITEM_REVIEW_SCORE=0.90` |
| 3 | CLIP semantic search | `services/vectorSearch.js` — 512-D OpenCLIP ViT-B/32 vector search, default top-K `50`. | `CLIP_DUPLICATE_SIMILARITY_THRESHOLD=0.8310` |
| 4 | Text similarity | `services/textSimilarity.js` — normalized character 3-gram Jaccard (pure JS, zero-dependency fallback) or CLIP text cosine when the ML service is reachable. | `TEXT_DUPLICATE_SIMILARITY_THRESHOLD=0.85` (Jaccard), `0.92` (CLIP text cosine, `fraudDetection.js`) |

Supporting services:

- `services/identityVerification.js` + `services/provenance.js` — salted HMAC-SHA256 identifier registry (`IDENTIFIER_HASH_SALT`) for IMEI (exactly 15 digits), VIN (exactly 17 uppercase alphanumerics), and serial numbers (≥ 4 uppercase alphanumerics). 6-character proof-of-possession challenges from a 32-character ambiguity-free alphabet, valid for 24 h (`VERIFICATION_CODE_TTL_MS`). `ProvenanceEvent` records form a hash chain: `sha256(previousHash + eventType|ownerId|listingId|transactionId|timestamp)`. A legacy pre-salt SHA-256 hash is accepted **only** for lazy migration lookups.
- `services/fraudDetection.js` — unified fraud risk aggregation with v1/v2 max-fusion. The v1 scorer is authoritative for listing status (`high ≥ 50`, `medium ≥ 25` on a 0–100 additive scale); v2 runs in shadow and never overrides it.
- `services/computerVision.js` — Sharp-based condition and damage pixel heuristics.
- `services/priceRecommendation.js` — local deterministic pricing that works with no ML service.
- `services/textScamAnalyzer.js` — lexical scam-text analysis.
- `services/dupClient.js` — client for the standalone DupDetect v2 service, used in shadow mode.
- `services/mlClient.js` — Axios client for the Python service (`/embed`, `/text-embed`, `/fraud-check`, `/price-estimate`).
- `services/notificationService.js` — creates and pushes in-app notifications backed by `models/Notification.js`.
- `services/trustScore.js`, `services/similarProducts.js`, `services/visualAdvisory.js`, `services/exchangeRates.js`, `services/priceSweep.js`, `services/refreshTokenService.js`, `services/cvAdapter.js`, `services/imageUtils.js` — supporting computations.

**BullMQ workers:**

- `workers/imageProcessor.js` — the main analysis worker. Runs pHash extraction, MobileNet + COCO-SSD classification, Sharp condition/damage heuristics, local price estimation, unified fraud risk aggregation, lexical scam-text analysis, the four-layer duplicate assessment, and DupDetect v2 shadow evaluation, then enqueues `workers/priceAnalyzer.js`.
- `workers/priceAnalyzer.js` — price-analysis follow-up worker.
- `queues/index.js` — queue definitions. `registerHandler` is a **no-op under `isTest`**, so worker handlers are not reachable from tests through the queue path; export the handler directly for unit testing.

### 2.4 Python ML Service — `ml-service/` (port 8000)

`ml-service/main.py` exposes the HTTP surface:

| Endpoint | Purpose |
|---|---|
| `GET /health` | Liveness, pipeline version, feature-flag state. |
| `GET /pipeline-stats` | Pipeline counters and drift reporting. |
| `POST /feedback` | Outcome feedback ingest for retraining. |
| `POST /ann/add` | Add a vector to the ANN index. |
| `POST /embed` | 512-D CLIP image embedding. |
| `POST /text-embed` | 512-D CLIP text embedding. |
| `POST /fraud-check` | Fraud scoring (legacy or v2 depending on the flag). |
| `POST /price-estimate`, `POST /price/estimate` | Price estimate (legacy or v2). |
| `POST /extract-cnn` | **Compatibility shim only.** It forwards to `extract_image_embedding()` and therefore returns a **512-D CLIP** vector. It must never be used as a source of MobileNet features. |

Pipelines and models:

- `pipeline/embedding_cache.py` — in-memory LRU cache keyed by the SHA-256 of the image URL or text, truncated to 32 hex characters. Capacity `EMBED_CACHE_SIZE=4096`.
- `models/clip_model.py` — OpenCLIP `ViT-B-32`, pretrained `laion2b_s34b_b79k`, producing L2-normalized **512-D** image and text embeddings. Falls back to a deterministic feature projection if `open_clip` fails to load.
- `pipeline/price_v2.py` — `QuantilePriceModelV2`: LightGBM quantile regression on `log1p(price)` with domain features (category / brand / condition / age / original price / specs / group median), a MAD-based outlier cut, and a conformal prediction interval.
  - **Real-data artifacts** `models_saved/lightgbm_price_low.txt` / `_mid.txt` / `_high.txt` are trained by `training/train_price.py` at quantiles **0.15 / 0.50 / 0.85**. The runtime variable and response key names remain legacy (`q10`, `q50`, `q90`, `p10_log`, `p50_log`, `p90_log`) and describe a 70 % interval.
  - **Legacy artifacts** `models_saved/price_v2_p10/p50/p90.txt` are trained by `training/train_price_v2.py` at quantiles **0.1 / 0.5 / 0.9** (`config.PRICE_QUANTILES`) and describe an 80 % interval.
  - When quoting interval coverage, name the artifact family — do not assume `q10` means the 10th percentile.
- `pipeline/fraud_v2.py` — `CalibratedFraudClassifier`, a calibrated LightGBM binary classifier over **14** features in a fixed `FEATURE_ORDER` (`max_cross_seller_emb_sim`, `min_cross_phash_dist`, `cross_phash_exact`, `max_same_seller_emb_sim`, `same_seller_relist`, `clip_image_text_sim`, `price_zscore_category`, `log_account_age_hours`, `listings_per_hour`, `aspect_ratio`, `is_stock_dimensions`, `has_suspicious_software`, `vision_llm_flag_count`, `vision_llm_confidence`). Thresholds come from `models_saved/fraud_v2_thresholds.json` (currently flag `0.95` / review `0.475`), which **overrides** the env fallbacks `FRAUD_HIGH_THRESHOLD=0.60` / `FRAUD_MEDIUM_THRESHOLD=0.30`.
- `pipeline/ann_index.py` — persistent FAISS `IndexHNSWFlat(dimension, 32, faiss.METRIC_INNER_PRODUCT)` with `hnsw.efSearch = ANN_EF_SEARCH (64)`, per-category and global graphs, and SHA-256 sidecar checksums for the persisted index.
- `pipeline/dupdetect/` — standalone DupDetect v2 pipeline (also runnable as its own service on `:8100`):
  - `hashing.py` — Stage 1: D4×6 pHash plus 256-bit PDQ, a Multi-Index Hash over the 6 pHash variants, a BK-tree over PDQ (`PDQ_MATCH_MAX_DIST=32`, `MIN_PDQ_QUALITY=20`), and the tombstone store.
  - `embeddings.py` — Stage 2: Meta SSCD (`sscd_disc_mixup`) **512-D** copy-detection embeddings with HNSW search and FPR-calibrated thresholds (`threshold_at_fpr`, target FPR 2 %).
  - `pipeline.py` — Stage 5: the fused 5-signal engine over hash, SSCD embedding, hardware identifier (Luhn-validated IMEI/serial), text, and tombstones, with strict 2-signal cross-seller block gating. Block/review thresholds are **measured** and persisted to `pipeline/dupdetect/thresholds.json` (`block_thr`, `review_from`).
  - `preprocess.py`, `text_signal.py`, `variants.py`, `api.py` — image/video preprocessing, text signal, variant helpers, and the standalone HTTP surface.
- `pipeline/config.py` — the master feature flag `ML_PIPELINE_V2` (see [§4.3](#43-ml-service-)).

### 2.5 Data & Infrastructure — `backend/src/models/` and `backend/src/config/`

| Component | Location | Notes |
|---|---|---|
| MongoDB | `config/db.js` | Primary document store via Mongoose. |
| Cloudinary | `config/cloudinary.js` | Image hosting and asset storage. |
| Redis 7 | `queues/index.js` | BullMQ broker. The system **degrades gracefully** when Redis is unavailable; queues stay disabled and listings still succeed. |

Mongoose models: `Product`, `User`, `Category`, `Notification`, `ImageUploadRecord`, `ProductIdentity`, `ProvenanceEvent`, `Sale`, `Offer`, `Conversation`, `Message`, `Review`, `Report`, `Appeal`, `Favorite`, `AuditLog`, `RefreshToken`.

`models/Product.js` stores listing metadata plus the visual-feature payload that the duplicate layers depend on:

- `images[].perceptualHash` — server-computed pHash for that image.
- `images[].cnnFeatures` — **1280-D MobileNetV2** feature vector.
- `images[].colorHistogram` — 48-bin color histogram.
- `images[].productType`, `images[].width`, `images[].height`.
- `embedding` — **512-D CLIP** vector for the listing.
- `aiAnalysis` — `imageHashes`, `rotationHashes`, `vflipHash`, `conditionScore`, `damageScore`, `classification`, `detectedObjects`, `riskAssessment`, `duplicateAssessment`, `priceRecommendation`.

---

## 3. Non-Negotiable Architectural Invariants

These are hard constraints. A change that violates one of them is a defect, regardless of test outcomes.

### 3.1 No Single Visual Signal Auto-Blocks

MobileNetV2 similarity and OpenCLIP similarity are **supporting evidence only**. A cross-seller hard `BLOCK` decision in DupDetect v2 requires at least **two** corroborating signals (hash + SSCD, hash + text, SSCD + text), a repost-after-delete tombstone match, or a hardware-identifier match with visual support. The same rule governs the Node pipeline: `physicalItemScore` may only reach `BLOCK` when `fused.corroborated` is true.

Rationale: two different sellers legitimately owning the same model is normal resale, not fraud. Single-signal auto-blocking produces false positives that destroy legitimate listings.

Do not add a creation-time hard block on visual similarity alone. The upload gate returns `409` only for server-side hash-authority conflicts; `createProduct` stores the flat hash list and feeds `detectRisk()`.

### 3.2 Server-Side Hash Authority

Perceptual hashes are always computed from the **raw uploaded image buffer** and persisted in `ImageUploadRecord`. Product edits re-verify hashes against those server records. Client-supplied hashes are never trusted over server records.

Any code path that accepts a client-provided hash, or that lets a client override a server hash, breaks this invariant.

### 3.3 Graceful Degradation

`POST /api/products` and product editing **must never fail** because Redis, the Python ML service on `:8000`, or DupDetect on `:8100` is unavailable. The system falls back cleanly to local Sharp / pHash / MobileNet heuristics and deterministic pricing.

Concretely:

- Every outbound ML call is wrapped and has a local fallback path.
- Every worker step has a defined "unavailable" result rather than an exception that aborts the pipeline.
- BullMQ queue creation is best-effort; the listing is still persisted.
- `extractMobileNetFeatures()` returns `null` on failure instead of throwing, so a corrupt buffer degrades one field rather than the whole job.

A change that turns an optional dependency into a hard requirement is a regression.

### 3.4 Admin vs. Public Factor & PII Redaction

Granular risk-factor strings and internal thresholds are **admin-only**. Public buyer and seller responses expose only generalized `riskFactorCategories` and non-punitive advisories. The same split applies to duplicate-assessment reasons and threshold values.

Raw IMEI, VIN, and serial numbers are **never stored and never exposed** — only salted HMAC-SHA256 digests keyed by `IDENTIFIER_HASH_SALT`. The salt must be set explicitly in production; `IDENTIFIER_HASH_SALT` is intentionally absent from the backend's default map and falls back to a constant only in local development.

Never log raw identifiers, raw tokens, or full risk-factor payloads at info level.

### 3.5 Listing Media Bounds

`MIN_IMAGES = 3` and `MAX_IMAGES = 8` are enforced in `middleware/validate.js` and sourced from the single source of truth in `backend/src/constants.js`. Do not duplicate these literals elsewhere; import them.

### 3.6 Feature-Space Separation (1280-D MobileNetV2 vs. 512-D CLIP)

`images[].cnnFeatures` is a **1280-D MobileNetV2** vector. The listing-level `embedding` is a **512-D CLIP** vector. These are different vector spaces and must never be interchanged.

This matters mechanically: `services/productFingerprint.js` `cosineSimilarity()` returns `null` on a length mismatch, so a product whose `cnnFeatures` accidentally hold CLIP vectors silently drops out of the MobileNetV2 duplicate layer instead of failing loudly.

Rules:

- Only the in-process `extractMobileNetFeatures()` (`services/imageClassifier.js`) may write `cnnFeatures`.
- The ML service's `/extract-cnn` endpoint is CLIP-only and must never be a source for `cnnFeatures`.
- The worker persists `cnnFeatures` **atomically with the rest of the `images[]` entry**, in the same awaited update that writes `perceptualHash` and `colorHistogram`. A job must never report `analysisStatus: 'completed'` before the vector is stored.
- Backfills (`backend/scripts/backfill_visual_features.js`) must validate the extracted dimension and replace any stored vector whose length is not 1280.
- Any new consumer of `cnnFeatures` must handle `null`/empty vectors explicitly.

### 3.7 Dual-Model Fraud Stacking

Fraud scores use a **dual-model architecture**: a deterministic rule-based v1 scorer and a learned LightGBM v2 scorer. The v1 score is authoritative for listing status; v2 is fused as a **maximum** and runs in shadow mode by default. The v2 flag states are `0` (legacy only), `shadow` (both run, legacy served, both logged), and `1` (v2 served).

---

## 4. Environment & Configuration Reference

### 4.1 Backend — `backend/.env` (validated by `backend/src/config/validateEnv.js`)

**Required:** `MONGODB_URI` (or `MONGO_URI`), `JWT_SECRET`.
**Required in production only:** `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `CLIENT_URL`.

`JWT_SECRET` must be **stable across restarts** — there is no per-boot random fallback, because changing it invalidates every access *and* refresh token and logs every user out. It must be at least 32 characters and must not look like a placeholder.

| Key | Default | Notes |
|---|---|---|
| `PORT` | `5000` | |
| `NODE_ENV` | `development` | |
| `JWT_ACCESS_EXPIRE` | `15m` | |
| `JWT_REFRESH_EXPIRE` | `7d` | |
| `REDIS_URL` | `redis://localhost:6379` | BullMQ broker; optional at runtime. |
| `ML_SERVICE_URL` | `http://localhost:8000` | |
| `ML_SERVICE_API_KEY` | `''` | Sent as `X-Service-Token` when set. |
| `HASH_SIMILARITY_THRESHOLD` | `12` | pHash Hamming distance; consumed by `constants.js` and `fraudDetection.js`. |
| `DUPLICATE_BLOCK_DISTANCE` | `6` | Same-seller pHash distance for `BLOCK`. |
| `DUPLICATE_REVIEW_DISTANCE` | `12` | Same-seller pHash distance for `REVIEW`. |
| `DUPLICATE_CROSS_BLOCK_DISTANCE` | `8` | Cross-seller pHash distance for `BLOCK`. |
| `DUPLICATE_CROSS_REVIEW_DISTANCE` | `14` | Cross-seller pHash distance for `REVIEW`. |
| `IMAGE_COPY_BLOCK_SCORE` | `0.90` | Fused image-copy score for `BLOCK`. |
| `IMAGE_COPY_REVIEW_SCORE` | `0.75` | Fused image-copy score for `REVIEW`. |
| `PHYSICAL_ITEM_BLOCK_SCORE` | `0.97` | Physical-item score for `BLOCK` (requires corroboration). |
| `PHYSICAL_ITEM_REVIEW_SCORE` | `0.90` | Physical-item score for `REVIEW`. |
| `VISUAL_SIMILARITY_MEDIUM_THRESHOLD` | `0.90` | |
| `VISUAL_SIMILARITY_STRONG_THRESHOLD` | `0.97` | |
| `SAME_SELLER_SIM_THRESHOLD` | `0.82` | |
| `SAME_SELLER_WHOLE_SIM_THRESHOLD` | `0.85` | |
| `SAME_SELLER_CROP_COLOR_COSINE` | `0.78` | |
| `SAME_SELLER_COLOR_CORR` | `0.85` | |
| `DUPLICATE_SCAN_CAP` | `500` | Candidate cap for duplicate scans. |
| `VISUAL_SCAN_CAP` | `200` | Candidate cap for visual scans. |
| `CLIP_DUPLICATE_SIMILARITY_THRESHOLD` | `0.8310` | CLIP layer review threshold. |
| `CLIP_DUPLICATE_SCAN_K` | `50` | Top-K for CLIP vector search. |
| `TEXT_DUPLICATE_SIMILARITY_THRESHOLD` | `0.85` | Character 3-gram Jaccard threshold. |
| `OBJECT_DETECTION_MIN_SCORE` | `0.5` | COCO-SSD confidence floor. |
| `OBJECT_DETECTION_IOU_THRESHOLD` | `0.6` | COCO-SSD NMS IoU. |
| `OBJECT_DETECTION_MAX_OBJECTS` | `8` | Max crops per image. |
| `OBJECT_DETECTION_CROP_PADDING` | `0.1` | |
| `OBJECT_DETECTION_MAX_DIM` | `800` | |
| `ML_BLEND_WEIGHT` | `0.7` | Legacy ↔ ML price/fraud blend weight. |
| `DUPDETECT_SERVICE_URL` | `http://localhost:8100` | Standalone DupDetect v2. |
| `DUPDETECT_SHADOW` | `true` | DupDetect runs in shadow mode. |
| `DUPDETECT_TIMEOUT_MS` | `15000` | |
| `MOBILENET_MODEL_URL` | `''` | Optional local weight override for the TF.js MobileNet loader. |
| `MAX_IMAGE_SIZE` | `10485760` | Bytes (10 MB). |
| `IDENTIFIER_HASH_SALT` | *(none)* | **Intentionally not defaulted.** Required in production; `provenance.js` supplies a local-development fallback and warns. |

### 4.2 Backend infrastructure keys (not in the default map)

`CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `CLIENT_URL`.

### 4.3 ML Service — `ml-service/.env`

| Key | Default | Notes |
|---|---|---|
| `ML_PIPELINE_V2` | `0` | Master flag: `0` = legacy served; `shadow` = both run, legacy served, both logged; `1` = v2 served. |
| `MODEL_DIR` | `ml-service/models_saved` | Artifact root. |
| `FRAUD_HIGH_THRESHOLD` | `0.60` | Env fallback only; the thresholds JSON overrides it. |
| `FRAUD_MEDIUM_THRESHOLD` | `0.30` | Env fallback only. |
| `PRICE_CONFORMAL_ALPHA` | `0.20` | 80 % conformal interval coverage. |
| `PRICE_SOLD_WEIGHT` | `2.0` | Sold comparables weigh more. |
| `PRICE_OUTLIER_MAD` | `3.0` | MAD-based outlier cut. |
| `PRICE_MIN_COMPS_FOR_ML` | `8` | |
| `KNN_NEIGHBORS` | `12` | |
| `EMBED_CACHE_SIZE` | `4096` | Embedding LRU capacity. |
| `ANN_EF_SEARCH` | `64` | FAISS HNSW `efSearch`. |
| `STAGE_TIMEOUT_S` | `3.0` | Per-stage timeout with rule fallback. |
| `DUPLICATE_EMB_SIM_THRESHOLD` | *(measured)* | Env override > `models_saved/duplicate_threshold.json` > `0.88`. |
| `NVIDIA_API_KEY`, `NVIDIA_BASE_URL`, `NVIDIA_VISION_MODEL`, `NVIDIA_TIMEOUT_S`, `NVIDIA_IMAGE_SIZE` | — | Vision-LLM integration; called only inside the uncertainty band. |
| `PREDICTION_LOG_PATH` | `ml-service/models_saved/predictions.jsonl` | |

### 4.4 Frontend

`VITE_*` variables only. `VITE_API_URL` (default `/api`) is the sole one in use — it sets the Axios `baseURL` in `services/api.js`. The dev server proxies `/api` and `/socket.io` to `http://localhost:5000`.

---

## 5. Code Conventions

### 5.1 Backend — `backend/`

- **CommonJS**: `require` / `module.exports`. No ESM `import` in `backend/src`.
- **Self-explanatory naming, no inline comments.** Prefer clear identifiers and short functions over commented code. If a non-obvious constraint must be recorded, put it in a module-level docstring or a JSDoc block above the function — not scattered `//` lines.
- **Layers:** `routes/` → `controllers/` → `services/` → `models/`. Controllers orchestrate; services compute; models declare schema. Do not put business logic in route handlers.
- **Errors:** throw `AppError` (`utils/AppError.js`) with a machine-readable `code`. Never leak stack traces to clients.
- **Async:** every route handler and service entry point that performs I/O is `async` and handles rejection explicitly.
- **Optional dependencies:** wrap ML-service, Redis, and DupDetect calls so a failure degrades instead of throwing.
- **Config:** read environment through `config/validateEnv.js` defaults or `process.env` at module load — never hardcode a threshold literal at a call site. Import shared limits from `src/constants.js`.
- **Tests:** Jest in `backend/src/__tests__/*.test.js`. Name the file after the unit under test.

### 5.2 ML Service — `ml-service/`

- **Type-annotated Python** on function signatures (`Dict[str, Any]`, `Optional[float]`, `Tuple[float, float]`, …).
- **Self-explanatory naming, no inline comments.** Use module and class docstrings for non-obvious rationale.
- Pydantic request models for every endpoint body; FastAPI `Depends` for auth (`X-Service-Token`).
- Guard every heavy import (`open_clip`, `faiss`, `lightgbm`, `torch`) behind a try/except and degrade to a documented fallback. The service must import and boot on a machine with none of those installed.
- Feature vectors must state their dimension in a module-level constant or a docstring; the Node and Python sides must agree exactly.

### 5.3 Frontend — `frontend/`

- **ESM** (`"type": "module"`), function components with hooks, Tailwind utility classes, `clsx` for conditional class composition, `framer-motion` for animation, `react-hot-toast` for user-facing notifications.
- All HTTP goes through `services/api.js`.
- Route-level code splitting via `React.lazy` + `Suspense` (already established in `App.jsx`).
- Vitest + Testing Library for component tests.

### 5.4 Cross-Cutting

- Never commit secrets, `.env` files, model binaries, evaluation corpora, or generated indexes. `.gitignore` uses anchored rules — re-check `git check-ignore` when adding paths.
- Never use `git add -A` or `git add .` in this repository; the working tree routinely carries unrelated WIP. Stage explicit paths.
- Do not modify `ml-service/` behavior unless the task explicitly targets it; the Python service is a separately-versioned subsystem.

---

## 6. Testing & Verification

| Suite | Command | Notes |
|---|---|---|
| Backend | `npm --prefix backend test` | `jest --maxWorkers=2`. `forceExit` and `detectOpenHandles` live in the `jest` config block. `--runInBand` and `--maxWorkers` are mutually exclusive in Jest — never combine them. |
| Backend (single file) | `cd backend && npx jest src/__tests__/<file>.test.js` | |
| Frontend | `npm --prefix frontend test` | `vitest run`. |
| Frontend build | `npm --prefix frontend run build` | |
| Syntax check | `node --check backend/src/<file>` | |

`jest.global.setup.js` boots a **per-run `mongodb-memory-server`** and overrides `MONGODB_URI`. The test suites therefore never touch the live `resell` database, and `MONGODB_URI` is not the same store in tests and in development.

The single long-lived Jest process (`--runInBand --detectOpenHandles`) retains TF.js/sharp handles and caused spurious 30-second `beforeEach` timeouts. `--maxWorkers=2` is the supported configuration.

Report pass/fail counts for both suites whenever backend or frontend behavior changes. Do not mark work complete with an unconfirmed test run.

---

## 7. Contribution Workflow

Work is tracked as `SCRUM-n` stories; commits are prefixed `SCRUM-n`.

- One commit per story.
- Stage only the files touched by the current story, using explicit `git add <paths>`.
- Run the relevant test suites before committing and report pass/fail counts.
- Newly discovered bugs go to the candidate backlog in `AGENTS.md`; **do not** fold them into an unrelated story's commit.
- Read `AGENTS.md` before starting work — it carries the current next-free story number, the candidate backlog, and the out-of-scope list.

---

## 8. Known Traps for AI Agents

These are verified, recurring sources of incorrect changes. Check them before you edit the corresponding area.

1. **`/extract-cnn` is not MobileNet.** The ML service's `/extract-cnn` is a compatibility shim over `extract_image_embedding()` and returns a **512-D CLIP** vector — byte-identical to `/embed`. Writing it into `images[].cnnFeatures` silently disables the MobileNetV2 duplicate layer, because `cosineSimilarity()` returns `null` on a dimension mismatch rather than erroring.
2. **Price quantile labels are legacy names.** The served real-data artifacts are trained at 0.15/0.50/0.85 but are named and exposed as `q10`/`q50`/`q90` / `p10_log`/`p50_log`/`p90_log`. Do not "fix" the names or assume they are true deciles.
3. **The ML service is CLIP-only.** There is no MobileNet in `ml-service/`. Any MobileNet feature must come from the Node process.
4. **Fraud thresholds have two sources.** `models_saved/fraud_v2_thresholds.json` overrides the env defaults. Changing the env alone does not change runtime behavior.
5. **`IDENTIFIER_HASH_SALT` is intentionally not defaulted** in `backend/src/config/validateEnv.js`. Adding a default there would silently remove the production warning.
6. **Fraud v2 is shadow-only by default.** The Node v1 scorer stays authoritative for listing status regardless of the ML-service flag.
7. **Worker handlers are not reachable through the queue in tests.** `queues.registerHandler` is a no-op under `isTest`; export the handler directly (e.g. `module.exports = { handleImageJob }`) to make it testable.
8. **The login response has no JSON token field.** Auth sets `access_token` / `refresh_token` cookies. Scripts that expect `response.body.token` will fail.
9. **The duplicate-analysis endpoint is rate-limited** — 10 requests per 15 minutes on an in-memory store. Restart the backend to reset it before running a batch of smoke tests.
10. **Ports are not free by default.** Port 5000 is commonly held by an unrelated process on Windows. Run the backend on an alternate port for local verification and never kill a process you did not start.
11. **The ML service takes ~70 s to boot** (CLIP model load). The backend's warm-up is ~2 s once the local MobileNet cache is populated. Account for this in timeouts and smoke-test scripts.
12. **Tests and development share no database.** A test run cannot validate or invalidate live `resell` data, and seeded product IDs change whenever the database is re-seeded. Query Mongo before using a hard-coded ID.
13. **The frontend has one known pre-existing failure** in `frontend/src/test/__tests__/theme-call.test.jsx` (the theme context does not persist `'light'` to `localStorage` on init). Do not attribute it to your change, and do not fix it inside an unrelated story.
14. **`backend/package.json` carries unrelated WIP** (a `uuid` dependency bump, a `sharp` version bump, Jest `transformIgnorePatterns` / `moduleNameMapper` pointing at an untracked `backend/src/__mocks__/uuid.js`). Do not stage it.
15. **`.gitignore` uses anchored rules.** `benchmark/*`, `data/*`, and their explicit negations mean new files under those directories may or may not be tracked. Verify with `git check-ignore -v <path>` before assuming a file is ignored or will be committed.
16. **A worker handler cannot be reached through the queue in tests.** `queues.registerHandler` is a no-op under `isTest`, and `ensureHandlerRegistered` re-requires the worker module, which calls the same no-op. Import the handler directly (`module.exports = { handleImageJob }`) to make it testable.
17. **The ML service refuses to fetch `localhost`.** Its SSRF guard blocks `localhost` outright and rejects private-IP hosts unless the hostname is listed in `ML_TRUSTED_IMAGE_HOSTS`. A local image URL such as `http://127.0.0.1:5050/public/...` therefore needs `ML_TRUSTED_IMAGE_HOSTS=127.0.0.1` before the CLIP layer can see it.
18. **The in-process queue ignores the `delay` option.** Under `isTest` the BullMQ proxy falls back to the Redis-free runner, which processes every queued job on its next one-second tick regardless of the requested delay.
