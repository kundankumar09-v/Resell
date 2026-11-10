# ReSell architecture alignment audit

## Scope and audit basis

This report compares the existing repository with the target architecture and methodology in the IEEE-alignment request. It reflects the code as audited on 2026-11-07, before the implementation changes described later in this document. The paper's requested formulas and thresholds are treated as the source requirements; the repo does not contain a separate paper PDF for independent verification.

## Existing architecture

- **Frontend:** React 18 + Vite, React Router, Axios, Tailwind/CSS, REST APIs and Socket.IO.
- **Backend:** Express/Node.js, Mongoose/MongoDB, cookie-based JWT authentication, controllers, routes, services, middleware, BullMQ workers and Redis.
- **Image storage:** Cloudinary uploads with optimized transformations; Cloudinary URL/public ID and derived image metadata are persisted on products.
- **AI/ML:** Node services provide pHash, MobileNetV2 classification and intermediate features, Sharp-based condition/damage analysis, and a Python FastAPI service provides OpenCLIP embeddings plus price/fraud endpoints. MongoDB Atlas Vector Search is attempted by the backend with a bounded in-memory cosine fallback.
- **Marketplace:** Product CRUD/search, seller profiles and trust, identity/provenance, reviews/reports, chat, offers, Stripe checkout and a Sale-based order lifecycle are implemented.
- **Persistence:** Existing Mongoose models include User, Product, ProductIdentity, ProvenanceEvent, Offer, Sale, Conversation, Message, Review, Report, and supporting marketplace/moderation models. Price and duplicate assessments are embedded on Product; Payment is represented in Sale rather than a separate Payment collection.

## Existing-versus-target comparison (pre-change audit)

| Area | Existing status | Target alignment / required change |
|---|---|---|
| MERN application and marketplace | Implemented | Preserve the current modular routes, auth, CRUD, search, chat, offers, Stripe and Sale lifecycle. |
| Cloudinary images | Implemented | Keep existing URLs, public IDs, transformations and server-side upload hash records. |
| Layer 1: pHash | Implemented | Normal, mirror, rotation and vertical-flip variants are generated and indexed. Upload blocks very strong image-copy matches and permits the wider Hamming-distance review band. Preserve this distinction rather than making all distance-12 matches hard rejects. |
| Layer 2: MobileNetV2 features | Partially implemented | MobileNetV2 classification and crop embeddings are local. Whole-image feature persistence calls `/extract-cnn`, whose compatibility endpoint currently returns the ML service's CLIP embedding; this is a model-space mismatch. Persist true local MobileNetV2 vectors instead. |
| Layer 3: CLIP | Partially implemented | CLIP embeddings and Atlas/fallback nearest-neighbor search exist. The production duplicate assessment does not persist a dedicated CLIP match, and the cross-category threshold is 0.93 rather than the requested configurable initial threshold 0.8310. |
| Layer 4: text | Partially implemented | Description normalization, 3-gram Jaccard and optional CLIP-text cosine are used as fraud signals. Title matching and structured duplicate-assessment evidence/review state are missing. |
| Duplicate workflow and moderation | Partially implemented | Upload-time hash gate and asynchronous worker assessment exist. Review-band upload matches are only logged; persisted assessment is not exposed as a dedicated owner/admin workflow. Existing admin moderation is generic. |
| Heuristic price engine | Partially implemented | Depreciation, brand/condition, CV/damage factors, premium-spec boost, comparable blend and ±15% range exist. Comparable selection/output breakdown need alignment, and the API/workers can substitute or blend in a non-deterministic ML estimate. |
| Database | Mostly implemented | Existing embedded Product fields cover image hashes, MobileNet/CLIP vectors and price/risk data. Additive fields can retain CLIP/text match metadata and human review status without parallel duplicate or price collections. |
| API/UI | Partially implemented | Existing `GET /api/products/suggest-price`, upload and Product detail UI remain. Add focused duplicate analysis/list/review APIs and surface assessment results; expose the heuristic breakdown to sellers. |
| Atlas deployment | Partially configured | Backend `$vectorSearch` and fallback exist, but an Atlas vector index must be provisioned externally. The ML service's own ANN implementation is local, not Atlas. |

## Implemented target architecture

The implementation keeps the existing layers and adds explicit data flow rather than replacing the application:

1. **Upload/listing:** authenticated product upload continues to hash raw image bytes before Cloudinary storage; listing creation keeps its current server-authoritative hash handling and asynchronous worker.
2. **Layer 1 / production image-copy evidence:** compare typed pHash variants by Hamming distance. Keep the existing upload BLOCK/REVIEW semantics; Hamming distance `<= 12` remains a potential-match/review threshold, not a blanket listing rejection.
3. **Layer 2 / experimental visual evidence:** compute and persist MobileNetV2 intermediate vectors locally, compare by cosine similarity, and report them separately as supporting evidence.
4. **Layer 3 / production semantic evidence:** query stored CLIP vectors using Atlas Vector Search where available, with the existing bounded in-memory cosine fallback. Apply a configurable initial threshold of `0.8310`; record its source and candidate separately from pHash.
5. **Layer 4 / supporting text:** compare normalized titles and descriptions with character 3-gram Jaccard; preserve optional CLIP-text comparison as its own method. Text contributes supporting evidence only.
6. **Decision/audit:** preserve the paper's distinction: production rule is pHash + CLIP; pHash + MobileNetV2 + CLIP is an experimental visual ensemble; text is a separate supporting signal. A single visual/text similarity is not fraud proof. Persist scores, candidate IDs, method, assessment time and review status on Product.
7. **Human review/API:** provide authenticated analysis/read endpoints and an admin-only decision endpoint; keep existing product status transitions and moderation compatible.
8. **Pricing:** keep the deterministic local heuristic as the only recommendation source. Select relevant same-category/brand/specification comparables, apply IQR removal when at least four prices exist, use the upper median, blend 70/30 only with at least three same-condition comparables, and report formula inputs/adjustments and range.

### Duplicate detection workflow

```text
Upload -> Cloudinary + pHash variants
       -> asynchronous MobileNetV2 features + CLIP embedding
       -> pHash candidate scan ─┐
       -> CLIP vector search ───┼-> distinct match evidence -> potential-review assessment
       -> MobileNet cosine ─────┤                            -> owner/admin review
       -> title/description text┘
```

The diagram shows evidence collection, not a claim that the four signals were evaluated as one fused production model.

The worker now persists the four-layer assessment only after saving local MobileNetV2 vectors, so a first analysis does not report that layer as unavailable merely because feature extraction was still pending. MobileNet physical-item comparison uses only local MobileNet whole-image/crop vectors; CLIP is evaluated independently through vector search. If the Python service or vector search is unavailable, the assessment marks CLIP unavailable instead of substituting another representation.

### Price recommendation workflow

```text
Listing attributes + CV/damage scores + comparable listings
  -> category depreciation -> brand/condition/spec adjustments
  -> CV factor + damage penalty
  -> same-condition upper median (IQR when >= 4 prices)
  -> 70% estimate + 30% comparable median (only with >= 3 same-condition matches)
  -> [0.85 x final, 1.15 x final] + interpretable breakdown
```

## Dependencies and compatibility risks

- Atlas Vector Search requires a provisioned Atlas index named `vector_index` over the Product `embedding` field (512 dimensions, cosine); local MongoDB uses the in-memory fallback.
- CLIP embeddings require the Python ML service and its OpenCLIP weights. When unavailable, CLIP evidence must be explicitly unavailable rather than replaced with a different model.
- MobileNetV2 feature extraction requires the existing TensorFlow.js model/Sharp dependencies and can be expensive; it remains asynchronous in the worker.
- Currency values must not be mixed when retrieving comparable prices. Existing persisted products default to USD while the current frontend has INR-specific behavior; compare only same-currency records unless a validated conversion source is present.
- Additive Product subdocument fields avoid destructive migrations. Keep legacy hash arrays, duplicate fields, route payloads, and status values intact.
- Existing upload `409 DUPLICATE_IMAGE` and Product endpoints must remain backward compatible.
- The worktree contained a pre-existing user modification at `ml-service/eval/adversarial_duplicates.py`; it was left untouched.

## Change and validation log

Implemented in this change:

- Added `/api/duplicates` owner/admin read and analysis endpoints, admin-only review with AuditLog entries, plus `/api/pricing` recommendation/history/read endpoints. Existing product upload and suggest-price routes remain compatible.
- Added persisted per-layer evidence, candidates, thresholds, retrieval metadata, assessment timestamps, review decisions, and a typed heuristic pricing breakdown to the existing Product model.
- Kept pHash, MobileNetV2, CLIP, and text evidence separate; CLIP defaults to `0.8310`, text Jaccard to `0.85`. Human review does not change listing status.
- Moved marketplace price recommendation paths to the deterministic local heuristic; currency-aware/category/brand/specification comparable selection and structured breakdown are shared between the API and both workers.
- Updated seller/admin UI and the README’s duplicate/pricing workflows and model-space descriptions.

No external Atlas, Cloudinary, or Python ML service behavior is claimed as validated unless exercised against configured credentials. Test/build results are recorded after local validation.

### Local validation

- Focused backend regression run: **4 suites, 104 tests passed** (`duplicatePipeline`, `services`, `duplicate-pricing-api`, and `cloudinary-cleanup`).
- Frontend tests: **8 files, 70 tests passed**.
- Frontend production build: passed.
- Modified backend JavaScript syntax checks and `git diff --check`: passed.
- The broad backend suite was stopped before completion due to its long runtime. It exposed a legacy test that asserted a controller filename must not exist; the new controller was renamed to `duplicateAssessmentController.js`, and the affected regression suite then passed. No full-suite pass is claimed.
