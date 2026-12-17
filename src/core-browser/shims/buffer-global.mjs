// Injected by esbuild: every free `Buffer` in the core resolves to the npm `buffer` package,
// plus the 'base64url' encoding Node has and buffer@6 lacks (JWTs, offline-session.js).
import { Buffer } from 'buffer';

if (!Buffer.isEncoding('base64url')) {
  const isBase64Url = (encoding) => typeof encoding === 'string' && encoding.toLowerCase() === 'base64url';
  const toBase64 = (text) => {
    const base64 = String(text).replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
    return base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  };

  const originalFrom = Buffer.from;
  Buffer.from = function from(value, encodingOrOffset, length) {
    if (typeof value === 'string' && isBase64Url(encodingOrOffset)) return originalFrom.call(Buffer, toBase64(value), 'base64');
    return originalFrom.call(Buffer, value, encodingOrOffset, length);
  };

  const originalToString = Buffer.prototype.toString;
  Buffer.prototype.toString = function toString(encoding, start, end) {
    if (isBase64Url(encoding)) {
      return originalToString.call(this, 'base64', start, end).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }
    return originalToString.call(this, encoding, start, end);
  };

  const originalIsEncoding = Buffer.isEncoding;
  Buffer.isEncoding = (encoding) => isBase64Url(encoding) || originalIsEncoding(encoding);
}

export { Buffer };
