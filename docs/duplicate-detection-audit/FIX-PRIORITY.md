# Fix Priority — Recommended Repair Order

**Generated:** 2026-11-08

---

## Priority 1: CRITICAL / HIGH (Fix Immediately)

### 1. RES-DUP-001: Cross-Seller Visual Advisory Broken
- **Severity:** HIGH
- **Effort:** M
- **Impact:** Buyer-facing feature silently fails — users don't see visual similarity warnings
- **Root Cause:** `assessVisualSimilarity` in `visualAdvisory.js` returns `available: false` incorrectly
- **Fix Approach:** Debug `hasMobileNetFeatures()` and candidate retrieval in `visualAdvisory.js`
- **Tests to Pass:** `crossSellerAdvisory.test.js` (3 failing tests)
- **Files:** `backend/src/services/visualAdvisory.js`
---

## Priority 2: MEDIUM (Fix in Current Sprint)

### 2. RES-DUP-002: Duplicate Metrics Precision Below Threshold
- **Severity:** MEDIUM
- **Effort:** S
- **Impact:** False positives in duplicate detection (same-model mirror matches flagged)
- **Root Cause:** Mirror hash matching catches same-model products as false positives
- **Fix Approach:** Either adjust mirror thresholds OR update test expectations (these are REVIEW not BLOCK)
- **Tests to Pass:** `duplicate-metrics.test.js`
- **Files:** `backend/src/services/duplicatePipeline.js` (relationship thresholds) OR `backend/src/__tests__/duplicate-metrics.test.js`

### 3. RES-DUP-003: SHA-256 Fallback Bypasses pHash Detection
- **Severity:** MEDIUM
- **Effort:** M
- **Impact:** Security gap — images without Sharp bypass duplicate detection entirely
- **Root Cause:** SHA-256 fallback produces cryptographic hash, not perceptual hash
- **Fix Approach:** Ensure Sharp is available in production; add pure-JS pHash fallback
- **Tests to Pass:** `duplicate-detection.test.js` (existing), new production build test
- **Files:** `backend/src/services/imageHash.js`, deployment config

---

## Priority 3: LOW (Technical Debt / Next Sprint)

### 4. RES-DUP-004: Dead Config Remnants
- **Severity:** LOW
- **Effort:** S
- **Impact:** Code clutter, potential confusion
- **Fix Approach:** Remove `CNN_SIMILARITY_THRESHOLD`, `SIFT_THRESHOLD`, `DUPLICATE_CHECK_TIMEOUT` from `validateEnv.js`
- **Tests to Pass:** All existing tests
- **Files:** `backend/src/config/validateEnv.js`

### 5. RES-DUP-005: RemoteMLProvider Stub
- **Severity:** LOW
- **Effort:** S (remove) or M (implement)
- **Impact:** Misleading warnings in logs
- **Fix Approach:** Remove stub or implement real remote ML integration
- **Tests to Pass:** All existing tests
- **Files:** `backend/src/services/cvAdapter.js`

### 6. RES-DUP-006: MobileNet Cold Start Performance
- **Severity:** LOW
- **Effort:** S
- **Impact:** 35s delay on first backend boot
- **Fix Approach:** Cache weights to disk or pin local copy
- **Tests to Pass:** Manual verification of boot time
- **Files:** `backend/src/server.js`, Docker/build config

### 7. RES-DUP-007: Dead Code in chatService.js
- **Severity:** LOW
- **Effort:** S
- **Impact:** Drift-prone duplicate logic
- **Fix Approach:** Remove unused exports or refactor sockets to use service
- **Tests to Pass:** Chat/socket tests
- **Files:** `backend/src/services/chatService.js`, `backend/src/sockets/index.js`

### 8. RES-DUP-008: Frontend Review Test Failure
- **Severity:** LOW
- **Effort:** S
- **Impact:** One frontend test failing
- **Fix Approach:** Debug review rendering in test environment
- **Tests to Pass:** `reviews.test.jsx`
- **Files:** `frontend/src/test/__tests__/reviews.test.jsx`, related components
---

## Fix Sequence Diagram

```
┌─────────────────────────────────────────────────────────────┐
│                    PRIORITY 1 (HIGH)                        │
│  RES-DUP-001: Cross-Seller Visual Advisory                  │
│  → Debug visualAdvisory.js → Fix hasMobileNetFeatures      │
│  → Verify crossSellerAdvisory.test.js passes               │
└─────────────────────────────────────────────────────────────┘
                            ↓
┌─────────────────────────────────────────────────────────────┐
│                    PRIORITY 2 (MEDIUM)                      │
│  RES-DUP-002: Precision Threshold                           │
│  → Adjust mirror thresholds OR update test expectations    │
│                                                             │
│  RES-DUP-003: SHA-256 Fallback                              │
│  → Ensure Sharp in production → Add pure-JS fallback       │
└─────────────────────────────────────────────────────────────┘
                            ↓
┌─────────────────────────────────────────────────────────────┐
│                    PRIORITY 3 (LOW)                         │
│  RES-DUP-004: Dead Config      → Remove from validateEnv.js │
│  RES-DUP-005: RemoteML Stub    → Remove or implement        │
│  RES-DUP-006: Cold Start       → Cache weights              │
│  RES-DUP-007: Dead Code        → Remove/refactor chatService│
│  RES-DUP-008: Frontend Test    → Fix review rendering       │
└─────────────────────────────────────────────────────────────┘
```

---

## Effort Summary

| Priority | Issues | Total Effort |
|----------|--------|--------------|
| HIGH     | 1      | M            |
| MEDIUM   | 2      | M + S = M    |
| LOW      | 5      | 5 × S = M    |
| **TOTAL** | **8** | **~L** (3-5 days) |

---

## Dependencies

- RES-DUP-001 should be fixed first as it's a user-facing bug
- RES-DUP-003 (SHA-256) is a security issue — should be prioritized if deploying to production
- RES-DUP-004, 005, 007 are independent cleanup tasks
- RES-DUP-006 can be done in parallel with other work
- RES-DUP-008 is frontend-only, can be done by frontend team

---

## Regression Test Requirements

After each fix, run:
```bash
# Backend
cd backend && npx jest src/__tests__/crossSellerAdvisory.test.js
cd backend && npx jest src/__tests__/duplicate-metrics.test.js
cd backend && npx jest src/__tests__/duplicate-detection.test.js
cd backend && npx jest src/__tests__/duplicatePipeline.test.js
cd backend && npx jest src/__tests__/productFingerprint.test.js

# Frontend
cd frontend && npm test
```

All 155 passing backend tests must continue to pass.