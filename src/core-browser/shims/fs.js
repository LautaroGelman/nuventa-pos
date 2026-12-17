// ============================================================
// Browser stand-in for node:fs — the synchronous subset database.js
// uses to persist SQLite (write temp, verify, keep .bak, rename).
// Files live in a pluggable backend: OPFS sync access handles in the
// mobile Web Worker, a Map in tests. Paths are under ROOT.
//
// No real rename exists in OPFS: renameSync copies and then removes the
// source. If the app dies mid-copy the main file is corrupt and the next
// start recovers from `.bak` (database.js _loadFromBakOrFresh). The save
// was never acknowledged to the UI in that case, as with a desktop crash.
// ============================================================

const pathPosix = require('path');

const ROOT = '/nuventa';

let backend = null;
const descriptors = new Map();
let nextDescriptor = 3;

/**
 * Backend: { has(name), read(name) → Uint8Array|null, write(name, bytes), remove(name), list() → names }.
 * All synchronous. `name` is the path relative to ROOT ('nuventa-pos.db', 'backups/x.db').
 */
function setBackend(value) {
  backend = value;
}

function requireBackend() {
  if (!backend) throw new Error('[CORE] fs shim: storage backend not configured');
  return backend;
}

function nameOf(filePath) {
  const normalized = pathPosix.normalize(String(filePath));
  if (normalized === ROOT) return '';
  if (!normalized.startsWith(ROOT + '/')) {
    throw Object.assign(new Error(`EACCES: outside the core storage: ${filePath}`), { code: 'EACCES' });
  }
  return normalized.slice(ROOT.length + 1);
}

function notFound(filePath) {
  return Object.assign(new Error(`ENOENT: no such file or directory, '${filePath}'`), { code: 'ENOENT' });
}

function isDirectoryName(name) {
  if (name === '') return true;
  return requireBackend().list().some((entry) => entry.startsWith(name + '/'));
}

function existsSync(filePath) {
  try {
    const name = nameOf(filePath);
    return requireBackend().has(name) || isDirectoryName(name);
  } catch {
    return false;
  }
}

function readFileSync(target, options) {
  const filePath = typeof target === 'number' ? descriptors.get(target) : target;
  const bytes = requireBackend().read(nameOf(filePath));
  if (!bytes) throw notFound(filePath);
  const buffer = Buffer.from(bytes);
  const encoding = typeof options === 'string' ? options : options && options.encoding;
  return encoding ? buffer.toString(encoding) : buffer;
}

function writeFileSync(target, data, options) {
  const filePath = typeof target === 'number' ? descriptors.get(target) : target;
  if (!filePath) throw Object.assign(new Error('EBADF: bad file descriptor'), { code: 'EBADF' });
  const encoding = typeof options === 'string' ? options : options && options.encoding;
  const bytes = typeof data === 'string' ? Buffer.from(data, encoding || 'utf8') : data;
  requireBackend().write(nameOf(filePath), new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
}

function openSync(filePath, flags = 'r') {
  const name = nameOf(filePath);
  if (String(flags).startsWith('w')) requireBackend().write(name, new Uint8Array(0));
  else if (!requireBackend().has(name)) throw notFound(filePath);
  const fd = nextDescriptor++;
  descriptors.set(fd, filePath);
  return fd;
}

function fsyncSync(fd) {
  if (!descriptors.has(fd)) throw Object.assign(new Error('EBADF: bad file descriptor'), { code: 'EBADF' });
  // Backend writes are flushed before write() returns.
}

function closeSync(fd) {
  descriptors.delete(fd);
}

function copyFileSync(source, destination) {
  const bytes = requireBackend().read(nameOf(source));
  if (!bytes) throw notFound(source);
  requireBackend().write(nameOf(destination), bytes);
}

function renameSync(source, destination) {
  copyFileSync(source, destination);
  requireBackend().remove(nameOf(source));
}

function unlinkSync(filePath) {
  const name = nameOf(filePath);
  if (!requireBackend().has(name)) throw notFound(filePath);
  requireBackend().remove(name);
}

function mkdirSync() {
  // Directories are implicit in the backend's names.
}

function readdirSync(dirPath) {
  const prefix = nameOf(dirPath);
  const start = prefix ? prefix + '/' : '';
  const names = new Set();
  for (const entry of requireBackend().list()) {
    if (entry.startsWith(start)) names.add(entry.slice(start.length).split('/')[0]);
  }
  return [...names];
}

function statSync(filePath) {
  const name = nameOf(filePath);
  const bytes = requireBackend().read(name);
  if (!bytes && !isDirectoryName(name)) throw notFound(filePath);
  return {
    size: bytes ? bytes.length : 0,
    mtimeMs: Date.now(),
    isDirectory: () => !bytes,
    isFile: () => !!bytes,
  };
}

function unavailable(name) {
  return () => { throw new Error(`[CORE] fs.${name} is not available in the mobile core`); };
}

/** In-memory backend (tests, and fallback when OPFS is missing — nothing survives a restart). */
function createMemoryBackend(initial = {}) {
  const files = new Map(Object.entries(initial).map(([k, v]) => [k, new Uint8Array(v)]));
  return {
    has: (name) => files.has(name),
    read: (name) => (files.has(name) ? files.get(name).slice() : null),
    write: (name, bytes) => { files.set(name, new Uint8Array(bytes)); },
    remove: (name) => { files.delete(name); },
    list: () => [...files.keys()],
    files,
  };
}

module.exports = {
  ROOT,
  setBackend,
  createMemoryBackend,
  existsSync, readFileSync, writeFileSync, openSync, fsyncSync, closeSync,
  copyFileSync, renameSync, unlinkSync, mkdirSync, readdirSync, statSync,
  createReadStream: unavailable('createReadStream'),
  promises: {},
};
