// ============================================================
// Browser stand-in for node:http. The mobile core has no HTTP server:
// the Web Worker calls dispatchApiRequest() directly.
// ============================================================

module.exports = {
  createServer() {
    throw new Error('[CORE] The mobile core has no HTTP server; use dispatchApiRequest().');
  },
};
