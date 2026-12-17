// ============================================================
// Browser stand-in for node:crypto — only what the offline core uses.
// Synchronous hashes/ciphers come from @noble (pure JS, audited); random
// values and PBKDF2 come from WebCrypto (PBKDF2 is async in the core).
// ============================================================

const { sha256 } = require('@noble/hashes/sha2.js');
const { hmac } = require('@noble/hashes/hmac.js');
const { gcm } = require('@noble/ciphers/aes.js');

const webcrypto = globalThis.crypto;

function toBytes(data, encoding) {
  if (typeof data === 'string') return Buffer.from(data, encoding || 'utf8');
  if (data instanceof Uint8Array) return data;
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  throw new TypeError('Unsupported data type for crypto shim');
}

function encodeDigest(bytes, encoding) {
  const buffer = Buffer.from(bytes);
  return encoding ? buffer.toString(encoding) : buffer;
}

function unsupported(what) {
  throw new Error(`[CORE] crypto shim: ${what} is not supported in the mobile core`);
}

function createHash(algorithm) {
  if (String(algorithm).toLowerCase() !== 'sha256') unsupported(`hash ${algorithm}`);
  const hash = sha256.create();
  return {
    update(data, encoding) { hash.update(toBytes(data, encoding)); return this; },
    digest(encoding) { return encodeDigest(hash.digest(), encoding); },
  };
}

function createHmac(algorithm, key) {
  if (String(algorithm).toLowerCase() !== 'sha256') unsupported(`hmac ${algorithm}`);
  const mac = hmac.create(sha256, toBytes(key));
  return {
    update(data, encoding) { mac.update(toBytes(data, encoding)); return this; },
    digest(encoding) { return encodeDigest(mac.digest(), encoding); },
  };
}

function randomBytes(size) {
  const bytes = new Uint8Array(size);
  webcrypto.getRandomValues(bytes);
  return Buffer.from(bytes);
}

function randomUUID() {
  return webcrypto.randomUUID();
}

function timingSafeEqual(a, b) {
  const left = toBytes(a);
  const right = toBytes(b);
  if (left.length !== right.length) {
    throw new RangeError('Input buffers must have the same byte length');
  }
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left[i] ^ right[i];
  return diff === 0;
}

// AES-256-GCM with the Node streaming shape used by database.js:
// Buffer.concat([cipher.update(x), cipher.final()]) + getAuthTag()/setAuthTag().
const TAG_LENGTH = 16;

function createCipheriv(algorithm, key, iv) {
  if (String(algorithm).toLowerCase() !== 'aes-256-gcm') unsupported(`cipher ${algorithm}`);
  const chunks = [];
  let tag = null;
  return {
    update(data) { chunks.push(toBytes(data)); return Buffer.alloc(0); },
    final() {
      const sealed = gcm(toBytes(key), toBytes(iv)).encrypt(Buffer.concat(chunks));
      tag = Buffer.from(sealed.subarray(sealed.length - TAG_LENGTH));
      return Buffer.from(sealed.subarray(0, sealed.length - TAG_LENGTH));
    },
    getAuthTag() {
      if (!tag) throw new Error('getAuthTag() called before final()');
      return tag;
    },
  };
}

function createDecipheriv(algorithm, key, iv) {
  if (String(algorithm).toLowerCase() !== 'aes-256-gcm') unsupported(`decipher ${algorithm}`);
  const chunks = [];
  let tag = null;
  return {
    setAuthTag(value) { tag = toBytes(value); return this; },
    update(data) { chunks.push(toBytes(data)); return Buffer.alloc(0); },
    final() {
      if (!tag) throw new Error('Unsupported state or unable to authenticate data');
      try {
        return Buffer.from(gcm(toBytes(key), toBytes(iv)).decrypt(Buffer.concat([...chunks, tag])));
      } catch {
        throw new Error('Unsupported state or unable to authenticate data');
      }
    },
  };
}

// PBKDF2 on WebCrypto (native speed; 200k iterations in pure JS would take seconds on a phone).
function pbkdf2(password, salt, iterations, keylen, digest, callback) {
  if (String(digest).toLowerCase() !== 'sha256') {
    queueMicrotask(() => callback(new Error(`pbkdf2 digest ${digest} not supported`)));
    return;
  }
  webcrypto.subtle.importKey('raw', toBytes(password), 'PBKDF2', false, ['deriveBits'])
    .then((key) => webcrypto.subtle.deriveBits(
      { name: 'PBKDF2', hash: 'SHA-256', salt: toBytes(salt), iterations }, key, keylen * 8))
    .then((bits) => callback(null, Buffer.from(bits)), (err) => callback(err));
}

module.exports = {
  createHash, createHmac, randomBytes, randomUUID, timingSafeEqual,
  createCipheriv, createDecipheriv, pbkdf2,
  webcrypto,
};
