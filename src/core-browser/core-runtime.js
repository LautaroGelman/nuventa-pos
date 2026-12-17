// ============================================================
// Nuventa offline core — mobile runtime
// Runs the same offline core as the desktop POS (src/main) inside the
// mobile app's Web Worker: same handlers, SQLite, sync and session
// logic; only the platform (storage, keychain, headers) changes.
// Bundled by scripts/build-core-browser.js. See docs/architecture.md §10.
// ============================================================

const { EventEmitter } = require('events');
const { gcm } = require('@noble/ciphers/aes.js');
const fsShim = require('fs');
const { configurePlatform } = require('../main/platform');

// Process-wide: the core keeps module-level state (one database, one session).
let started = false;

/**
 * Keychain stand-in with the Electron safeStorage shape. The 32-byte master key lives in the
 * app's secure storage (Android Keystore / iOS Keychain) and is handed to the worker at start.
 */
function createSecretStorage(masterKey) {
  const key = masterKey ? new Uint8Array(masterKey) : null;
  return {
    isEncryptionAvailable: () => !!key && key.length === 32,
    encryptString(value) {
      const iv = new Uint8Array(12);
      globalThis.crypto.getRandomValues(iv);
      const sealed = gcm(key, iv).encrypt(Buffer.from(String(value), 'utf8'));
      return Buffer.concat([Buffer.from(iv), Buffer.from(sealed)]);
    },
    decryptString(buffer) {
      const bytes = new Uint8Array(buffer);
      return Buffer.from(gcm(key, bytes.subarray(0, 12)).decrypt(bytes.subarray(12))).toString('utf8');
    },
  };
}

/** Minimal Node-shaped request for dispatchApiRequest (headers lower-cased, body as events). */
function createRequest({ method, url, headers = {}, body }) {
  const req = new EventEmitter();
  req.method = String(method || 'GET').toUpperCase();
  req.url = url;
  req.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  req.destroyed = false;
  req.destroy = () => { req.destroyed = true; };
  const bytes = body == null ? null
    : typeof body === 'string' ? Buffer.from(body, 'utf8')
      : Buffer.from(body instanceof ArrayBuffer ? new Uint8Array(body) : body);
  // Emit after the handler subscribes, like a socket would.
  setTimeout(() => {
    if (req.destroyed) return;
    if (bytes && bytes.length) req.emit('data', bytes);
    req.emit('end');
  }, 0);
  return req;
}

function createResponse() {
  const chunks = [];
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  const res = {
    statusCode: 200,
    headers: {},
    headersSent: false,
    ended: false,
    writeHead(status, headers = {}) {
      this.statusCode = status;
      for (const [k, v] of Object.entries(headers)) this.headers[k.toLowerCase()] = String(v);
      this.headersSent = true;
      return this;
    },
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = String(value); },
    getHeader(name) { return this.headers[String(name).toLowerCase()]; },
    write(chunk) { if (chunk != null) chunks.push(Buffer.from(chunk)); return true; },
    end(chunk) {
      if (chunk != null && chunk !== '') chunks.push(Buffer.from(chunk));
      this.headersSent = true;
      this.ended = true;
      resolveDone();
    },
  };
  return { res, done, body: () => Buffer.concat(chunks) };
}

/**
 * Starts the core. Options:
 *   storage        fs backend (see shims/fs.js); OPFS in the worker, memory in tests
 *   masterKey      32 bytes from the app's secure storage (encrypts the DB key and the token)
 *   apiBaseUrl     cloud API origin, e.g. https://api.nuventa.com.ar
 *   sqlWasmUrl     URL of sql-wasm.wasm (a file path when the bundle runs in Node)
 *   appInfo        { version, platform, contractVersion } → X-Nuventa-App-* headers
 *   onEvent(name, payload)  sync-status, sync-complete, login-status, session-revoked
 *   onlineCheck    false to skip the 30 s heartbeat (tests)
 *   exposeInternals  true only in tests: adds { internals: { db, apiClient } }
 */
async function startCore(options) {
  if (started) throw new Error('[CORE] The offline core is already running in this worker.');
  // Without the app's key the DB key and the token cannot be sealed: database.js would run memory-only
  // and lose every sale on restart. Refuse to start instead.
  if (!options.masterKey || options.masterKey.length !== 32) {
    throw new Error('[CORE] masterKey must be 32 bytes from the app secure storage.');
  }
  started = true;
  const emit = typeof options.onEvent === 'function' ? options.onEvent : () => {};

  fsShim.setBackend(options.storage);
  configurePlatform({
    name: 'mobile',
    userDataPath: () => fsShim.ROOT,
    secretStorage: () => createSecretStorage(options.masterKey),
    sqlWasmPath: () => options.sqlWasmUrl,
    sessionConflictPolicy: 'ask',
    clientHeaders: () => ({
      'X-Nuventa-App-Version': String(options.appInfo?.version || '0.0.0'),
      'X-Nuventa-App-Platform': String(options.appInfo?.platform || 'unknown'),
      'X-Nuventa-App-Contract': String(options.appInfo?.contractVersion || 0),
    }),
  });

  // Core modules read the platform lazily; requiring them after configuring keeps it obvious.
  const database = require('../main/database');
  const { apiClient } = require('../main/api-client');
  const { dispatchApiRequest, loginEvents } = require('../main/local-server');
  const session = require('../main/session-controller');

  apiClient.setBaseUrl(options.apiBaseUrl);
  session.configureSession({ getBackendUrl: () => options.apiBaseUrl });

  await database.initDatabase();
  session.restoreCachedAuth();
  const syncService = session.createSyncService();
  let revocationInProgress = false;

  session.sessionEvents.on('sync-status', (status) => emit('sync-status', status));
  session.sessionEvents.on('sync-complete', (results) => emit('sync-complete', results));
  loginEvents.on('login-status', (status) => emit('login-status', status));
  loginEvents.on('login-success', (result) => {
    revocationInProgress = false;
    if (!syncService._timer && !result.isOffline) syncService.start();
  });
  // R7-#16 (same as index.js): the cloud revoked the session → drop it and tell the page.
  loginEvents.on('session-revoked', (info) => {
    if (revocationInProgress) return;
    revocationInProgress = true;
    session.clearLocalToken();
    emit('session-revoked', { reason: info?.reason || null });
  });

  const onlineCheck = options.onlineCheck !== false;
  if (onlineCheck) {
    await session.checkOnlineStatus();
    session.startOnlineCheck();
  }
  if (apiClient.token) syncService.start();

  const internals = options.exposeInternals ? { db: () => database.getDb(), apiClient } : undefined;

  return {
    internals,

    /** One /api/* request from the web front. Returns { status, headers, body: Uint8Array }. */
    async request(request) {
      const req = createRequest(request);
      const { res, done, body } = createResponse();
      try {
        await dispatchApiRequest(req, res);
      } catch (err) {
        console.error('[CORE] Request failed:', err);
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Error interno del núcleo sin conexión.' }));
      }
      if (!res.ended) await done;
      const bytes = body();
      return { status: res.statusCode, headers: res.headers, body: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) };
    },

    /**
     * The web front stored (token) or removed (null) its session token. Logout wipes the token from
     * the DB too (desktop only stops the session, its token dies when the app closes; on the phone it
     * is kept across restarts, so a logged-out session must not come back on the next start).
     */
    async setToken(token) {
      if (token) {
        revocationInProgress = false;
        await session.handleTokenCaptured(token);
      } else {
        session.clearLocalToken();
      }
    },

    /** The app went to the background: stop timers and make sure everything is on disk. */
    pause() {
      syncService.stop();
      session.stopOnlineCheck();
      database.getDb().save();
    },

    /** The app is back in the foreground. */
    async resume() {
      if (onlineCheck) {
        await session.checkOnlineStatus();
        session.startOnlineCheck();
      }
      if (apiClient.token) syncService.start();
    },

    setActiveBranch: (sucursalId) => session.applyActiveBranch(sucursalId),

    async forceSync() {
      await syncService.forceSync();
      return { success: true };
    },

    syncStatus: () => syncService.getStatus(),

    isOffline: () => session.isOffline(),

    /** Flush and close (tests, or before the worker is terminated on purpose). */
    async close() {
      syncService.stop();
      session.stopOnlineCheck();
      await syncService.drain?.(3000);
      database.closeDatabase();
    },
  };
}

module.exports = { startCore, createMemoryBackend: fsShim.createMemoryBackend };
