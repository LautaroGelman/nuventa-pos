// ============================================================
// Nuventa offline core — Web Worker entry (mobile app)
// Storage: OPFS with synchronous access handles (worker-only API).
// Message protocol with the page (the app's bootstrap script):
//
//   page → worker  { type: 'start', options }                       → { type: 'started' } | { type: 'start-failed', error }
//   page → worker  { type: 'request', id, request }                 → { type: 'response', id, response }
//   page → worker  { type: 'call', id, method, args }               → { type: 'result', id, value } | { type: 'error', id, error }
//   worker → page  { type: 'event', name, payload }                 (sync-status, sync-complete, login-status, session-revoked)
//
// `options`: { masterKey: ArrayBuffer(32), apiBaseUrl, sqlWasmUrl (…/sql-wasm.wasm), appInfo }.
// `request`: { method, url, headers, body: ArrayBuffer|string|null }.
// `response`: { status, headers, body: ArrayBuffer } (transferred).
// Calls: setToken, pause, resume, setActiveBranch, forceSync, syncStatus, isOffline.
// ============================================================

const { startCore } = require('./core-runtime');
const fsShim = require('fs');

// Files database.js persists; each one gets a sync access handle opened once at start
// (opening one is async, every read/write afterwards is synchronous).
const PERSISTED_FILES = ['nuventa-pos.db', 'nuventa-pos.db.tmp', 'nuventa-pos.db.bak', 'nuventa-pos.dbkey'];
const OPFS_DIRECTORY = 'nuventa-core';

async function createOpfsBackend() {
  const root = await navigator.storage.getDirectory();
  const directory = await root.getDirectoryHandle(OPFS_DIRECTORY, { create: true });
  const handles = new Map();
  for (const name of PERSISTED_FILES) {
    const file = await directory.getFileHandle(name, { create: true });
    handles.set(name, await file.createSyncAccessHandle());
  }
  // Anything else database.js writes (an unreadable DB set aside, update backups) stays in memory.
  const memory = fsShim.createMemoryBackend();

  // An empty file means "does not exist": these files are never legitimately empty.
  const read = (handle) => {
    const size = handle.getSize();
    if (size === 0) return null;
    const bytes = new Uint8Array(size);
    handle.read(bytes, { at: 0 });
    return bytes;
  };

  return {
    has: (name) => (handles.has(name) ? handles.get(name).getSize() > 0 : memory.has(name)),
    read: (name) => (handles.has(name) ? read(handles.get(name)) : memory.read(name)),
    write(name, bytes) {
      const handle = handles.get(name);
      if (!handle) {
        console.warn(`[CORE] ${name} is kept in memory only (not a persisted core file)`);
        return memory.write(name, bytes);
      }
      handle.truncate(0);
      if (bytes.length) handle.write(bytes, { at: 0 });
      handle.flush();
    },
    remove(name) {
      const handle = handles.get(name);
      if (!handle) return memory.remove(name);
      handle.truncate(0);
      handle.flush();
    },
    list: () => [...PERSISTED_FILES.filter((name) => handles.get(name).getSize() > 0), ...memory.list()],
  };
}

let core = null;
let starting = null;

function post(message, transfer) {
  self.postMessage(message, transfer || []);
}

function errorMessage(err) {
  return err && err.message ? err.message : String(err);
}

async function start(options) {
  const storage = await createOpfsBackend();
  core = await startCore({
    ...options,
    storage,
    masterKey: options.masterKey ? new Uint8Array(options.masterKey) : null,
    onEvent: (name, payload) => post({ type: 'event', name, payload }),
  });
}

// Exported for the OPFS test harness (test/core-browser-opfs.js).
module.exports = { createOpfsBackend, PERSISTED_FILES, OPFS_DIRECTORY };

const CALLS = new Set(['setToken', 'pause', 'resume', 'setActiveBranch', 'forceSync', 'syncStatus', 'isOffline']);

self.onmessage = async (event) => {
  const message = event.data || {};
  if (message.type === 'start') {
    if (!starting) starting = start(message.options || {});
    try {
      await starting;
      post({ type: 'started' });
    } catch (err) {
      console.error('[CORE] Start failed:', err);
      post({ type: 'start-failed', error: errorMessage(err) });
    }
    return;
  }

  if (!core) {
    if (starting) await starting.catch(() => {});
    if (!core) {
      post({ type: message.type === 'request' ? 'response' : 'error', id: message.id,
        error: 'El núcleo sin conexión no arrancó.',
        response: { status: 503, headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode(JSON.stringify({ error: 'El núcleo sin conexión no arrancó.', offline: true })).buffer } });
      return;
    }
  }

  if (message.type === 'request') {
    const response = await core.request(message.request);
    const body = response.body.buffer.slice(response.body.byteOffset, response.body.byteOffset + response.body.byteLength);
    post({ type: 'response', id: message.id, response: { status: response.status, headers: response.headers, body } }, [body]);
    return;
  }

  if (message.type === 'call') {
    if (!CALLS.has(message.method)) {
      post({ type: 'error', id: message.id, error: `Método desconocido: ${message.method}` });
      return;
    }
    try {
      const value = await core[message.method](...(message.args || []));
      post({ type: 'result', id: message.id, value: value === undefined ? null : value });
    } catch (err) {
      post({ type: 'error', id: message.id, error: errorMessage(err) });
    }
  }
};
