'use strict';

// The session controller runs outside Electron through platform.js: this is the
// same path the mobile app's Web Worker uses (plain JS, injected platform).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { configurePlatform } = require('../src/main/platform');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'nuventa-session-controller-'));
// Reversible stand-in for the OS keychain (DPAPI in Electron, Keystore/Keychain on mobile).
configurePlatform({
  userDataPath: () => userData,
  secretStorage: () => ({
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(`sealed:${value}`, 'utf8'),
    decryptString: (buffer) => buffer.toString('utf8').replace(/^sealed:/, ''),
  }),
});

const database = require('../src/main/database');
const { apiClient } = require('../src/main/api-client');
const session = require('../src/main/session-controller');

function jwt(claims) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'HS256' })}.${part(claims)}.signature`;
}

const config = (key) => database.getDb().get('SELECT value FROM app_config WHERE key = ?', [key])?.value;

test.before(async () => {
  await database.initDatabase();
  // Branch already downloaded: the controller must not reach the cloud in this test.
  database.getDb().run('INSERT INTO branch_data_status (sucursal_id, client_id, full_sync_completed) VALUES (7, 5, 1)');
});

test.after(() => {
  database.closeDatabase();
  fs.rmSync(userData, { recursive: true, force: true });
});

test('captura el token web, lo cifra y ancla el comercio', async () => {
  const token = jwt({ sub: 'cajero@kiosco.test', clientId: 5, sucursalId: 7, employeeId: 9, roles: ['ROLE_CAJERO'] });
  await session.handleTokenCaptured(token);

  assert.equal(apiClient.token, token);
  assert.equal(apiClient.sucursalId, 7);
  assert.equal(config('client_id'), '5');
  assert.equal(config('sucursal_id'), '7');
  assert.deepEqual(JSON.parse(config('roles')), ['ROLE_CAJERO']);
  assert.ok(config('auth_token').startsWith('enc:'), 'el token no queda en texto plano');
  assert.equal(session.getCachedToken(), token);

  // A06: a token from another commerce never replaces the anchored one.
  const foreign = jwt({ sub: 'otro@comercio.test', clientId: 6, sucursalId: 1, roles: ['ROLE_PROPIETARIO'] });
  await session.handleTokenCaptured(foreign);
  assert.equal(apiClient.token, token);
  assert.equal(config('client_id'), '5');
});

test('restaura la sesión guardada después de reiniciar el proceso', () => {
  const token = session.getCachedToken();
  apiClient.clearAuth();
  session.restoreCachedAuth();
  assert.equal(apiClient.token, token);
  assert.equal(apiClient.clientId, 5);
  assert.equal(apiClient.sucursalId, 7);
  assert.equal(apiClient.employeeId, 9);
});

test('cambia la sucursal activa y la recuerda para el comercio', async () => {
  database.getDb().run('INSERT INTO branch_data_status (sucursal_id, client_id, full_sync_completed) VALUES (8, 5, 1)');
  const result = await session.applyActiveBranch(8);
  assert.deepEqual(result, { success: true, sucursalId: 8 });
  assert.equal(config('sucursal_id'), '8');
  assert.equal(database.getDb().get("SELECT sucursal_id FROM users WHERE email = 'cajero@kiosco.test'").sucursal_id, 8);
});

test('cerrar sesión borra el token y los roles pero conserva el ancla', () => {
  session.clearLocalToken();
  assert.equal(config('auth_token'), undefined);
  assert.equal(config('roles'), undefined);
  assert.equal(config('client_id'), '5');
  assert.equal(session.getCachedToken(), null);
});
