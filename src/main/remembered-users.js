// ============================================================
// Nuventa POS — Remembered users (login cards + PIN)
// The cloud hands this PC a credential {credentialId, secret} per employee. The secret is
// kept here encrypted (safeStorage) and never reaches the renderer: the web login only
// sends credentialId (+ PIN) and this module adds the secret before talking to the cloud.
// Offline, a card works with a local PBKDF2 copy of the PIN written after the first
// online use on this PC, inside the same 7-day window as the password login.
// ============================================================
const crypto = require('crypto');
const { getDb } = require('./database');
const { apiClient } = require('./api-client');
const { encryptToken, decryptToken } = require('./token-crypto');
const { authService, hashPassword, verifyPassword, generateSalt } = require('./auth-service');

const DEVICE_ID_KEY = 'pos_device_id';
const DEVICE_HEADER = 'X-Nuventa-Device-Id';
const ADMIN_ROLES = new Set(['PROPIETARIO', 'ADMINISTRADOR']);

/** Stable per-install id; the cloud binds each remembered credential to it. */
function deviceId() {
  const db = getDb();
  const existing = db.get('SELECT value FROM app_config WHERE key = ?', [DEVICE_ID_KEY])?.value;
  if (existing) return existing;
  const id = `pos-${crypto.randomUUID()}`;
  db.run('INSERT OR REPLACE INTO app_config (key, value) VALUES (?, ?)', [DEVICE_ID_KEY, id]);
  db.save();
  return id;
}

async function cloud(method, path, body, { token, timeoutMs = 15000 } = {}) {
  const headers = { ...apiClient._headers(), [DEVICE_HEADER]: deviceId() };
  if (token) headers.Authorization = `Bearer ${token}`;
  else delete headers.Authorization;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${apiClient.baseUrl}${path}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: controller.signal,
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { message: text }; }
    return { status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

const isNetworkError = (err) => !err?.status
  && (err?.name === 'AbortError' || err?.name === 'TypeError' || /net::ERR_|fetch failed|ECONN|ENOTFOUND/.test(err?.message || ''));

function rowToCard(row) {
  return {
    credentialId: row.credential_id,
    employeeId: row.employee_id,
    employeeName: row.employee_name || row.email,
    email: row.email,
    role: row.role,
    clientId: row.client_id,
    clientName: row.client_name || '',
    sucursalName: row.sucursal_name || null,
    hasPin: !!row.has_pin,
    pinRequired: !!row.pin_required,
    lastUsedAt: row.last_used_at ? Date.parse(row.last_used_at) : undefined,
  };
}

function getRow(credentialId) {
  return getDb().get('SELECT * FROM remembered_users WHERE credential_id = ?', [credentialId]);
}

function list() {
  // Cards belong to the business this PC is anchored to (see handleTokenCaptured in index.js).
  const db = getDb();
  const anchoredClient = Number(db.get("SELECT value FROM app_config WHERE key = 'client_id'")?.value) || null;
  return db.all('SELECT * FROM remembered_users ORDER BY last_used_at DESC, employee_name')
    .filter((row) => !anchoredClient || Number(row.client_id) === anchoredClient)
    .map(rowToCard);
}

function saveCard(card, secret) {
  const db = getDb();
  // One card per employee on this PC.
  db.run('DELETE FROM remembered_users WHERE employee_id = ? AND credential_id <> ?', [card.employeeId, card.credentialId]);
  db.run(`INSERT INTO remembered_users (credential_id, employee_id, email, employee_name, role, client_id,
      client_name, sucursal_name, has_pin, pin_required, secret_enc, last_used_at)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
    ON CONFLICT(credential_id) DO UPDATE SET employee_name = ?4, role = ?5, client_name = ?7,
      sucursal_name = ?8, has_pin = ?9, pin_required = ?10`, [
    card.credentialId, card.employeeId, card.email, card.employeeName, card.role, card.clientId,
    card.clientName || '', card.sucursalName || null, card.hasPin ? 1 : 0, card.pinRequired ? 1 : 0,
    secret === undefined ? '' : encryptToken(secret), new Date().toISOString(),
  ]);
  db.save();
}

function remove(credentialId) {
  const db = getDb();
  db.run('DELETE FROM remembered_users WHERE credential_id = ?', [credentialId]);
  db.save();
}

/** Remember the employee whose cloud session is active on this PC. */
async function remember(sessionToken) {
  if (!sessionToken || require('./offline-session').isOfflineSession(sessionToken)) {
    return { status: 503, data: { message: 'Para recordar el usuario en este equipo necesitás conexión.', offline: true } };
  }
  const { status, data } = await cloud('POST', '/api/auth/remembered-logins', { platform: 'POS' }, { token: sessionToken });
  if (status !== 200 || !data?.secret || !encryptToken(data.secret)) {
    return { status: status === 200 ? 500 : status, data: data || { message: 'No se pudo recordar el usuario.' } };
  }
  const { secret, ...card } = data;
  saveCard(card, secret);
  return { status: 200, data: rowToCard(getRow(card.credentialId)) };
}

/** Ask the cloud which cards are still valid; prune the rest. Offline → local list. */
async function refresh() {
  const rows = getDb().all('SELECT * FROM remembered_users');
  const refs = rows.map((r) => ({ credentialId: r.credential_id, secret: decryptToken(r.secret_enc) }))
    .filter((r) => r.secret);
  if (refs.length === 0) return list();
  let response;
  try {
    response = await cloud('POST', '/api/auth/remembered-logins/status', { credentials: refs }, { timeoutMs: 8000 });
  } catch (err) {
    return list();
  }
  if (response.status !== 200 || !Array.isArray(response.data)) return list();
  for (const item of response.data) {
    const row = getRow(item.credentialId);
    if (!row) continue;
    if (item.valid === false) { remove(item.credentialId); continue; }
    saveCard({ ...item, credentialId: row.credential_id }, undefined);
    // PIN removed or reset by the owner → the local copy no longer applies.
    if (!item.hasPin && row.pin_hash) {
      getDb().run('UPDATE remembered_users SET pin_hash = NULL, pin_salt = NULL WHERE credential_id = ?', [row.credential_id]);
    }
  }
  getDb().save();
  return list();
}

async function forget(credentialId, localOnly) {
  const row = getRow(credentialId);
  if (!row) return;
  remove(credentialId);
  if (localOnly) return;
  const secret = decryptToken(row.secret_enc);
  if (secret) await cloud('POST', '/api/auth/remembered-logins/forget', { credentialId, secret }).catch(() => undefined);
}

async function storeLocalPin(credentialId, pin) {
  const salt = generateSalt();
  const pinHash = await hashPassword(pin, salt);
  getDb().run('UPDATE remembered_users SET pin_hash = ?, pin_salt = ?, last_used_at = ? WHERE credential_id = ?',
    [pinHash, salt, new Date().toISOString(), credentialId]);
  getDb().save();
}

/**
 * Card + PIN → session. Returns { status, data } shaped like the cloud response so the web
 * login handles both the same way; on success also returns `session` for login-success.
 */
async function quickLogin({ credentialId, pin, legalNotice, forceLogout, onStatus }) {
  const row = getRow(credentialId);
  if (!row) {
    return { status: 401, data: { code: 'REMEMBERED_INVALID', message: 'Este usuario ya no está recordado en este equipo. Entrá con tu mail y contraseña.' } };
  }
  const secret = decryptToken(row.secret_enc);
  if (!secret) {
    remove(credentialId);
    return { status: 401, data: { code: 'REMEMBERED_INVALID', message: 'No se pudo leer la credencial guardada. Entrá con tu mail y contraseña.' } };
  }

  let response;
  try {
    response = await cloud('POST', `/api/auth/quick-login?forceLogout=${!!forceLogout}`, {
      credentialId, secret, pin: pin || undefined, ...legalNotice,
    });
  } catch (err) {
    if (!isNetworkError(err)) throw err;
    return offlineQuickLogin(row, pin);
  }

  const { status, data } = response;
  if (status === 200 && data?.token) {
    if (pin) await storeLocalPin(credentialId, pin);
    else getDb().run('UPDATE remembered_users SET last_used_at = ? WHERE credential_id = ?', [new Date().toISOString(), credentialId]);
    const session = await authService.completeQuickLogin(row.email, data, onStatus);
    return { status: 200, data, session };
  }
  if (data?.code === 'REMEMBERED_INVALID') remove(credentialId);
  return { status, data };
}

async function offlineQuickLogin(row, pin) {
  const needsPin = !!row.has_pin || !!row.pin_required || ADMIN_ROLES.has(String(row.role).toUpperCase());
  if (needsPin && !row.pin_hash) {
    return { status: 503, data: { offline: true, message: 'Sin conexión. La primera vez que usás tu PIN en este equipo necesitás estar conectado.' } };
  }
  if (needsPin && !pin) {
    return { status: 401, data: { code: 'PIN_REQUIRED', message: 'Ingresá tu PIN.' } };
  }
  const result = await authService.offlineQuickLogin(row.email, async () => !needsPin || await verifyPassword(pin, row.pin_salt, row.pin_hash));
  if (!result.success) {
    if (result.invalidCredential) return { status: 401, data: { code: 'PIN_INVALID', message: 'PIN incorrecto.' } };
    return { status: result.subscriptionBlocked ? 403 : 503, data: { offline: true, message: result.error } };
  }
  getDb().run('UPDATE remembered_users SET last_used_at = ? WHERE credential_id = ?', [new Date().toISOString(), row.credential_id]);
  getDb().save();
  return { status: 200, data: { ...sessionDto(result.user), offlineMode: true }, session: result };
}

function sessionDto(u) {
  return {
    token: u.token,
    clientId: u.clientId,
    sucursalId: u.sucursalId,
    employeeId: u.employeeId,
    employeeName: u.employeeName || '',
    clientName: u.clientName || '',
    roles: u.roles || [],
    subscriptionStatus: u.subscriptionStatus || 'ACTIVE',
  };
}

module.exports = { list, refresh, remember, forget, quickLogin, deviceId, sessionDto };
