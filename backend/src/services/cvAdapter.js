// Computer Vision Provider
// The local heuristic implementation is the primary and only provider.
// Remote ML integration via ML microservice is deferred (see SCRUM-30+ backlog #3).

const computerVision = require('./computerVision');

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
const createCVProvider = () => new LocalHeuristicProvider();

module.exports = { createCVProvider, LocalHeuristicProvider };
