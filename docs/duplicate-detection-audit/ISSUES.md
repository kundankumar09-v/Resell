# Issues — Structured Problem Reports

**Generated:** 2026-11-08  
---

## RES-DUP-001: Cross-Seller Visual Advisory Returns Unavailable

**TITLE:** Cross-Seller Visual Advisory test failures — `assessVisualSimilarity` returns `available: false` when CNN features exist

**COMPONENT:** Layer 2 (MobileNetV2) / Integration (visualAdvisory.js)

**SEVERITY:** HIGH

**STATUS:** CONFIRMED

**PROBLEM DESCRIPTION:**
The `assessVisualSimilarity` function in `visualAdvisory.js` returns `available: false` even when candidate products have valid CNN features. Three tests in `crossSellerAdvisory.test.js` fail:
1. "two sellers, same-model bottle: listing 2 gets the advisory, risk stays low, neither auto-rejected" — expects `visual.available === true`, gets `false`
2. "strong match + 2 other signals: medium + admin flagged queue, still not auto-rejected" — expects signal `VISUAL_PRODUCT_SIMILARITY`, gets `undefined`
3. "below-threshold similarity stores no advisory and changes nothing" — expects `visual.signal === null`, gets `undefined`

**EXPECTED BEHAVIOR:**
When two listings have CNN features (MobileNetV2 1280-D vectors) and their visual similarity exceeds `MEDIUM_SIMILARITY_THRESHOLD` (0.90), `assessVisualSimilarity` should return `{ available: true, signal: 'VISUAL_PRODUCT_SIMILARITY', similarity: >0.90 }`.

**ACTUAL BEHAVIOR:**
Returns `{ available: false, signal: undefined }` — the visual similarity layer is not being evaluated correctly.

**REPRODUCTION STEPS:**
1. Create two products with images that have CNN features extracted
2. Ensure visual similarity between them exceeds 0.90
3. Call `assessVisualSimilarity({ productId: secondProduct._id })`
4. Observe `available: false` instead of `true`

**EVIDENCE:**
- File: `backend/src/services/visualAdvisory.js`
- Test: `backend/src/__tests__/crossSellerAdvisory.test.js` lines 144-149, 185-188, 214-216
- Test output: `Expected: true, Received: false` at line 146

**ROOT CAUSE:**
Likely the `hasMobileNetFeatures` check in `visualAdvisory.js` or the candidate retrieval in `assessVisualSimilarity` is not finding candidates with valid CNN features, or the comparison logic has a bug.

**PROPOSED SOLUTION:**
1. Debug `hasMobileNetFeatures(product)` function to ensure it correctly detects CNN features
2. Verify `findBestPhysicalMatch` equivalent logic in `visualAdvisory.js` retrieves candidates with `cnnFeatures`
3. Ensure cosine similarity comparison uses correct thresholds

**ACCEPTANCE CRITERIA:**
- All 3 failing tests in `crossSellerAdvisory.test.js` pass
- `assessVisualSimilarity` returns `available: true` when CNN features exist and similarity ≥ 0.90
- Advisory is stored on product with correct evidence phrasing

**REGRESSION TESTS:**
- `crossSellerAdvisory.test.js` — all 6 tests pass
- `visual-similarity-advisory.test.jsx` (frontend) — continues to pass

**EFFORT:** M (requires debugging visual similarity pipeline)
**Total Issues:** 8 (1 HIGH, 2 MEDIUM, 5 LOW)
---

## RES-DUP-002: Duplicate Metrics Precision Below Threshold

**TITLE:** Duplicate Metrics test failure — precision 0.818 < required 0.90

**COMPONENT:** Layer 1 (pHash) / Metrics

**SEVERITY:** MEDIUM

**STATUS:** CONFIRMED

**PROBLEM DESCRIPTION:**
The `duplicate-metrics.test.js` test "flags every transformed copy without false-flagging distinct listings" expects precision ≥ 0.90 but achieves 0.818.

**EXPECTED BEHAVIOR:**
Precision ≥ 0.90 (fewer than 10% false positives among positive predictions)

**ACTUAL BEHAVIOR:**
Precision = 0.818 (9 true positives, 2 false positives out of 11 positive predictions)

**REPRODUCTION STEPS:**
Run `npx jest src/__tests__/duplicate-metrics.test.js`

**EVIDENCE:**
- Test file: `backend/src/__tests__/duplicate-metrics.test.js` line 229
- Test log: `precision=0.818 recall=1.000 FPR=0.500 | tp=9 fn=0 fp=2 tn=2`
- False alarms: `sameModel-5(12d/mirror), sameModel-6(2d/mirror)`

**ROOT CAUSE:**
The two false positives are mirror variants of same-model products (different physical items, same model). The mirror hash matching correctly identifies them as visually similar, but per IEEE architecture, "same model ≠ fraud" — these are legitimate listings that should not be flagged as duplicates. The test expects these to be distinguished, but the current implementation flags them.

**PROPOSED SOLUTION:**
1. Adjust mirror/rotation relationship thresholds to be more conservative for same-model differentiation
2. Or: Update test expectations to reflect that same-model mirror matches are acceptable false positives (supporting signals only, not blocks)
3. The key insight: these are REVIEW not BLOCK — they're correctly handled by the decision engine

**ACCEPTANCE CRITERIA:**
- Test passes with precision ≥ 0.90 OR test expectation updated with justification
- False positives remain in REVIEW band (not BLOCK)
- Decision engine correctly treats physical-item similarity as supporting evidence only

**REGRESSION TESTS:**
- `duplicate-metrics.test.js` — test passes
- `duplicate-transform-robustness.test.js` — "same model photographed differently is allowed" continues to pass
- `duplicatePipeline.test.js` — "NEVER blocks on physical-item similarity alone" continues to pass

**EFFORT:** S (threshold adjustment or test expectation update)
---

## RES-DUP-003: SHA-256 Fallback Hashes Invisible to pHash Detection

**TITLE:** SHA-256 fallback hashes are invisible to pHash duplicate checks

**COMPONENT:** Layer 1 (pHash) / Security

**SEVERITY:** MEDIUM

**STATUS:** CONFIRMED (documented in AGENTS.md)

**PROBLEM DESCRIPTION:**
When Sharp is unavailable, `imageHash.js` falls back to a SHA-256 digest tagged with `sha256:` prefix. These hashes are stored but never compared in pHash duplicate detection because `hammingDistance()` returns `null` for non-pHash values.

**EXPECTED BEHAVIOR:**
All uploaded images should be subject to perceptual hash duplicate detection.

**ACTUAL BEHAVIOR:**
Images processed without Sharp get SHA-256 fallback hashes that are completely invisible to the pHash duplicate pipeline.

**REPRODUCTION STEPS:**
1. Remove Sharp dependency or make it fail
2. Upload an image
3. Upload a duplicate of that image
4. Observe duplicate check passes (no detection)

**EVIDENCE:**
- File: `backend/src/services/imageHash.js` lines 121-129 (SHA-256 fallback)
- File: `backend/src/services/imageHash.js` lines 168-182 (`hammingDistance` returns null for non-pHash)
- AGENTS.md line 31: "when sharp is unavailable, a non-perceptual sha256 slice is stored; those images are invisible to pHash duplicate checks"

**ROOT CAUSE:**
The fallback produces a cryptographic hash (SHA-256), not a perceptual hash. Hamming distance on cryptographic hashes is meaningless for visual similarity.

**PROPOSED SOLUTION:**
1. Ensure Sharp is always available in production (add to package.json dependencies with proper build)
2. Or: Implement a pure-JS perceptual hash fallback (e.g., using canvas API)
3. At minimum: Log warning when fallback is used so operators know duplicate detection is degraded

**ACCEPTANCE CRITERIA:**
- Sharp is available in all deployment environments
- OR: Pure-JS pHash fallback implemented
- No images bypass pHash detection silently

**REGRESSION TESTS:**
- `duplicate-detection.test.js` — "a stored sha256 entry does not crash the duplicate probe and is skipped" continues to pass
- New test: verify Sharp is present in production build

**EFFORT:** M (requires ensuring Sharp native dependency builds correctly in deployment)
---

## RES-DUP-004: Dead Config Remnants

**TITLE:** CNN_SIMILARITY_THRESHOLD, SIFT_THRESHOLD, DUPLICATE_CHECK_TIMEOUT config dead code

**COMPONENT:** Config / Code Quality

**SEVERITY:** LOW

**STATUS:** CONFIRMED (documented in AGENTS.md)

**PROBLEM DESCRIPTION:**
Three environment variables are defaulted in `validateEnv.js` but never read anywhere in the codebase.

**EVIDENCE:**
- AGENTS.md line 29: "Dead config remnants: CNN_SIMILARITY_THRESHOLD, SIFT_THRESHOLD, DUPLICATE_CHECK_TIMEOUT are defaulted in validateEnv.js but never read anywhere"

**PROPOSED SOLUTION:**
Remove unused config variables from `validateEnv.js` and documentation.

**ACCEPTANCE CRITERIA:**
- Variables removed from `validateEnv.js`
- No references remain in codebase
- Tests pass

**EFFORT:** S

---

## RES-DUP-005: RemoteMLProvider Stub

**TITLE:** RemoteMLProvider in cvAdapter.js is a stub — always falls back to local heuristics

**COMPONENT:** ML Service / Computer Vision

**SEVERITY:** LOW

**STATUS:** CONFIRMED (documented in AGENTS.md)

**PROBLEM DESCRIPTION:**
`cvAdapter.js` lines 31-69 implement `RemoteMLProvider` which logs a warning and always falls back to `LocalHeuristicProvider`, even when `ML_SERVICE_URL` is set.

**EVIDENCE:**
- AGENTS.md line 28: "cvAdapter.js:31–69 RemoteMLProvider is an explicit stub — logs a warning and always falls back to local heuristics, even when ML_SERVICE_URL is set"

**PROPOSED SOLUTION:**
Either implement actual remote ML integration or remove the stub and document that only local heuristics are supported.

**ACCEPTANCE CRITERIA:**
- Stub removed or implemented
- No misleading warnings in logs
- Tests pass

**EFFORT:** M (if implementing) or S (if removing)

---

## RES-DUP-006: MobileNet Cold Start Performance

**TITLE:** First backend boot takes ~35s while MobileNet weights are fetched over the network

**COMPONENT:** Performance / MobileNetV2

**SEVERITY:** LOW

**STATUS:** CONFIRMED (documented in AGENTS.md)

**PROBLEM DESCRIPTION:**
On first backend start, TensorFlow.js downloads MobileNetV2 weights over the network, causing ~35s delay before the server is ready.

**EVIDENCE:**
- AGENTS.md line 27: "First backend boot takes ~35s while MobileNet weights are fetched over the network (server.js warm-up)"

**PROPOSED SOLUTION:**
1. Cache weights to disk after first download
2. Or: Pin a local copy of weights in the repository
3. Or: Pre-warm in Docker/build pipeline

**ACCEPTANCE CRITERIA:**
- First boot time < 10s
- Weights available offline

**EFFORT:** S

---

## RES-DUP-007: Dead Code in chatService.js

**TITLE:** chatService.js exports broadcast helpers imported by no file

**COMPONENT:** Code Quality / Chat

**SEVERITY:** LOW

**STATUS:** CONFIRMED (documented in AGENTS.md)

**PROBLEM DESCRIPTION:**
`backend/src/services/chatService.js` exports broadcast helpers that are not imported by any file. `sockets/index.js` reimplements equivalent logic inline.

**EVIDENCE:**
- AGENTS.md line 30: "Dead code: backend/src/services/chatService.js exports broadcast helpers imported by no file — sockets/index.js reimplements equivalent logic inline (drift-prone)"

**PROPOSED SOLUTION:**
Remove unused exports from `chatService.js` or refactor `sockets/index.js` to use the service.

**ACCEPTANCE CRITERIA:**
- No dead exports in `chatService.js`
- Single source of truth for broadcast logic
- Tests pass

**EFFORT:** S

---

## RES-DUP-008: Frontend Review Test Failure

**TITLE:** Frontend test failure — "renders product reviews with their summary"

**COMPONENT:** Frontend / Reviews

**SEVERITY:** LOW

**STATUS:** CONFIRMED

**PROBLEM DESCRIPTION:**
Frontend test `reviews.test.jsx` fails on "renders product reviews with their summary" — cannot find text "Exactly as described, fast shipping!" in the document.

**EVIDENCE:**
- Test file: `frontend/src/test/__tests__/reviews.test.jsx` line 154
- Error: `expect(await screen.findByText('Exactly as described, fast shipping!')).toBeInTheDocument()`

**PROPOSED SOLUTION:**
Debug why review content is not rendering in test environment — likely async data loading or mock issue.

**ACCEPTANCE CRITERIA:**
- All frontend tests pass
- Review content renders correctly

**EFFORT:** S