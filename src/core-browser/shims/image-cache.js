// ============================================================
// Mobile replacement for src/main/image-cache.js (disk cache + local
// HTTP). Off in the mobile core v1: product photos use the cloud URLs
// and the WebView's own HTTP cache. Any method is a harmless no-op.
// ============================================================

const known = {
  initialize() {},
  async shutdown() {},
  getLocalUrl() { return null; },
  reconcileProducts() {},
  removeProduct() {},
  invalidateAndEnqueueProduct() {},
  serveRequest(req, res) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Imágenes locales no disponibles en la app.' }));
  },
  getStats() { return { disabled: true }; },
};

const noop = () => undefined;
const cache = new Proxy(known, { get: (target, prop) => (prop in target ? target[prop] : noop) });

module.exports = cache;
module.exports.createImageCache = () => cache;
