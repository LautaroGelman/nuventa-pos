'use strict';

// The mobile core bundle (dist/core-browser/core-runtime.cjs) running in Node: the same
// bundled code and browser shims the phone's Web Worker runs, with in-memory storage.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const bundlePath = path.join(root, 'dist', 'core-browser', 'core-runtime.cjs');

const BRANCH = '/api/client-panel/1/sucursales/1';
const masterKey = crypto.randomBytes(32);
const cloudHits = [];
let cloud;
let cloudUrl;
let wasmUrl;
let storage;
let core;

function loadBundle() {
  // A fresh module instance = a fresh worker (module-level state starts over).
  delete require.cache[require.resolve(bundlePath)];
  return require(bundlePath);
}

function jwt(claims) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'HS256' })}.${part(claims)}.signature`;
}

const CASHIER_TOKEN = jwt({ sub: 'cajera@kiosco.test', clientId: 1, sucursalId: 1, employeeId: 6, employeeName: 'Ana', roles: ['ROLE_CAJERO'] });

async function call(method, url, body) {
  const response = await core.request({
    method, url,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : null,
  });
  const text = Buffer.from(response.body).toString('utf8');
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

async function start(bundle, extra = {}) {
  return bundle.startCore({
    storage,
    masterKey,
    apiBaseUrl: 'http://127.0.0.1:9', // nothing listens: the cloud is unreachable
    sqlWasmUrl: wasmUrl,
    appInfo: { version: '1.0.0', platform: 'android', contractVersion: 1 },
    onlineCheck: false,
    exposeInternals: true,
    ...extra,
  });
}

test.before(async () => {
  execFileSync(process.execPath, [path.join(root, 'scripts', 'build-core-browser.js')], { cwd: root, stdio: 'pipe' });
  // In Node sql.js reads the wasm from disk; the phone's worker fetches it by URL.
  wasmUrl = path.join(root, 'dist', 'core-browser', 'sql-wasm.wasm');
  // Plays the cloud for the 409 test.
  cloud = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      cloudHits.push({ method: req.method, url: req.url, headers: req.headers, body: raw });
      if (req.url.startsWith('/api/auth/session-status')) { res.writeHead(401); return res.end(); }
      if (req.url.startsWith('/api/auth/login?forceLogout=false')) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ hasActiveSession: true, message: 'Tenés una sesión abierta en otro dispositivo.', deviceName: 'Caja PC' }));
      }
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Credenciales inválidas' }));
    });
  });
  await new Promise((resolve) => cloud.listen(0, '127.0.0.1', resolve));
  cloudUrl = `http://127.0.0.1:${cloud.address().port}`;

  const bundle = loadBundle();
  storage = bundle.createMemoryBackend();
  core = await start(bundle);
  const db = core.internals.db();
  db.transaction(() => {
    db.run('INSERT INTO branch_data_status (sucursal_id, client_id, full_sync_completed) VALUES (1, 1, 1)');
    // Tiendanube already checked online once for this branch (required before selling offline).
    db.run('INSERT INTO app_config(key,value) VALUES (?,?)', ['tiendanube:1:1', JSON.stringify({ active: false, linkedProductIds: [], availableStock: {} })]);
    db.run("INSERT INTO products(id,code,name,price,quantity,client_id,sucursal_id,active) VALUES(701,'7790001','Alfajor triple',100,10,1,1,1)");
    db.run("INSERT INTO cash_registers(id,name,active,client_id,sucursal_id) VALUES(77,'Caja mostrador',1,1,1)");
    db.run(`INSERT INTO cash_sessions(client_session_uuid,client_id,sucursal_id,employee_id,status,business_date,opening_time,
      initial_amount,expected_amount,cash_register_id,sync_status) VALUES('mobile-session',1,1,6,'OPEN',date('now'),datetime('now'),0,0,77,'PENDING')`);
  });
  await core.setToken(CASHIER_TOKEN);
});

test.after(async () => {
  await core?.close().catch(() => {});
  await new Promise((resolve) => cloud.close(resolve));
});

test('el paquete no lleva Node ni Electron: arranca solo con los reemplazos del navegador', () => {
  const source = fs.readFileSync(path.join(root, 'dist', 'core-browser', 'core-worker.js'), 'utf8');
  assert.doesNotMatch(source, /require\("(electron|fs|http|https|crypto|zlib|path|events)"\)/);
  // Only sql.js's own Node branch may keep a require (never taken in a browser worker).
  assert.deepEqual([...new Set(source.match(/__require\("[^"]+"\)/g) || [])].sort(), ['__require("node:crypto")', '__require("node:fs")']);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'dist', 'core-browser', 'manifest.json'), 'utf8'));
  assert.ok(manifest.files['core-worker.js'] && manifest.files['sql-wasm.wasm']);
});

test('vende sin conexión: baja el stock y deja la venta para sincronizar', async () => {
  const sale = await call('POST', `${BRANCH}/sales`, {
    clientSaleUuid: crypto.randomUUID(),
    items: [{ productId: 701, quantity: 2 }],
    payments: [{ paymentMethod: 'EFECTIVO', amount: 200 }],
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.body));
  assert.equal(sale.body.items[0].productName, 'Alfajor triple');
  assert.equal(sale.body.totalAmount, 200);

  const db = core.internals.db();
  assert.equal(db.get('SELECT quantity FROM products WHERE id = 701').quantity, 8);
  assert.ok(db.get("SELECT COUNT(*) n FROM sync_outbox WHERE state = 'PENDING'").n >= 1);

  const search = await call('GET', `${BRANCH}/items?search=alfajor`);
  assert.equal(search.status, 200);
  const items = Array.isArray(search.body) ? search.body : search.body.content;
  assert.ok(items.some((p) => p.id === 701 && p.quantity === 8));
});

test('cierra la caja sin conexión', async () => {
  const preview = await call('GET', `${BRANCH}/cash-sessions/current/close-preview`);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const closed = await call('POST', `${BRANCH}/cash-sessions/close`, { countedAmount: 200 });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.equal(core.internals.db().get("SELECT status FROM cash_sessions WHERE client_session_uuid = 'mobile-session'").status, 'CLOSED');
});

test('la base queda cifrada en el almacenamiento', () => {
  const file = Buffer.from(storage.read('nuventa-pos.db'));
  assert.equal(file.subarray(0, 6).toString(), 'NVENC1');
  assert.equal(file.includes(Buffer.from('Alfajor triple')), false);
  assert.ok(storage.has('nuventa-pos.dbkey'));
});

test('después de reiniciar el worker siguen la venta, la caja y la sesión', async () => {
  await core.close();
  core = await start(loadBundle());
  const db = core.internals.db();
  assert.equal(db.get('SELECT COUNT(*) n FROM sales').n, 1);
  assert.equal(db.get('SELECT quantity FROM products WHERE id = 701').quantity, 8);
  assert.equal(core.internals.apiClient.token, CASHIER_TOKEN);
  assert.equal(core.internals.apiClient.sucursalId, 1);
});

test('entra sin conexión con la contraseña guardada (PBKDF2 en WebCrypto)', async () => {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.pbkdf2Sync('clave-correcta', salt, 200000, 32, 'sha256').toString('hex');
  core.internals.db().run(`INSERT INTO users (email, pw_hash, pw_salt, client_id, sucursal_id, employee_id,
      employee_name, client_name, roles, last_online_at) VALUES (?, ?, ?, 1, 1, 6, 'Ana', 'Kiosco', '["ROLE_CAJERO"]', ?)
    ON CONFLICT(email) DO UPDATE SET pw_hash = excluded.pw_hash, pw_salt = excluded.pw_salt, last_online_at = excluded.last_online_at`,
  ['cajera@kiosco.test', `pbkdf2$200000$${hash}`, salt, new Date().toISOString()]);

  const wrong = await call('POST', '/api/auth/login', { email: 'cajera@kiosco.test', password: 'otra' });
  assert.equal(wrong.status, 401);
  const ok = await call('POST', '/api/auth/login', { email: 'cajera@kiosco.test', password: 'clave-correcta' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.offlineMode, true);
  assert.equal(ok.body.employeeId, 6);
});

test('con sesión abierta en otro equipo pregunta en vez de cerrarla, y reintenta al confirmar', async () => {
  core.internals.apiClient.setBaseUrl(cloudUrl);
  cloudHits.length = 0;
  const first = await call('POST', '/api/auth/login', { email: 'nuevo@kiosco.test', password: 'x' });
  assert.equal(first.status, 409, JSON.stringify(first.body));
  assert.equal(first.body.hasActiveSession, true);
  assert.equal(first.body.deviceName, 'Caja PC');
  assert.ok(!cloudHits.some((h) => h.url.includes('forceLogout=true')), 'no cierra la otra sesión sin preguntar');

  await call('POST', '/api/auth/login?forceLogout=true', { email: 'nuevo@kiosco.test', password: 'x' });
  const login = cloudHits.find((h) => h.url.startsWith('/api/auth/login'));
  assert.ok(cloudHits.some((h) => h.url === '/api/auth/login?forceLogout=true'), 'al confirmar, reintenta con forceLogout');
  assert.equal(login.headers['x-nuventa-app-platform'], 'android');
  assert.equal(login.headers['x-nuventa-pos-version'], undefined);

  // The common case on a phone: the user already logged in here before (users row exists).
  cloudHits.length = 0;
  const known = await call('POST', '/api/auth/login', { email: 'cajera@kiosco.test', password: 'clave-correcta' });
  assert.equal(known.status, 409, JSON.stringify(known.body));
  assert.equal(known.body.hasActiveSession, true);
  assert.ok(cloudHits.some((h) => h.url === '/api/auth/login?forceLogout=false'));
  assert.ok(!cloudHits.some((h) => h.url.includes('forceLogout=true')));
  core.internals.apiClient.setBaseUrl('http://127.0.0.1:9');
});

test('si la app muere a mitad de un guardado, arranca desde el .bak sin perder el catálogo', async () => {
  await core.close();
  const good = Buffer.from(storage.read('nuventa-pos.db'));
  const bundle = loadBundle();
  storage = bundle.createMemoryBackend({
    'nuventa-pos.db': good.subarray(0, Math.floor(good.length / 2)), // write cut short
    'nuventa-pos.db.bak': storage.read('nuventa-pos.db.bak'),
    'nuventa-pos.dbkey': storage.read('nuventa-pos.dbkey'),
  });
  core = await start(bundle);
  const db = core.internals.db();
  assert.equal(db.get('SELECT name FROM products WHERE id = 701')?.name, 'Alfajor triple');
  assert.equal(db.get('SELECT COUNT(*) n FROM sales').n, 1);
  // The recovered DB was saved back whole: the next start reads the main file again.
  assert.equal(Buffer.from(storage.read('nuventa-pos.db')).subarray(0, 6).toString(), 'NVENC1');
});

test('sin la clave de la app no arranca (no corre sin cifrar)', async () => {
  const bundle = loadBundle();
  await assert.rejects(bundle.startCore({ storage: bundle.createMemoryBackend(), masterKey: null, sqlWasmUrl: wasmUrl }), /masterKey/);
});
