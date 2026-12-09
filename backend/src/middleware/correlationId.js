/**
 * Correlation ID Middleware
 * Generates or propagates X-Correlation-ID header across service boundaries
 */

const { v4: uuidv4 } = require('uuid');

const CORRELATION_HEADER = 'x-correlation-id';
const CORRELATION_ID_REGEX = /^[a-zA-Z0-9\-_]{1,64}$/;

/**
 * Validate and normalize a correlation ID
 * @param {string} id - Candidate correlation ID
 * @returns {string} Valid correlation ID
 */
function normalizeCorrelationId(id) {
  if (!id || typeof id !== 'string') return null;
  const trimmed = id.trim();
  if (!CORRELATION_ID_REGEX.test(trimmed)) return null;
  return trimmed;
}

/**
 * Express middleware to ensure correlation ID is present on request
 */
function correlationIdMiddleware(req, res, next) {
  const headerId = req.headers[CORRELATION_HEADER];
  const validHeaderId = normalizeCorrelationId(headerId);

  const correlationId = validHeaderId || uuidv4();

  req.correlationId = correlationId;

  res.setHeader(CORRELATION_HEADER, correlationId);

  res.locals.correlationId = correlationId;

  next();
}

/**
 * Get correlation ID from request (for use in services)
 * @param {Object} req - Express request object
 * @returns {string} Correlation ID
 */
function getCorrelationId(req) {
  return req?.correlationId || req?.headers?.[CORRELATION_HEADER] || 'unknown';
}

/**
 * Create a child logger context with correlation ID
 * @param {Object} req - Express request object
 * @param {Object} logger - Winston or console logger
 * @returns {Object} Logger with correlation ID bound
 */
function withCorrelationId(req, logger) {
  const correlationId = getCorrelationId(req);
  return {
    info: (msg, meta) => logger.info(msg, { ...meta, correlationId }),
    warn: (msg, meta) => logger.warn(msg, { ...meta, correlationId }),
    error: (msg, meta) => logger.error(msg, { ...meta, correlationId }),
    debug: (msg, meta) => logger.debug?.(msg, { ...meta, correlationId }),
  };
}

module.exports = {
  correlationIdMiddleware,
  getCorrelationId,
  withCorrelationId,
  CORRELATION_HEADER,
};
