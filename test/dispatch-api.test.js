'use strict';

// dispatchApiRequest without an HTTP server: the contract the mobile Web Worker relies on.
// req/res are minimal Node-shaped fakes (method, url, headers, data/end events; writeHead/end).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { configurePlatform } = require('../src/main/platform');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'nuventa-dispatch-api-'));
configurePlatform({
  userDataPath: () => userData,
  secretStorage: () => ({
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(`sealed:${value}`, 'utf8'),
    decryptString: (buffer) => buffer.toString('utf8').replace(/^sealed:/, ''),
  }),
});

const database = require('../src/main/database');
const { dispatchApiRequest } = require('../src/main/local-server');
const session = require('../src/main/session-controller');

function fakeRequest(method, url, body) {
  const req = new EventEmitter();
  Object.assign(req, { method, url, headers: body ? { 'content-type': 'application/json' } : {}, destroy() {} });
  // Body chunks arrive after the handler subscribes, as with a real socket.
  setImmediate(() => {
    if (body) req.emit('data', Buffer.from(JSON.stringify(body)));
    req.emit('end');
  });
  return req;
}

async function call(method, url, body) {
  const res = {
    statusCode: 0, headers: {}, body: '', headersSent: false,
    writeHead(status, headers = {}) { this.statusCode = status; Object.assign(this.headers, headers); this.headersSent = true; },
    setHeader(name, value) { this.headers[name] = value; },
    end(chunk = '') { this.body += chunk; },
  };
  await dispatchApiRequest(fakeRequest(method, url, body), res);
  const json = res.body ? JSON.parse(res.body) : null;
  return { status: res.statusCode, json };
}

function jwt(claims) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'HS256' })}.${part(claims)}.signature`;
}

const ITEMS = '/api/client-panel/5/sucursales/7/items';

test.before(async () => {
  await database.initDatabase();
  database.getDb().run('INSERT INTO branch_data_status (sucursal_id, client_id, full_sync_completed) VALUES (7, 5, 1)');
});

test.after(() => {
  database.closeDatabase();
  fs.rmSync(userData, { recursive: true, force: true });
});

test('sin sesión, leer o modificar datos del negocio devuelve 401', async () => {
  assert.equal((await call('GET', ITEMS)).status, 401);
  assert.equal((await call('POST', ITEMS, { name: 'Alfajor' })).status, 401);
});

test('con sesión de cajero responde desde la base local y lee el cuerpo del pedido', async () => {
  await session.handleTokenCaptured(jwt({ sub: 'cajero@kiosco.test', clientId: 5, sucursalId: 7, employeeId: 9, roles: ['ROLE_CAJERO'] }));
  database.getDb().run(`INSERT INTO products (id, client_id, sucursal_id, name, code, price, quantity, active)
    VALUES (101, 5, 7, 'Alfajor triple', '7790001', 900, 12, 1)`);

  const list = await call('GET', `${ITEMS}?q=alfajor`);
  assert.equal(list.status, 200);
  const items = Array.isArray(list.json) ? list.json : list.json.content;
  assert.ok(items.some((p) => p.id === 101 && p.name === 'Alfajor triple'));

  // The JSON body goes through parseBody before role routing: a cashier cannot create products.
  const create = await call('POST', ITEMS, { name: 'Producto nuevo', price: 100 });
  assert.equal(create.status, 403);
});

test('una URL mal codificada se rechaza con 400', async () => {
  const res = { statusCode: 0, body: '', writeHead(s) { this.statusCode = s; }, end(c = '') { this.body += c; } };
  await dispatchApiRequest(fakeRequest('GET', '/api/%E0%A4%A'), res);
  assert.equal(res.statusCode, 400);
});
