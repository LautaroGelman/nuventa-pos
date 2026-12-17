'use strict';

// Offline password login with async PBKDF2 (Node crypto.pbkdf2 here, WebCrypto on mobile).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { configurePlatform } = require('../src/main/platform');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'nuventa-offline-login-'));
configurePlatform({
  userDataPath: () => userData,
  secretStorage: () => ({
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(`sealed:${value}`, 'utf8'),
    decryptString: (buffer) => buffer.toString('utf8').replace(/^sealed:/, ''),
  }),
});

const database = require('../src/main/database');
const { authService, hashPassword, verifyPassword, generateSalt } = require('../src/main/auth-service');

const EMAIL = 'cajera@kiosco.test';

test.before(async () => {
  await database.initDatabase();
  const salt = generateSalt();
  database.getDb().run(`INSERT INTO users (email, pw_hash, pw_salt, client_id, sucursal_id, employee_id,
      employee_name, client_name, roles, last_online_at)
    VALUES (?, ?, ?, 5, 7, 9, 'Ana', 'Kiosco', '["ROLE_CAJERO"]', ?)`,
  [EMAIL, await hashPassword('clave-correcta', salt), salt, new Date().toISOString()]);
});

test.after(() => {
  authService.logout();
  database.closeDatabase();
  fs.rmSync(userData, { recursive: true, force: true });
});

const localUser = () => database.getDb().get('SELECT * FROM users WHERE email = ?', [EMAIL]);

test('el hash PBKDF2 se verifica de forma asíncrona', async () => {
  const salt = generateSalt();
  const stored = await hashPassword('1234', salt);
  assert.match(stored, /^pbkdf2\$200000\$[0-9a-f]{64}$/);
  assert.equal(await verifyPassword('1234', salt, stored), true);
  assert.equal(await verifyPassword('4321', salt, stored), false);
});

test('entra sin conexión con la contraseña guardada', async () => {
  const result = await authService._offlineLogin(EMAIL, 'clave-correcta', localUser());
  assert.equal(result.success, true);
  assert.equal(result.isOffline, true);
  authService.logout();
});

test('los intentos en paralelo no saltean el bloqueo de 5 fallos', async () => {
  const attempts = await Promise.all(Array.from({ length: 7 }, () =>
    authService._offlineLogin(EMAIL, 'clave-incorrecta', localUser())));
  const wrong = attempts.filter((r) => r.invalidCredential).length;
  const locked = attempts.filter((r) => /Demasiados intentos/.test(r.error || '')).length;
  assert.equal(wrong, 5, 'solo se evalúan 5 contraseñas antes de bloquear');
  assert.equal(locked, 2);
  const correct = await authService._offlineLogin(EMAIL, 'clave-correcta', localUser());
  assert.equal(correct.success, false, 'durante el bloqueo tampoco entra la contraseña correcta');
});
