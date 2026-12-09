# ReSell — AI-Powered Peer-to-Peer Marketplace

A full-stack secondhand marketplace with a multi-layer ML fraud detection pipeline, CLIP-powered semantic search, AI price recommendations, product identity verification, and real-time messaging.

---

## Table of Contents

1. [System Overview](#1-system-overview)
2. [Architecture](#2-architecture)
3. [Sequence Diagram — Listing Creation](#3-sequence-diagram--listing-creation)
4. [Verified Benchmark Metrics (SCRUM-39)](#4-verified-benchmark-metrics-scrum-39)
5. [Tech Stack](#5-tech-stack)
6. [Repository Structure](#6-repository-structure)
7. [Local Development Setup](#7-local-development-setup)
8. [Environment Variables](#8-environment-variables)
9. [Docker / Production Deployment](#9-docker--production-deployment)
10. [API Reference](#10-api-reference)
11. [Testing](#11-testing)
12. [Security](#12-security)
13. [License](#13-license)

---

## 1. System Overview

ReSell is organized into five architectural domains that communicate over HTTP, WebSocket/Socket.IO, and async job queues:

| Domain | Port | Responsibility |
|--------|------|----------------|
| **React SPA** | `:3000` | Frontend UI: browse, list, buy, chat, offers, checkout |
| **Express + Socket.IO API** | `:5000` | REST API, auth, product controllers, real-time chat/offers, Stripe webhooks |
| **Node CV & Trust workers** | in-process | ImageProcessor worker (pHash, MobileNet, damage/condition), price analyzer, fraud detection |
| **Python FastAPI ML services** | `:8000` & `:8100` | Core ML (CLIP embeddings, LightGBM fraud v2, quantile price v2, HNSW ANN) and DupDetect v2 (SSCD copy detection, PDQ/pHash, identifier extraction, text fusion, tombstones) |
| **Data & storage** | varies | MongoDB (primary DB), Redis (BullMQ queues + cache), Cloudinary (image storage) |

### Key Invariants

- **1280-D MobileNetV2 vs. 512-D OpenCLIP separation.** `images[].cnnFeatures` holds true 1280-D MobileNetV2 vectors extracted in-process by `extractMobileNetFeatures()`; `product.embedding` holds 512-D OpenCLIP vectors from the ML service. The two spaces are never compared against each other — `productFingerprint.cosineSimilarity` returns `null` on a length mismatch, so a 512-D vs 1280-D comparison is silently skipped rather than producing a false match.
- **2-signal cross-seller block gating.** A remote DupDetect v2 `BLOCK` survives only with at least two corroborating signals (hash + embedding, hash + text, embedding + text), a repost-after-delete tombstone match, or an identifier match with visual support. Every other cross-seller `BLOCK` is downgraded to `REVIEW` — text alone never blocks.
- **Server-side `ImageUploadRecord` hash authority.** All perceptual hashes used for duplicate detection are computed server-side from the actual uploaded image buffers. Client-echoed hash values are ignored when a server-side `ImageUploadRecord` exists; fabricated or omitted hashes are replaced with server-computed values.
- **HMAC-SHA256 hardware provenance.** Physical identifiers (serial/IMEI/VIN) are normalized, hashed with `crypto.createHmac('sha256', IDENTIFIER_HASH_SALT)`, and never stored raw. Possession verification requires a 6-character code check via `timingSafeEqual`.
- **Graceful degradation.** Listing creation and fraud gating are never blocked on ML services. When Redis is down, BullMQ jobs are skipped and logged. When the ML service is unreachable, CLIP-dependent signals are skipped silently and the local heuristic path serves results. When the DupDetect v2 service times out or refuses connection, the worker falls back silently to the local four-layer `duplicatePipeline.js` decision.

The full guardrail specification (invariants, service boundaries, environment keys, per-subsystem conventions and known traps) lives in [`.github/copilot-instructions.md`](.github/copilot-instructions.md).

---

## 2. Architecture

```mermaid
flowchart TD
    subgraph Client ["Client (Browser) :3000"]
        UI["React SPA + Vite + TailwindCSS"]
        SIO[Socket.IO Client]
    end

    subgraph API ["Express + Socket.IO API :5000"]
        REST[REST API]
        SOCKET[Socket.IO Server]
        AUTH[Auth / JWT]
        PROD[Product Controllers]
        STRIPE[Stripe Checkout + Webhooks]
    end

    subgraph Workers ["Node CV & Trust Workers (in-process)"]
        IP["imageProcessor.js — pHash, MobileNet, CV"]
        PA["priceAnalyzer.js — price recommendation"]
        FRAUD["fraudDetection.js — risk engine + v2 fusion"]
    end

    subgraph ML ["Python FastAPI ML Services"]
        CORE["Core ML :8000 — CLIP, LightGBM Fraud v2, Price v2, HNSW ANN"]
        DUPDETECT["DupDetect v2 :8100 — SSCD, PDQ/pHash, identifiers, text, tombstones"]
    end

    subgraph Data ["Data & Storage"]
        MONGO[("MongoDB — primary DB")]
        REDIS[("Redis — BullMQ + cache")]
        CLOUD[("Cloudinary — image storage")]
    end

    UI -->|HTTPS / WSS| REST
    UI -->|WSS| SOCKET
    REST --> AUTH
    REST --> PROD
    REST --> STRIPE
    PROD -->|enqueue job| REDIS
    REDIS --> IP
    REDIS --> PA
    IP -->|HTTP| CORE
    IP -->|HTTP| DUPDETECT
    IP -->|store| MONGO
    IP -->|upload| CLOUD
    STRIPE -->|webhook| MONGO
    FRAUD -->|HTTP| CORE
```

### Domain Boundaries

- **Backend (`:5000`)** owns auth, product CRUD, duplicate gating, fraud risk scoring, price recommendation, chat, offers, orders, checkout, and Stripe webhooks.
- **Core ML (`:8000`)** owns CLIP image/text embeddings, LightGBM fraud v2 scoring, quantile price v2 estimation, and HNSW ANN nearest-neighbor search.
- **DupDetect v2 (`:8100`)** owns cross-seller copy detection: Meta SSCD embeddings, PDQ/pHash multi-hashing, hardware identifier extraction, CLIP text fusion, and deletion tombstones with a 2-signal block gating policy.

---

## 3. Sequence Diagram — Listing Creation

```mermaid
sequenceDiagram
    autonumber
    participant Seller as Seller in Browser
    participant API as Express API on 5000
    participant Cloud as Cloudinary
    participant MQ as BullMQ and Redis
    participant Worker as imageProcessor Worker
    participant ML as Core ML on 8000
    participant DD as DupDetect v2 on 8100
    participant DB as MongoDB
    participant Stripe as Stripe

    Seller->>API: POST /api/products/upload-images (multipart)
    API->>API: compute pHash family from raw buffers<br/>plain, mirror, r90, r180, r270, vflip
    API->>Cloud: upload images
    Cloud-->>API: publicId and URLs
    API->>DB: persist ImageUploadRecord (user, publicId, server hashes)
    API-->>Seller: uploaded image handles

    Seller->>API: POST /api/products (title, price, image handles)
    API->>DB: read ImageUploadRecord — client-echoed hashes ignored
    API->>API: identity check (serial / IMEI / VIN)<br/>403 OWNERSHIP_MISMATCH or IDENTITY_BLOCKED
    API->>DB: create Product (status active, analysisStatus pending)
    API->>MQ: enqueue image-processing job
    API-->>Seller: 201 Created

    Worker->>MQ: claim job
    Worker->>Worker: per image — pHash family, MobileNet classify,<br/>COCO-SSD crops, condition and damage (Sharp)
    Worker->>Worker: extract 1280-D MobileNetV2 features (in-process)
    Worker->>ML: POST /embed (cover image)
    ML-->>Worker: 512-D CLIP embedding
    Worker->>ML: POST /text-embed (title)
    ML-->>Worker: title embedding
    Worker->>Worker: image to title cosine
    Worker->>ML: POST /fraud-check (listing and candidates)
    ML-->>Worker: fraudScore, fraudProbability (v2)
    Worker->>DB: persist embedding, hashes, CV scores,<br/>images cnnFeatures 1280-D
    Worker->>Worker: detectRisk then fuseFraudScores max(v1, round(v2 x 100))<br/>v1 authoritative, v2 can only escalate
    Worker->>DB: persist aiAnalysis.riskAssessment (factors and categories)
    Worker->>DD: POST /dup/query (cover image, title, description)
    DD-->>Worker: verdict with decision, score, match, reasons
    alt DUPDETECT_SHADOW is true
        Worker->>Worker: log [DupClient][SHADOW] — local decision stands
    else shadow off and the §3.1 gate fails
        Worker->>Worker: downgrade remote BLOCK to REVIEW
    else shadow off and DUPDETECT_ALLOW_BLOCK is false
        Worker->>Worker: cap remote BLOCK at REVIEW
    else shadow off and DUPDETECT_ALLOW_BLOCK is true
        Worker->>Worker: corroborated BLOCK merges by rank ALLOW, REVIEW, BLOCK
    end
    Worker->>DB: persist merged aiAnalysis.duplicateAssessment
    Worker->>DD: POST /dup/add (register listing)
    Worker->>DB: analysisStatus completed<br/>status pendingReview only on an enforced block
    Worker-->>MQ: job complete

    Note over Seller,DB: Purchase after publication
    Seller->>API: POST /api/checkout/session
    API->>Stripe: create checkout session
    Stripe-->>API: session URL
    API-->>Seller: redirect to Stripe Checkout
    Stripe->>API: POST /api/checkout/webhook (checkout.session.completed)
    API->>API: verify webhook signature (STRIPE_WEBHOOK_SECRET)
    API->>DB: mark Sale paid and write ProvenanceEvent<br/>(type, from, to, timestamp, verifiedAt, metadata)
    API-->>Stripe: 200 OK
```

---

## 4. Verified Benchmark Metrics (SCRUM-39)

Validated results from the SCRUM-39 ML pipeline benchmark harness (`ml-service/scripts/benchmark_pipeline.py`).

### Price v2 — interval calibration

| Metric | Value | Reference |
|--------|-------|-----------|
| Empirical interval coverage | `0.90` | nominal `0.70` for the active `lightgbm_price_low|high` family (quantiles 0.15 / 0.85) |
| Median absolute percentage error (MdAPE) | `13.84%` | — |
| Mean interval width | `268.64` | — |
| p50 latency | `14.22 ms` | — |
| p95 latency | `17.89 ms` | — |
| Evaluation set | `80` rows | `real_eval/pricing_test.csv` |

### Fraud v2 — classifier quality

| Metric | Value | Reference |
|--------|-------|-----------|
| Precision @ 0.75 | `1.0` | operating point used by the benchmark |
| Recall @ 0.75 | `0.56` | F1 `0.7179` |
| PR-AUC | `0.9279` | — |
| Brier score | `0.1746` | — |
| Engineered features served | `14` | no missing or unexpected feature names |
| Pearson / Spearman vs. legacy heuristic | `0.6922` / `0.7388` | decision agreement `0.78` |
| Legacy heuristic on the same rows | `1.0 / 1.0 / 1.0` | precision / recall / F1, Brier `0.0049` |
| Evaluation set | `200` labelled rows | `ml-service/eval/data/synthetic_dataset.json` |

### DupDetect v2 — copy-detection quality and the §3.1 invariant

| Metric | Value | Reference |
|--------|-------|-----------|
| BLOCK-only precision / recall / F1 | `0.4146` / `0.4474` / `0.4304` | — |
| REVIEW+BLOCK precision / recall / F1 | `0.4667` / `0.5526` / `0.506` | — |
| p95 latency | `3525.70 ms` | — |
| Cross-seller BLOCKs raised | `44` | 150 anchors indexed, 62 queries |
| §3.1 single-signal BLOCK violations | `0` | invariant held on the fixture |
| False positives / true negatives | `24 / 0` | every hard and easy negative was flagged |
| Evaluation set | `manifest_test.csv` + `manifest_calibration.csv` | `real_eval/` |

### Known caveats

- **Price interval over-covers.** The active artifact family is `lightgbm_price_low|high` (quantiles 0.15 / 0.85 → nominal 70% coverage), but `models_saved/price_v2_conformal.json` still carries `width = 0.27665` / `alpha = 0.2` from the legacy `price_v2_p10|p90` fit and applies that delta on top of the already-wider 0.15 / 0.85 quantiles. Refit the conformal delta against the active quantile family (or drop the double widening) before trusting the interval.
- **Fraud v2 recall trails the legacy heuristic.** The 200-row fixture is the synthetic corpus the v2 model was trained on, so it is **not** a held-out set, and the persisted serving thresholds are stricter still (`fraud_v2_thresholds.json`: flag `0.95` / review `0.475`). Re-run the benchmark against a held-out suite before acting.
- **DupDetect review band is permissive.** `review_from = 0.2185` puts every hard and easy negative in the flagged set on this corpus. The §3.1 invariant itself held — 44 cross-seller BLOCKs, 0 single-signal BLOCKs, 0 violations.

---

## 5. Tech Stack

### Frontend
| Layer | Technology |
|-------|------------|
| Framework | React 18 + Vite |
| Styling | TailwindCSS |
| Routing | React Router v6 |
| State | React Context API (Auth, Socket, Currency, Theme) |
| Real-time | Socket.IO Client |
| HTTP | Axios |
| Payments | Stripe.js |

### Backend
| Layer | Technology |
|-------|------------|
| Runtime | Node.js 24 (LTS, `engines.node >= 24.0.0`) |
| Framework | Express.js |
| Database | MongoDB 6 via Mongoose |
| Auth | JWT (access + refresh tokens, httpOnly cookies) |
| Real-time | Socket.IO |
| Job Queue | BullMQ + Redis |
| Image Processing | Sharp (native) |
| ML (Node) | TensorFlow.js + @tensorflow-models/mobilenet |
| Payments | Stripe SDK |
| Image Storage | Cloudinary |
| Security | Helmet, express-rate-limit, express-mongo-sanitize |

### ML Microservices
| Layer | Technology |
|-------|------------|
| Runtime | Python 3.10+ |
| Framework | FastAPI + Uvicorn (Port 8000 Core ML; Port 8100 DupDetect v2) |
| Vision / Multimodal | OpenCLIP ViT-B-32 (`laion2b_s34b_b79k`), 512-D L2-normalized |
| Copy Detection | Meta SSCD (512-D L2-normalized) |
| Perceptual Hashing | 64-bit DCT pHash D4 + 256-bit PDQ |
| Hash / Vector Indexing | Multi-Index Hashing (MIH) + HNSW (FAISS) |
| Fraud Classifier | LightGBM (14 engineered features) |
| Price Estimation | LightGBM quantile regression — active family `lightgbm_price_low|mid|high` (q = 0.15 / 0.50 / 0.85) + conformal widening; the legacy `price_v2_p10|p50|p90` family (q = 0.1 / 0.5 / 0.9) is retained |
| ANN Search | HNSW index (FAISS `IndexHNSWFlat`) |

---

## 6. Repository Structure

```
Resell/
+-- frontend/                  # React + Vite SPA (:3000)
|   +-- src/
|       +-- components/
|       +-- contexts/
|       +-- hooks/
|       +-- pages/
|       +-- services/
|       +-- styles/
|       +-- utils/
|       +-- App.jsx
|       +-- main.jsx
|
+-- backend/                   # Express + Socket.IO API (:5000)
|   +-- src/
|       +-- config/            # DB connection, env validation
|       +-- controllers/       # Route handlers
|       +-- middleware/        # Auth, upload, error middleware
|       +-- models/            # Mongoose schemas
|       +-- queues/            # BullMQ queue definitions
|       +-- routes/            # Express routers
|       +-- services/          # Business logic & ML integrations
|       |   +-- dupClient.js           # DupDetect v2 client (shadow/enforce gating)
|       |   +-- duplicatePipeline.js   # local four-layer duplicate assessment
|       |   +-- fraudDetection.js      # unified risk engine + v1/v2 fusion + redaction
|       |   +-- imageHash.js           # DCT pHash implementation
|       |   +-- imageClassifier.js     # MobileNet via TF.js
|       |   +-- productFingerprint.js  # stored image-vector cosine comparison
|       |   +-- mlClient.js            # HTTP client -> ML service
|       |   +-- vectorSearch.js        # CLIP vector queries
|       |   +-- priceRecommendation.js # deterministic price engine
|       |   +-- identityVerification.js# serial/IMEI/VIN registry
|       |   +-- provenance.js          # ownership chain
|       |   +-- trustScore.js          # seller trust score
|       |   +-- stripeService.js       # Stripe checkout & webhooks
|       +-- sockets/           # Socket.IO event handlers
|       +-- workers/           # BullMQ worker processes
|       |   +-- imageProcessor.js      # image analysis + DupDetect v2 hook
|       |   +-- priceAnalyzer.js       # price refinement worker
|       +-- server.js          # Express app entry point
|       +-- __tests__/         # Jest test suites
|   +-- scripts/               # seed.js, validate_phash.js, backfill_visual_features.js
|
+-- ml-service/                # Python FastAPI microservices (:8000, :8100)
|   +-- pipeline/
|   |   +-- fraud_v2.py        # LightGBM fraud classifier
|   |   +-- price_v2.py        # Quantile price estimator
|   |   +-- ann_index.py       # HNSW ANN index
|   |   +-- dupdetect/         # DupDetect v2 API (api.py, pipeline.py, ...)
|   +-- models_saved/          # Trained artifacts + thresholds
|   +-- scripts/
|   |   +-- benchmark_pipeline.py # SCRUM-39 ML benchmark harness
|   +-- tests/                 # pytest suites
|   +-- eval/                  # Evaluation fixtures and reports
|
+-- real_eval/                 # Real-image evaluation manifests and pricing fixtures
+-- scripts/                   # Dataset preparation and evaluation drivers
+-- docs/                      # Audits, dataset acquisition reports, baselines
+-- .github/copilot-instructions.md  # AI engineering guardrail specification
+-- docker-compose.yml         # backend stack orchestration
+-- .env.example               # environment variable template
```

---

## 7. Local Development Setup

### Prerequisites

- Node.js 24+
- Python 3.10+
- MongoDB 6.0 (local or Atlas)
- Redis 7 (optional — queues are disabled gracefully when unavailable)
- Cloudinary account (required for image upload)

### 1. Clone & Install

```bash
git clone <repo-url>
cd Resell

# Root dependencies
npm install

# Backend dependencies
cd backend && npm install && cd ..

# Frontend dependencies
cd frontend && npm install && cd ..

# ML service dependencies
cd ml-service
python -m venv .venv
# Windows: .venv\Scripts\activate
# macOS / Linux: source .venv/bin/activate
pip install -r requirements.txt
cd ..
```

`npm run install:all` at the repo root installs the root, backend and frontend dependency trees in one step.

### 2. Configure Environment

```bash
cp .env.example backend/.env
# Edit backend/.env with your values (see §8)
```

Minimum required for local dev: `MONGODB_URI`, `JWT_SECRET` (32+ chars, stable across restarts) and `CLOUDINARY_*`.

### 3. Start Development Servers

Terminal 1 — Backend API (`:5000`):
```bash
cd backend
npm run dev
```

Terminal 2 — Frontend (`:3000`, proxies `/api` + `/socket.io` to `:5000`):
```bash
cd frontend
npm run dev
```

Or run both from the repo root:

```bash
npm run dev
```

Terminal 3 — Core ML Service (`:8000`, optional):
```bash
cd ml-service
# activate venv
uvicorn main:app --reload --port 8000
```

Terminal 4 — DupDetect v2 Service (`:8100`, optional):
```bash
cd ml-service/pipeline
# activate venv
uvicorn dupdetect.api:app --host 127.0.0.1 --port 8100
```

> Keep a single uvicorn worker for DupDetect v2 — the HNSW index, MIH buckets and tombstone records live in process memory.

Terminal 5 — Workers (optional, for AI analysis):
```bash
cd backend
npm run worker        # image processing worker
npm run worker:price  # price analysis worker
```

### 4. Access

| Service | URL |
|---------|-----|
| Frontend | http://localhost:3000 |
| Backend API | http://localhost:5000 |
| Backend Health | http://localhost:5000/health |
| Core ML | http://localhost:8000 |
| Core ML Docs | http://localhost:8000/docs |
| Core ML Health | http://localhost:8000/health |
| DupDetect v2 | http://localhost:8100 |
| DupDetect Docs | http://localhost:8100/docs |
| DupDetect Health | http://localhost:8100/health |

> **Graceful degradation:** the app works without Redis (queues disabled) and without the ML services (heuristic-only analysis). Only Cloudinary is required for image functionality.

### 5. Run Tests

```bash
# Backend (jest --maxWorkers=2)
cd backend
npm test

# Frontend
cd frontend
npm test

# ML service
cd ml-service
python -m pytest tests -q
```

---

## 8. Environment Variables

### Backend (`backend/.env`)

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `5000` | Backend port |
| `NODE_ENV` | `development` | `development` / `production` |
| `CLIENT_URL` | — | CORS allowlist origins (comma-separated) |
| `MONGODB_URI` | — | MongoDB connection string (**required**) |
| `JWT_SECRET` | — | Signing secret, 32+ chars, stable across boots (**required**) |
| `JWT_ACCESS_EXPIRE` | `15m` | Access token TTL |
| `JWT_REFRESH_EXPIRE` | `7d` | Refresh token TTL |
| `REDIS_URL` | `redis://localhost:6379` | BullMQ + cache (queues degrade when down) |
| `ML_SERVICE_URL` | `http://localhost:8000` | Core ML service |
| `ML_SERVICE_API_KEY` | — | Service-to-service token (required in production) |
| `ML_BLEND_WEIGHT` | `0.7` | ML share of the blended price (0 = local heuristic only) |
| `MOBILENET_MODEL_URL` | — | Local cached MobileNet weights (avoids the ~35 s network fetch on first boot) |
| `DUPDETECT_SERVICE_URL` | `http://localhost:8100` | DupDetect v2 service |
| `DUPDETECT_SHADOW` | `true` | `true` = v2 verdicts are log-only and the local decision stands |
| `DUPDETECT_ALLOW_BLOCK` | `false` | `false` = a remote `BLOCK` is capped at `REVIEW` until the thresholds are recalibrated |
| `DUPDETECT_TIMEOUT_MS` | `15000` | Remote call timeout |
| `CLOUDINARY_CLOUD_NAME` | — | Cloudinary (required for uploads) |
| `CLOUDINARY_API_KEY` | — | Cloudinary |
| `CLOUDINARY_API_SECRET` | — | Cloudinary |
| `STRIPE_SECRET_KEY` | — | Stripe (required in production) |
| `STRIPE_WEBHOOK_SECRET` | — | Stripe webhook signature verification |
| `STRIPE_PUBLISHABLE_KEY` | — | Stripe |
| `IDENTIFIER_HASH_SALT` | — | HMAC key for serial/IMEI/VIN hashes (min 32 chars; changing it invalidates existing records) |
| `MAX_IMAGE_SIZE` | `10485760` | Max upload bytes in bytes (the shipped `.env.example` uses `5242880`) |
| `MAX_IMAGES_PER_LISTING` | `8` | Images per listing |
| `HASH_SIMILARITY_THRESHOLD` | `12` | Legacy pHash duplicate threshold (single source of truth) |
| `DUPLICATE_BLOCK_DISTANCE` | `6` | Graded BLOCK Hamming distance |
| `DUPLICATE_REVIEW_DISTANCE` | `12` | Graded REVIEW Hamming distance |
| `DUPLICATE_CROSS_BLOCK_DISTANCE` | `8` | Cross-seller BLOCK Hamming distance |
| `DUPLICATE_CROSS_REVIEW_DISTANCE` | `14` | Cross-seller REVIEW Hamming distance |
| `IMAGE_COPY_BLOCK_SCORE` | `0.90` | Fused image-copy BLOCK score |
| `IMAGE_COPY_REVIEW_SCORE` | `0.75` | Fused image-copy REVIEW score |
| `PHYSICAL_ITEM_BLOCK_SCORE` | `0.97` | Physical-item BLOCK score |
| `PHYSICAL_ITEM_REVIEW_SCORE` | `0.90` | Physical-item REVIEW score |
| `CLIP_DUPLICATE_SIMILARITY_THRESHOLD` | `0.8310` | CLIP duplicate REVIEW threshold |
| `CLIP_DUPLICATE_SCAN_K` | `50` | CLIP duplicate scan breadth |
| `TEXT_DUPLICATE_SIMILARITY_THRESHOLD` | `0.85` | Text duplicate threshold |
| `VISUAL_SIMILARITY_MEDIUM_THRESHOLD` | `0.90` | Supporting visual signal (medium) |
| `VISUAL_SIMILARITY_STRONG_THRESHOLD` | `0.97` | Supporting visual signal (strong) |
| `SAME_SELLER_SIM_THRESHOLD` | `0.82` | Same-seller relist crop cosine |
| `DUPLICATE_SCAN_CAP` | `500` | pHash candidate cap |
| `VISUAL_SCAN_CAP` | `200` | Visual candidate cap |
| `OBJECT_DETECTION_MIN_SCORE` | `0.5` | COCO-SSD box score floor |
| `OBJECT_DETECTION_IOU_THRESHOLD` | `0.6` | COCO-SSD NMS overlap threshold |
| `OBJECT_DETECTION_MAX_OBJECTS` | `8` | Crops kept per image |

### ML Service (`ml-service/.env`)

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `8000` | Core ML service port |
| `CLIP_MODEL_NAME` | `ViT-B-32` | OpenCLIP model |
| `CLIP_PRETRAINED` | `laion2b_s34b_b79k` | OpenCLIP pretrained weights |
| `ML_PIPELINE_V2` | `0` | `0` legacy / `shadow` / `1` v2 |
| `FRAUD_HIGH_THRESHOLD` | `0.60` | v2 env default (overridden by `fraud_v2_thresholds.json`: 0.95 / 0.475) |
| `FRAUD_MEDIUM_THRESHOLD` | `0.30` | v2 env default |
| `KNN_NEIGHBORS` | `12` | Neighbours for the quantile price model |
| `PRICE_CONFORMAL_ALPHA` | `0.20` | Conformal miscoverage target |
| `EMBEDDING_SIMILARITY_THRESHOLD` | `0.88` | Legacy embedding similarity threshold |
| `PHASH_DISTANCE_THRESHOLD` | `8` | v2 pipeline fast-path pHash distance (a different domain from the backend duplicate gate) |
| `ML_TRUSTED_IMAGE_HOSTS` | — | Comma-separated hosts the SSRF guard allows the service to fetch images from (e.g. `127.0.0.1,localhost` for local fixtures) |
| `NVIDIA_API_KEY` | — | NVIDIA NIM key for the vision-LLM band analysis (optional) |
| `VISION_LLM_BAND_LOW` / high | `0.25` / `0.65` | Uncertainty band for the vision LLM (margin `0.15`) |
| `STAGE_TIMEOUT_S` | `3` | Per-stage request timeout |
| `EMBED_CACHE_SIZE` | `4096` | Embedding cache capacity |

### Frontend (`frontend/.env`)

| Variable | Default | Description |
|----------|---------|-------------|
| `VITE_API_URL` | `http://localhost:5000/api` | REST base URL (must include the `/api` prefix) |
| `VITE_SOCKET_URL` | `http://localhost:5000` | Socket.IO base URL (mounted at the server root, no prefix) |

---

## 9. Docker / Production Deployment

```bash
cp .env.example .env
# Edit .env with production values

docker compose up --build -d
docker compose ps
docker compose logs -f backend

curl http://localhost:5000/health
curl http://localhost:8000/health
curl http://localhost:8100/health
```

| Container | Port | Role |
|-----------|------|------|
| `resell-mongodb` | 27017 | Primary database |
| `resell-redis` | 6379 | BullMQ + cache |
| `resell-ml-service` | 8000 | CLIP + LightGBM models (2 GB RAM) |
| `resell-backend` | 5000 | Express API + Socket.IO |
| `resell-worker-image` | — | Image processing worker |
| `resell-worker-price` | — | Price analysis worker |

---

## 10. API Reference

### Authentication

Protected routes require a JWT via `Authorization: Bearer <token>` or the `token` httpOnly cookie.

### Key Endpoints

| Prefix | Key Endpoints |
|--------|---------------|
| `POST /api/auth/login` | authenticate, set httpOnly cookies |
| `POST /api/products/upload-images` | upload images; the server computes the pHash family and stores it in `ImageUploadRecord` |
| `POST /api/products` | create listing (server-side hash authority, identity check) |
| `GET /api/products` | list listings (non-admin payloads redacted) |
| `GET /api/products/:id` | product detail (non-admin risk factors redacted to categories) |
| `PUT /api/products/:id` | update listing (server-side hash re-verification) |
| `DELETE /api/products/:id` | delete listing (creates a DupDetect tombstone) |
| `POST /api/checkout/session` | create Stripe checkout session |
| `POST /api/checkout/webhook` | Stripe webhook → `ProvenanceEvent` logging |
| `POST /api/offers` | make / counter / accept offers |
| `GET /api/sellers/:id` | public seller profile |

### Create Listing Example

```http
POST /api/products
Content-Type: multipart/form-data
Authorization: Bearer <token>

title: "iPhone 15 Pro Max 256GB"
price: 85000
originalPrice: 134900
condition: good
yearsUsed: 0.5
description: "Excellent condition, purchased 6 months ago."
category: <categoryId>
images: [file.jpg]
serialNumber: "DNPXXXXXXXX"
```

Non-admin responses carry `riskFactorCategories` (coarse buckets) with an empty `factors` array; granular factor strings remain admin-only (§3.4).

### Known §3.4 gaps

Two surfaces still expose more detail than the non-admin rule intends, and are tracked as backlog candidates rather than fixed in place:

- `GET /api/sellers/:id` returns the seller's product documents verbatim, so `aiAnalysis.riskAssessment.factors` still reaches anonymous buyers.
- The owner-facing duplicate assessment (`duplicateAssessmentController.js`) returns the full assessment — including internal `reasons`, `thresholds` and `layerAvailability` — to the listing owner, and the frontend AI panel renders those reasons.

---

## 11. Testing

```bash
# Backend (jest --maxWorkers=2)
cd backend
npm test

# Single suite
cd backend
npx jest src/__tests__/mlEnforcement.test.js

# Frontend
cd frontend
npm test

# ML service
cd ml-service
python -m pytest tests -q

# ML benchmark harness (needs the ML and DupDetect services running)
python ml-service/scripts/benchmark_pipeline.py --suite <suite.json> --out <report.json>
```

| Tool | Purpose |
|------|---------|
| Jest | test runner + assertions |
| mongodb-memory-server | in-memory MongoDB (no real DB required) |
| supertest | HTTP integration against Express app |
| pytest | ML service unit tests |

Test files live in `backend/src/__tests__/`. The suite boots a per-run in-memory database via `jest.global.setup.js`; it does not touch the live `resell` database.

---

## 12. Security

| Measure | Implementation |
|---------|----------------|
| Authentication | JWT access (15 min) + refresh (7 days) in httpOnly cookies; refresh tokens persisted in MongoDB |
| Password Storage | bcrypt, 12 salt rounds |
| Security Headers | Helmet.js with strict CSP |
| NoSQL Injection | express-mongo-sanitize |
| Rate Limiting | express-rate-limit per endpoint |
| CORS | explicit allowlist via `CLIENT_URL` |
| Stripe Security | webhook signature verification via `STRIPE_WEBHOOK_SECRET` |
| Identifier Privacy | HMAC-SHA256 keyed by `IDENTIFIER_HASH_SALT`; raw identifiers never stored |
| Image Validation | Sharp validates buffers before ML processing |
| Risk Redaction | granular `factors[]` admin-only; non-admin payloads receive `riskFactorCategories` |

---

## 13. License

This project is for educational and portfolio purposes.
