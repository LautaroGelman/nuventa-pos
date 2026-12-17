// ============================================================
// Browser stand-in for node:zlib — gzip for the sync upload (api-client).
// ============================================================

const fflate = require('fflate');

const toU8 = (data) => (typeof data === 'string' ? Buffer.from(data, 'utf8') : new Uint8Array(data.buffer, data.byteOffset, data.byteLength));

module.exports = {
  gzipSync: (data) => Buffer.from(fflate.gzipSync(toU8(data))),
  gunzipSync: (data) => Buffer.from(fflate.gunzipSync(toU8(data))),
};
