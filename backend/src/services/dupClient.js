/**
 * DupDetect v2 HTTP Client — talks to the standalone FastAPI dupdetect
 * service (ml-service/pipeline/dupdetect/api.py, own port, default 8100).
 *
 * Enforcement model (SCRUM-40):
 *
 *   DUPDETECT_SHADOW=true (default)
 *     Verdicts are LOG-ONLY. The duplicate decision of record stays the local
 *     four-layer pipeline decision (ALLOW / REVIEW / BLOCK) and the v2 service
 *     can never block, flag, or reject a listing.
 *
 *   DUPDETECT_SHADOW=false
 *     The remote verdict is merged into the local decision (decision rank
 *     ALLOW < REVIEW < BLOCK) under the §3.1 gate: a remote BLOCK survives
 *     only with at least two corroborating signals, a repost-after-delete
 *     tombstone, or a hardware-identifier match with visual support. Every
 *     other remote BLOCK is downgraded to REVIEW.
 *
 *   DUPDETECT_ALLOW_BLOCK=false (default)
 *     Remote BLOCKs are capped at REVIEW so a mis-calibrated
 *     pipeline/dupdetect/thresholds.json can never auto-block a listing.
 *     The capped decision lands in the admin duplicate-review queue.
 *
 *   DUPDETECT_ALLOW_BLOCK=true
 *     A corroborated remote BLOCK may merge to BLOCK.
 *
 * Fail-open contract: if the v2 service is down, slow, or returns garbage,
 * every function resolves to null and the caller moves on — the listing
 * flow never depends on this service.
 */

const axios = require('axios');

const DUPDETECT_SERVICE_URL = process.env.DUPDETECT_SERVICE_URL || 'http://localhost:8100';
const DEFAULT_TIMEOUT = Number(process.env.DUPDETECT_TIMEOUT_MS || 15000);

const CORRELATION_HEADER = 'x-correlation-id';

const DECISION_RANK = { ALLOW: 0, REVIEW: 1, BLOCK: 2 };

const SIGNAL_PATTERNS = {
  hash: [/^hash_hit$/i, /^hash=/i],
  embedding: [/^embedding_/i, /^sim=/i],
  text: [/^text=/i, /^text_near_dup$/i],
  identifier: [/^identifier_match$/i],
  tombstone: [/^repost_after_delete$/i],
  sameSeller: [/^same_seller_repost$/i],
};

const client = axios.create({
  baseURL: DUPDETECT_SERVICE_URL,
  timeout: DEFAULT_TIMEOUT,
  headers: { 'Content-Type': 'application/json' },
});

const readBooleanFlag = (name, fallback) => {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const value = String(raw).trim().toLowerCase();
  if (['false', '0', 'no', 'off'].includes(value)) return false;
  if (['true', '1', 'yes', 'on'].includes(value)) return true;
  return fallback;
};

const isShadowMode = () => readBooleanFlag('DUPDETECT_SHADOW', true);
const isBlockAllowed = () => readBooleanFlag('DUPDETECT_ALLOW_BLOCK', false);

/**
 * Add correlation ID to request headers if available
 * @param {Object} req - Express request object (optional)
 * @returns {Object} Headers object with correlation ID
 */
function withCorrelationHeaders(req) {
  const headers = {};
  if (req && req.correlationId) {
    headers[CORRELATION_HEADER] = req.correlationId;
  }
  return headers;
}

function shadowTag() {
  return isShadowMode() ? 'SHADOW' : 'ENFORCE';
}

/**
 * Normalize a decision coming from the local pipeline (ALLOW / REVIEW / BLOCK)
 * or from the v2 service (allow / review / block).
 */
function normalizeDecision(value) {
  const normalized = String(value || '').trim().toLowerCase();
  if (normalized === 'block') return 'BLOCK';
  if (normalized === 'review') return 'REVIEW';
  if (normalized === 'allow') return 'ALLOW';
  return null;
}

/**
 * Decision rank used for every merge: ALLOW < REVIEW < BLOCK.
 */
function rankDecision(decision) {
  const normalized = normalizeDecision(decision);
  return normalized ? DECISION_RANK[normalized] : -1;
}

/**
 * Merge decisions by rank — the strictest decision wins.
 */
function mergeDecisions(...decisions) {
  let merged = 'ALLOW';
  for (const decision of decisions) {
    const normalized = normalizeDecision(decision);
    if (!normalized) continue;
    if (DECISION_RANK[normalized] > DECISION_RANK[merged]) merged = normalized;
  }
  return merged;
}

/**
 * Classify the reason vocabulary emitted by the v2 pipeline into independent
 * signals. The v2 service reports one reason string per evidence type, so a
 * reason set of ["hash_hit", "embedding_above_block"] carries two independent
 * corroborating signals.
 */
function classifySignals(reasons = []) {
  const list = Array.isArray(reasons) ? reasons : [];
  const signals = {
    hash: false,
    embedding: false,
    text: false,
    identifier: false,
    tombstone: false,
    sameSeller: false,
  };

  for (const reason of list) {
    const value = String(reason || '').trim();
    if (!value) continue;
    for (const [signal, patterns] of Object.entries(SIGNAL_PATTERNS)) {
      if (patterns.some((pattern) => pattern.test(value))) signals[signal] = true;
    }
  }

  signals.corroborating = ['hash', 'embedding', 'text', 'sameSeller'].filter(
    (signal) => signals[signal]
  );

  return signals;
}

/**
 * §3.1 gate — a remote BLOCK is only defensible with two corroborating
 * signals, a repost-after-delete tombstone, or an identifier match backed by
 * visual support. A single visual signal never blocks.
 */
function evaluateBlockInvariant({ verdict = null, signals = null } = {}) {
  const decision = normalizeDecision(verdict?.decision);
  const classified = signals || classifySignals(verdict?.reasons);
  const corroboratingCount = classified.corroborating.length;

  if (decision !== 'BLOCK') {
    return { satisfied: true, violated: false, corroboratingCount, reason: 'not-a-block' };
  }

  if (classified.tombstone) {
    return { satisfied: true, violated: false, corroboratingCount, reason: 'repost-after-delete tombstone' };
  }

  if (classified.identifier && (classified.embedding || classified.hash)) {
    return {
      satisfied: true,
      violated: false,
      corroboratingCount,
      reason: 'identifier match with visual support',
    };
  }

  if (corroboratingCount >= 2) {
    return {
      satisfied: true,
      violated: false,
      corroboratingCount,
      reason: `${corroboratingCount} corroborating signals`,
    };
  }

  return {
    satisfied: false,
    violated: true,
    corroboratingCount,
    reason: corroboratingCount
      ? `single signal (${classified.corroborating.join('+')})`
      : 'no corroborating signal',
  };
}

/**
 * Resolve the effective duplicate decision from the local four-layer pipeline
 * decision and the remote v2 verdict.
 *
 * @param {Object} params
 * @param {Object} [params.verdict]        Remote v2 verdict (null when unavailable)
 * @param {String} [params.localDecision]  Local pipeline decision (ALLOW/REVIEW/BLOCK)
 * @returns {Object} Resolution with the merged decision and its provenance
 */
function resolveDuplicateDecision({ verdict = null, localDecision = 'ALLOW' } = {}) {
  const local = normalizeDecision(localDecision) || 'ALLOW';
  const remote = normalizeDecision(verdict?.decision);
  const signals = classifySignals(verdict?.reasons);
  const invariant = evaluateBlockInvariant({ verdict, signals });
  const reasons = Array.isArray(verdict?.reasons) ? verdict.reasons : [];

  if (!remote) {
    return {
      decision: local,
      localDecision: local,
      remoteDecision: null,
      remoteDecisionEffective: null,
      shadowed: isShadowMode(),
      enforced: false,
      downgraded: false,
      capped: false,
      invariantSatisfied: true,
      invariantReason: 'remote verdict unavailable',
      corroboratingSignals: signals.corroborating,
      reasons: [],
      source: 'local-fallback',
    };
  }

  let effective = remote;
  let downgraded = false;
  let capped = false;

  if (remote === 'BLOCK') {
    if (!invariant.satisfied) {
      effective = 'REVIEW';
      downgraded = true;
    } else if (!isBlockAllowed()) {
      effective = 'REVIEW';
      capped = true;
    }
  }

  if (isShadowMode()) {
    return {
      decision: local,
      localDecision: local,
      remoteDecision: remote,
      remoteDecisionEffective: effective,
      shadowed: true,
      enforced: false,
      downgraded,
      capped,
      invariantSatisfied: invariant.satisfied,
      invariantReason: invariant.reason,
      corroboratingSignals: signals.corroborating,
      reasons: [],
      source: 'shadow',
    };
  }

  const merged = mergeDecisions(local, effective);

  return {
    decision: merged,
    localDecision: local,
    remoteDecision: remote,
    remoteDecisionEffective: effective,
    shadowed: false,
    enforced: merged === 'BLOCK',
    downgraded,
    capped,
    invariantSatisfied: invariant.satisfied,
    invariantReason: invariant.reason,
    corroboratingSignals: signals.corroborating,
    reasons,
    source: 'enforce',
  };
}

/**
 * Query the v2 pipeline for duplicates (cross-seller photo theft, tombstone
 * reposts, stolen text). `imageBuffer` = raw bytes of the cover image.
 * Resolves to the service verdict {decision, score, match, reasons} or null.
 * @param {Object} req - Express request object for correlation ID (optional)
 */
async function queryDuplicate({ listingId, sellerId, imageBuffer, title = '', description = '' }, req) {
  if (!imageBuffer) return null;
  try {
    const res = await client.post('/dup/query', {
      listing_id: listingId ? String(listingId) : `q_${Date.now()}`,
      seller_id: String(sellerId || ''),
      image_b64: Buffer.from(imageBuffer).toString('base64'),
      title: title || '',
      description: description || '',
    }, {
      headers: withCorrelationHeaders(req)
    });
    const body = res.data || null;
    return body && body.result ? body.result : body;
  } catch (err) {
    console.warn(`[DupClient] query failed for ${listingId || 'n/a'}: ${err.message}`);
    return null;
  }
}

/** Register a listing in the v2 store (called after the worker finishes analysis). */
async function addListing({ listingId, sellerId, imageBuffer, title = '', description = '' }, req) {
  if (!listingId || !sellerId || !imageBuffer) return null;
  try {
    const res = await client.post('/dup/add', {
      listing_id: String(listingId),
      seller_id: String(sellerId),
      image_b64: Buffer.from(imageBuffer).toString('base64'),
      title: title || '',
      description: description || '',
    }, {
      headers: withCorrelationHeaders(req)
    });
    return res.data || null;
  } catch (err) {
    console.warn(`[DupClient] add failed for ${listingId}: ${err.message}`);
    return null;
  }
}

/** Tombstone a removed listing so delete-and-repost keeps getting caught. */
async function deleteListing(listingId, req) {
  if (!listingId) return null;
  try {
    const res = await client.post('/dup/delete', { listing_id: String(listingId) }, {
      headers: withCorrelationHeaders(req)
    });
    return res.data || null;
  } catch (err) {
    console.warn(`[DupClient] delete failed for ${listingId}: ${err.message}`);
    return null;
  }
}

/**
 * Structured shadow log: one line per verdict, beside the local decision.
 * The line reports the raw remote verdict, the effective decision after the
 * §3.1 gate and the cap, and the merged decision of record.
 */
function logShadowVerdict(productId, verdict, extra = {}) {
  if (!verdict) return;
  console.log(
    `[DupClient][${shadowTag()}] product=${productId} decision=${verdict.decision} ` +
    `score=${verdict.score} match=${verdict.match || '-'} ` +
    `reasons=${JSON.stringify(verdict.reasons || [])} legacy=${extra.legacy || 'n/a'} ` +
    `effective=${extra.effective || 'n/a'} merged=${extra.merged || 'n/a'} ` +
    `shadowed=${extra.shadowed === true}`
  );
}

async function checkHealth(req) {
  try {
    const res = await client.get('/health', {
      timeout: 3000,
      headers: withCorrelationHeaders(req)
    });
    return Boolean(res.data);
  } catch {
    return false;
  }
}

module.exports = {
  DUPDETECT_SERVICE_URL,
  get DUPDETECT_SHADOW() {
    return isShadowMode();
  },
  get DUPDETECT_ALLOW_BLOCK() {
    return isBlockAllowed();
  },
  DECISION_RANK,
  normalizeDecision,
  rankDecision,
  mergeDecisions,
  classifySignals,
  evaluateBlockInvariant,
  resolveDuplicateDecision,
  queryDuplicate,
  addListing,
  deleteListing,
  logShadowVerdict,
  checkHealth,
};
