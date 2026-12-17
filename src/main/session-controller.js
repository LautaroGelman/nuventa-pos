// ============================================================
// Nuventa POS — Session controller (shared offline core)
// What drives the offline core around the local API: capturing the
// web login token (with the tenant anchor), restoring the cached
// session, the active branch, the 30 s online check and the sync
// service. Moved out of index.js so the mobile app's Web Worker can
// run the same logic; index.js keeps windows, dialogs, IPC and the
// updater. No Electron APIs in this file.
// ============================================================

const EventEmitter = require('events');
const { getDb } = require('./database');
const { apiClient } = require('./api-client');
const { authService } = require('./auth-service');
const { SyncService } = require('./sync-service');
const { loginEvents, setTiendanubeSaleSync } = require('./local-server');
const { encryptToken, decryptToken } = require('./token-crypto');

// Events: 'sync-status' (status), 'sync-complete' (results).
const sessionEvents = new EventEmitter();

let syncService = null;
let isOffline = false;
let onlineCheckTimer = null;
let getBackendUrl = () => apiClient.baseUrl;

/** Host hooks. getBackendUrl: current cloud URL (Electron reads it from config-store). */
function configureSession(options = {}) {
  if (typeof options.getBackendUrl === 'function') getBackendUrl = options.getBackendUrl;
}

// ── Helpers ──────────────────────────────────────────────

function parseJwt(token) {
  try {
    const base64 = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(Buffer.from(base64, 'base64').toString('utf-8'));
  } catch { return null; }
}

function normalizePositiveId(value) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function persistedBranchForClient(clientId) {
  const normalizedClientId = normalizePositiveId(clientId);
  if (!normalizedClientId) return null;
  try {
    const db = getDb();
    const storedClient = normalizePositiveId(db.get("SELECT value FROM app_config WHERE key = 'client_id'")?.value);
    const storedBranch = normalizePositiveId(db.get("SELECT value FROM app_config WHERE key = 'sucursal_id'")?.value);
    return storedClient === normalizedClientId ? storedBranch : null;
  } catch {
    return null;
  }
}

async function applyActiveBranch(value) {
  const sucursalId = normalizePositiveId(value);
  const clientId = normalizePositiveId(apiClient.clientId);
  if (!apiClient.token || !clientId) {
    return { success: false, error: 'No hay una sesión autenticada.' };
  }

  apiClient.setActiveBranch(sucursalId);
  const db = getDb();
  db.run("INSERT OR REPLACE INTO app_config (key, value) VALUES ('sucursal_id', ?)", [String(sucursalId || '')]);

  const jwt = parseJwt(apiClient.token);
  if (jwt?.sub) {
    db.run('UPDATE users SET sucursal_id = ? WHERE lower(email) = lower(?) AND client_id = ?',
      [sucursalId, jwt.sub, clientId]);
  }
  db.save();

  if (!sucursalId) {
    console.log('[AUTH] Sucursal activa pendiente de selección');
    return { success: true, sucursalId: null };
  }

  console.log(`[AUTH] Sucursal activa actualizada: ${sucursalId}`);
  if (syncService) await syncService.refreshCatalog();
  return { success: true, sucursalId };
}

function getCachedToken() {
  try {
    const db = getDb();
    const result = db.get("SELECT value FROM app_config WHERE key = 'auth_token'");
    if (!result?.value) return null;

    const token = decryptToken(result.value);
    if (!token) return null;

    // Even if the JWT is expired, we still inject it so the frontend
    // can operate locally (the local server validates via SQLite, not
    // the JWT signature).  The sync service will detect the expired
    // token and attempt a refresh when connectivity returns.
    // Only a truly missing or corrupt token should return null.
    const jwt = parseJwt(token);
    if (jwt?.exp && jwt.exp * 1000 < Date.now()) {
      console.log('[TOKEN] Cached token expired — injecting anyway for offline use');
    }

    return token;
  } catch { return null; }
}

/** Wipes the cached auth token from SQLite and resets in-memory state.
 *  Called on every logout path so the preload never re-injects a stale token. */
function clearLocalToken() {
  try {
    const db = getDb();
    db.run("DELETE FROM app_config WHERE key = 'auth_token'");
    db.run("DELETE FROM app_config WHERE key = 'roles'"); // R4-#37: no dejar roles stale para el próximo login (se conserva client_id como ancla de tenant, #35)
    // Also clear last_token in users table so offline-login won't pick it up
    db.run("UPDATE users SET last_token = NULL");
    db.save();
  } catch { /* db may not be ready on very first run */ }
  authService.logout();
  if (syncService) syncService.stop();
}

// ── Online check ─────────────────────────────────────────

async function checkOnlineStatus() {
  try {
    const backendUrl = getBackendUrl();

    // Si hay una sesión iniciada, este chequeo de 30 segundos también funciona como heartbeat
    // autenticado. Va directo a la nube mediante apiClient (no pasa por el servidor local), por lo
    // que puede detectar una sesión reemplazada aunque la pantalla sólo esté leyendo desde SQLite.
    if (apiClient.token) {
      apiClient.setBaseUrl(backendUrl);
      const online = await apiClient.isOnline();
      isOffline = !online;
      return online;
    }

    // Sin token sólo comprobamos conectividad; un 401 en este caso significa que el servidor está vivo.
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(`${backendUrl}/api/auth/session-status`, {
      method: 'GET',
      signal: controller.signal,
    });
    clearTimeout(timeout);
    isOffline = !res.ok && res.status >= 500;
    if (res.ok) isOffline = false;
  } catch {
    isOffline = true;
  }
  return !isOffline;
}

function startOnlineCheck() {
  if (onlineCheckTimer) return;
  // La comprobación autenticada no depende del sync ni de que la UI haga una petición remota.
  onlineCheckTimer = setInterval(checkOnlineStatus, 30000);
}

function stopOnlineCheck() {
  if (onlineCheckTimer) { clearInterval(onlineCheckTimer); onlineCheckTimer = null; }
}

// ── Token capture ────────────────────────────────────────

async function handleTokenCaptured(token) {
  // Offline password validation already established both identity stores. It must
  // never extend the remote authorization grace period or overwrite the cloud JWT.
  const offlineUser = authService.getCurrentUser();
  if (offlineUser?.offlineMode && offlineUser.token === token) {
    if (syncService) syncService.start();
    return;
  }
  const jwt = parseJwt(token);
  if (!jwt) {
    console.warn('[TOKEN] Failed to parse JWT');
    return;
  }

  // A06: el POS no puede verificar la firma HS256 (no tiene la clave), así que NO confía en los
  // claims de un token cualquiera para definir el tenant de las escrituras locales. Anclamos el
  // clientId al del primer login establecido; un token con clientId DISTINTO (forjado en
  // sessionStorage) se RECHAZA y no se persiste — evita contaminar la DB local con otro tenant.
  try {
    const dbAnchor = getDb();
    const anchorRow = dbAnchor.get("SELECT value FROM app_config WHERE key = 'client_id'");
    const anchorClient = anchorRow && anchorRow.value ? String(anchorRow.value) : null;
    if (anchorClient && String(jwt.clientId || '') !== anchorClient) {
      console.warn(`[TOKEN] RECHAZADO: clientId del token (${jwt.clientId}) difiere del ancla (${anchorClient}). Token posiblemente manipulado.`);
      return;
    }
  } catch { /* db not ready — first run */ }

  const activeBranchId = normalizePositiveId(jwt.sucursalId) || persistedBranchForClient(jwt.clientId);
  console.log(`[TOKEN] User: ${jwt.sub}, Client: ${jwt.clientId}, Sucursal: ${activeBranchId || 'pendiente'}`);

  // Configure API client for sync service
  apiClient.setAuth({
    token,
    clientId: jwt.clientId,
    sucursalId: activeBranchId,
    employeeId: jwt.employeeId,
  });

  // Save to local DB
  try {
    const db = getDb();
    const now = new Date().toISOString();

    // app_config (used by local-server and sync-service)
    const set = (k, v) => db.run(
      'INSERT OR REPLACE INTO app_config (key, value) VALUES (?, ?)', [k, v]
    );
    set('auth_token', encryptToken(token));
    set('client_id', String(jwt.clientId || ''));
    set('sucursal_id', String(activeBranchId || ''));
    set('employee_id', String(jwt.employeeId || ''));
    // R4-#37: persistir TAMBIÉN los roles del JWT actual. Antes el login web NO escribía 'roles', así
    // que el local-server leía un valor stale de un usuario anterior (un CAJERO podía heredar
    // isAdminOrOwner de un PROPIETARIO logueado antes en el equipo → ruteo/proxy admin indebido).
    set('roles', JSON.stringify(jwt.roles || jwt.authorities || []));
    set('last_online_at', now);

    // Minimal user record (no password — web-login flow)
    db.run(`
      INSERT INTO users (email, pw_hash, pw_salt, client_id, sucursal_id,
        employee_id, employee_name, client_name, last_token, last_login_at, last_online_at)
      VALUES (?1, '', '', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
      ON CONFLICT(email) DO UPDATE SET
        client_id = ?2, sucursal_id = ?3, employee_id = ?4,
        employee_name = ?5, client_name = ?6,
        last_token = ?7, last_login_at = ?8, last_online_at = ?9
    `, [
      jwt.sub || '', jwt.clientId || null, activeBranchId,
      jwt.employeeId || null, jwt.employeeName || '', jwt.clientName || '',
      encryptToken(token), now, now,
    ]);

    db.save();
    console.log('[TOKEN] User info saved locally');
  } catch (err) {
    console.error('[TOKEN] Error saving user info:', err.message);
  }

  // Start sync service — only when online (skip if this is an offline-login token)
  if (syncService && !syncService._timer && !isOffline) {
    syncService.start();
  }

  // Download branch data on first login for this branch
  try {
    if (activeBranchId) {
      const db = getDb();
      const branchStatus = db.get(
        'SELECT * FROM branch_data_status WHERE sucursal_id = ?',
        [activeBranchId]
      );
      if (!branchStatus || !branchStatus.full_sync_completed) {
        console.log('[TOKEN] First login for this branch — downloading data...');
        await authService._downloadBranchData(
          activeBranchId, jwt.clientId,
          (status) => console.log(`[SYNC] ${status.message}`)
        );
        db.run(`
          INSERT INTO branch_data_status (sucursal_id, client_id, full_sync_completed)
          VALUES (?, ?, 1)
          ON CONFLICT(sucursal_id) DO UPDATE SET client_id = ?, full_sync_completed = 1
        `, [activeBranchId, jwt.clientId, jwt.clientId]);
        db.save();
        console.log('[TOKEN] Branch data downloaded');
      }
    }
  } catch (err) {
    console.error('[TOKEN] Branch data download error:', err.message);
  }
}

function handleTokenCleared() {
  authService.logout();
  if (syncService) syncService.stop();
}

// ── Startup ──────────────────────────────────────────────

/** Restores the cached cloud session into apiClient (the process may have restarted). */
function restoreCachedAuth() {
  try {
    const db = getDb();
    const token = db.get("SELECT value FROM app_config WHERE key = 'auth_token'");
    const clientId = db.get("SELECT value FROM app_config WHERE key = 'client_id'");
    const sucursalId = db.get("SELECT value FROM app_config WHERE key = 'sucursal_id'");
    const employeeId = db.get("SELECT value FROM app_config WHERE key = 'employee_id'");

    if (token?.value && clientId?.value) {
      apiClient.setAuth({
        token: decryptToken(token.value),
        clientId: Number(clientId.value),
        sucursalId: normalizePositiveId(sucursalId?.value),
        employeeId: normalizePositiveId(employeeId?.value),
      });
    }
  } catch { /* ignore */ }
}

/** Creates the sync service and wires it to the local API events. Call once. */
function createSyncService() {
  syncService = new SyncService();
  setTiendanubeSaleSync(() => syncService.flushForTiendanubeSale());
  syncService.on('sync-status', (status) => {
    isOffline = !status.online;
    sessionEvents.emit('sync-status', status);
  });
  syncService.on('sync-complete', (results) => {
    sessionEvents.emit('sync-complete', results);
  });
  syncService.on('products-updated', () => { console.log('[MAIN] Products updated from sync'); });
  loginEvents.on('local-mutation', () => {
    if (syncService) syncService.notifyLocalMutation();
  });
  loginEvents.on('cash-session-closed', () => {
    if (syncService) void syncService.forceSync({ urgent: true });
  });
  return syncService;
}

module.exports = {
  sessionEvents,
  configureSession,
  parseJwt,
  normalizePositiveId,
  applyActiveBranch,
  getCachedToken,
  clearLocalToken,
  checkOnlineStatus,
  startOnlineCheck,
  stopOnlineCheck,
  handleTokenCaptured,
  handleTokenCleared,
  restoreCachedAuth,
  createSyncService,
  getSyncService: () => syncService,
  isOffline: () => isOffline,
};
