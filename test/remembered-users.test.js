'use strict';
const test = require('node:test'); const assert = require('node:assert/strict');
const path = require('path');
const initSqlJs = require('sql.js');

// remembered-users.js depends on Electron-only modules; replace them before loading it.
const main = (name) => path.join(__dirname, '..', 'src', 'main', name);
function stub(file, exports) { require.cache[require.resolve(main(file))] = { id: main(file), filename: main(file), loaded: true, exports }; }

let raw; let offlineCalls = []; let quickCompleted = [];
const db = {
  get(sql, args = []) { const s = raw.prepare(sql); try { s.bind(args); return s.step() ? s.getAsObject() : undefined; } finally { s.free(); } },
  all(sql, args = []) { const s = raw.prepare(sql); const out = []; try { s.bind(args); while (s.step()) out.push(s.getAsObject()); return out; } finally { s.free(); } },
  run(sql, args = []) { raw.run(sql, args); },
  save() {},
};
const crypto = require('crypto');
const hash = (pin, salt) => `pbkdf2$1$${crypto.pbkdf2Sync(pin, salt, 1, 32, 'sha256').toString('hex')}`;
stub('database.js', { getDb: () => db });
stub('token-crypto.js', { encryptToken: (t) => (t ? `enc:${t}` : t), decryptToken: (t) => (t ? String(t).replace(/^enc:/, '') : null) });
stub('api-client.js', { apiClient: { baseUrl: 'https://fixture.invalid', _headers: () => ({ 'Content-Type': 'application/json' }) } });
stub('auth-service.js', {
  hashPassword: hash,
  verifyPassword: (pin, salt, stored) => hash(pin, salt) === stored,
  generateSalt: () => 'salt',
  authService: {
    async offlineQuickLogin(email, verify) { offlineCalls.push(email); return (await verify()) ? { success: true, user: { token: 'offline', employeeId: 7 } } : { success: false, invalidCredential: true }; },
    async completeQuickLogin(email, data) { quickCompleted.push(email); return { success: true, user: { ...data } }; },
  },
});
const remembered = require('../src/main/remembered-users');

async function fresh() {
  const SQL = await initSqlJs(); raw = new SQL.Database(); offlineCalls = []; quickCompleted = [];
  raw.run('CREATE TABLE app_config(key TEXT PRIMARY KEY, value TEXT)');
  raw.run(`CREATE TABLE remembered_users (credential_id TEXT PRIMARY KEY, employee_id INTEGER NOT NULL, email TEXT NOT NULL,
    employee_name TEXT, role TEXT, client_id INTEGER, client_name TEXT, sucursal_name TEXT, has_pin INTEGER NOT NULL DEFAULT 0,
    pin_required INTEGER NOT NULL DEFAULT 0, secret_enc TEXT NOT NULL, pin_hash TEXT, pin_salt TEXT, last_used_at TEXT, created_at TEXT)`);
}
function respond(status, body) { global.fetch = async () => ({ status, text: async () => JSON.stringify(body) }); }
const offline = () => { global.fetch = async () => { throw new TypeError('fetch failed'); }; };

async function rememberAna(card = {}) {
  respond(200, { credentialId: 'c-1', secret: 's3cret', employeeId: 7, employeeName: 'Ana', email: 'ana@example.test',
    role: 'CAJERO', clientId: 3, hasPin: true, pinRequired: true, ...card });
  return remembered.remember('cloud-token');
}

test('the renderer gets the card but never the secret', async () => {
  await fresh();
  const res = await rememberAna();
  assert.equal(res.status, 200);
  assert.equal(res.data.secret, undefined);
  assert.equal(remembered.list()[0].employeeName, 'Ana');
  let sent;
  global.fetch = async (url, opts) => { sent = JSON.parse(opts.body); return { status: 401, text: async () => '{"code":"PIN_INVALID"}' }; };
  await remembered.quickLogin({ credentialId: 'c-1', pin: '2580' });
  assert.equal(sent.secret, 's3cret');
  assert.ok(remembered.deviceId().startsWith('pos-'));
});

test('a PIN accepted online is kept locally so the card works offline', async () => {
  await fresh(); await rememberAna();
  respond(200, { token: 'jwt', employeeId: 7 });
  assert.equal((await remembered.quickLogin({ credentialId: 'c-1', pin: '2580' })).status, 200);
  assert.deepEqual(quickCompleted, ['ana@example.test']);
  offline();
  assert.equal((await remembered.quickLogin({ credentialId: 'c-1', pin: '1357' })).data.code, 'PIN_INVALID');
  const ok = await remembered.quickLogin({ credentialId: 'c-1', pin: '2580' });
  assert.equal(ok.status, 200); assert.equal(ok.data.offlineMode, true);
});

test('offline, a PIN never used on this PC cannot be checked', async () => {
  await fresh(); await rememberAna();
  offline();
  const res = await remembered.quickLogin({ credentialId: 'c-1', pin: '2580' });
  assert.equal(res.status, 503);
  assert.deepEqual(offlineCalls, []);
});

test('a cashier without PIN enters offline with the card only', async () => {
  await fresh(); await rememberAna({ hasPin: false, pinRequired: false });
  offline();
  assert.equal((await remembered.quickLogin({ credentialId: 'c-1' })).status, 200);
});

test('cards the cloud no longer accepts are removed from this PC', async () => {
  await fresh(); await rememberAna();
  respond(401, { code: 'REMEMBERED_INVALID', message: 'ya no' });
  assert.equal((await remembered.quickLogin({ credentialId: 'c-1', pin: '2580' })).status, 401);
  assert.deepEqual(remembered.list(), []);

  await rememberAna();
  respond(200, [{ credentialId: 'c-1', valid: false }]);
  assert.deepEqual(await remembered.refresh(), []);
});
