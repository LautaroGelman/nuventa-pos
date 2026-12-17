// ============================================================
// Nuventa POS — Offline core platform
// The few things the offline core (database, token, cloud client)
// needs from the system it runs on. Defaults to Electron, exactly
// as before; the mobile app calls configurePlatform() from its Web
// Worker before opening the database (docs/architecture.md, "Shared core").
// ============================================================

const path = require('path');

// Electron is required lazily: outside Electron (node --test) `require('electron')`
// returns the binary path and has no app/safeStorage, same as when each module
// required it on its own.
function electron() {
  return require('electron');
}

const electronPlatform = {
  name: 'electron',

  /** User data folder (database, database key, image cache). */
  userDataPath() {
    return electron().app.getPath('userData');
  },

  /**
   * OS-level encryption (DPAPI on Windows). Same interface as Electron
   * safeStorage: isEncryptionAvailable(), encryptString(s) → Buffer,
   * decryptString(Buffer) → string.
   */
  secretStorage() {
    return electron().safeStorage;
  },

  /** Location of the sql.js wasm binary. */
  sqlWasmPath() {
    return path.join(__dirname, '..', '..', 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm');
  },

  /**
   * Cloud 409 "active session on another device" at login: 'force' closes the other
   * session without asking (desktop, CLAUDE.md §7.4); 'ask' returns it to the web login.
   */
  sessionConflictPolicy: 'force',

  /** Headers that identify this client to the cloud. */
  clientHeaders() {
    return {
      'X-Nuventa-POS-Version': require('../../package.json').version,
      'X-Nuventa-POS-Contract': String(require('../../pos-contract.json').contractVersion),
    };
  },
};

let current = electronPlatform;

/** Replaces the platform (mobile app). Keys not given keep the Electron behavior. */
function configurePlatform(overrides) {
  current = { ...electronPlatform, ...overrides };
}

function getPlatform() {
  return current;
}

module.exports = { configurePlatform, getPlatform };
