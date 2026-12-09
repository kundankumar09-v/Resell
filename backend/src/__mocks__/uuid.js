/**
 * Mock for uuid module
 * Provides a simple UUID v4 generator for tests
 */

let counter = 0;
const v4 = () => {
  counter++;
  return `test-uuid-${counter}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
};

module.exports = {
  v4,
  default: { v4 },
};
