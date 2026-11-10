// Computer Vision Provider
// The local heuristic implementation is the primary provider.
// Remote ML integration (via ML microservice) is not currently implemented.
// If ML_SERVICE_URL is configured, it will be logged but local heuristics will be used.

const computerVision = require('./computerVision');

const ML_URL = process.env.ML_SERVICE_URL || null;

class LocalHeuristicProvider {
  async assessCondition(buffer) {
    return computerVision.assessCondition(buffer);
  }

  async detectDamage(buffer) {
    return computerVision.detectDamage(buffer);
  }

  async classifyProduct(buffer, metadata) {
    return computerVision.classifyProduct(buffer, metadata);
  }

  get name() { return 'local-heuristic'; }
}

// Factory: returns the local heuristic provider
// NOTE: Remote ML integration via ML microservice is not implemented.
// The ML_SERVICE_URL config is accepted but currently unused - local heuristics are always used.
const createCVProvider = () => {
  if (ML_URL) {
    console.warn('[CV] ML_SERVICE_URL is configured but remote ML service is not implemented. Using local heuristic provider.');
  }
  return new LocalHeuristicProvider();
};

module.exports = { createCVProvider, LocalHeuristicProvider };
