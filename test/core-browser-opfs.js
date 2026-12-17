'use strict';

// ============================================================
// The mobile core in a real browser engine: dist/core-browser/core-worker.js
// runs as a Web Worker in Electron's Chromium, with OPFS storage, the
// browser sql.js path (wasm fetched by URL) and WebCrypto. Run with
// `npm run test:core-browser` (Electron main process, no app window).
// ============================================================

const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const esbuild = require('esbuild');
const { buildOptions, buildCoreBrowser, outDir } = require('../scripts/build-core-browser');

app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'nuventa-core-opfs-')));

const fixtures = path.join(__dirname, 'fixtures', 'core-browser');
const BRANCH = '/api/client-panel/1/sucursales/1';
const results = [];

function record(name, data = {}) {
  results.push({ name, ...data });
  console.log(JSON.stringify({ name, passed: true, ...data }));
}

function jwt(claims) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'HS256' })}.${part(claims)}.signature`;
}

async function serve(seedWorker) {
  const files = {
    '/': [path.join(fixtures, 'index.html'), 'text/html'],
    '/core-worker.js': [path.join(outDir, 'core-worker.js'), 'text/javascript'],
    '/sql-wasm.wasm': [path.join(outDir, 'sql-wasm.wasm'), 'application/wasm'],
    '/seed-worker.js': [seedWorker, 'text/javascript'],
  };
  const server = http.createServer((req, res) => {
    const file = files[req.url];
    if (!file) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': file[1] });
    res.end(fs.readFileSync(file[0]));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

async function run() {
  await buildCoreBrowser();
  const seedWorker = path.join(app.getPath('userData'), 'seed-worker.js');
  await esbuild.build({ ...buildOptions, entryPoints: [path.join(fixtures, 'seed-worker.js')], outfile: seedWorker, format: 'iife', logLevel: 'error' });

  const server = await serve(seedWorker);
  const origin = `http://127.0.0.1:${server.address().port}`;
  const win = new BrowserWindow({ show: false, webPreferences: { partition: `core-opfs-${Date.now()}` } });
  const consoleErrors = [];
  win.webContents.on('console-message', (event) => {
    const { level, message } = event;
    if (level === 'error' || level === 3) consoleErrors.push(message);
    if (/\[(CORE|DB|SYNC|AUTH|LOCAL-API)\]/.test(message)) console.log('  page:', message);
  });
  await win.loadURL(`${origin}/`);
  const page = (code) => win.webContents.executeJavaScript(`(async () => { ${code} })()`);

  const options = JSON.stringify({
    masterKey: [...crypto.randomBytes(32)],
    apiBaseUrl: 'http://127.0.0.1:9', // the cloud is unreachable for the whole test
    sqlWasmUrl: `${origin}/sql-wasm.wasm`,
    appInfo: { version: '1.0.0', platform: 'android', contractVersion: 1 },
  });
  await page(`window.options = ${options}; window.options.masterKey = new Uint8Array(window.options.masterKey).buffer;`);

  // 1. Seed the catalog, register and open cash session into OPFS, then release the files.
  const token = jwt({ sub: 'cajera@kiosco.test', clientId: 1, sucursalId: 1, employeeId: 6, employeeName: 'Ana', roles: ['ROLE_CAJERO'] });
  const statements = [
    ['INSERT INTO branch_data_status (sucursal_id, client_id, full_sync_completed) VALUES (1, 1, 1)'],
    ['INSERT INTO app_config(key,value) VALUES (?,?)', ['tiendanube:1:1', JSON.stringify({ active: false, linkedProductIds: [], availableStock: {} })]],
    ["INSERT INTO products(id,code,name,price,quantity,client_id,sucursal_id,active) VALUES(701,'7790001','Alfajor triple',100,10,1,1,1)"],
    ["INSERT INTO cash_registers(id,name,active,client_id,sucursal_id) VALUES(77,'Caja mostrador',1,1,1)"],
    [`INSERT INTO cash_sessions(client_session_uuid,client_id,sucursal_id,employee_id,status,business_date,opening_time,
      initial_amount,expected_amount,cash_register_id,sync_status) VALUES('mobile-session',1,1,6,'OPEN',date('now'),datetime('now'),0,0,77,'PENDING')`],
  ];
  const seeded = await page(`
    const seed = openCore('/seed-worker.js');
    const steps = [await seed.seed('start', { options: { ...window.options, masterKey: window.options.masterKey.slice(0) } }),
      await seed.seed('seed', { statements: ${JSON.stringify(statements)}, token: ${JSON.stringify(token)} }),
      await seed.seed('close', {})];
    seed.terminate();
    return steps;`);
  for (const step of seeded) assert.equal(step.ok, true, step.error);
  record('seed_worker_writes_opfs');

  // 2. The real worker: start, sell, then get killed without closing (like Android killing the app).
  const sale = await page(`
    window.coreA = openCore('/core-worker.js');
    const started = await coreA.start({ ...window.options, masterKey: window.options.masterKey.slice(0) });
    if (started.type !== 'started') return { started };
    const sale = await coreA.request('POST', '${BRANCH}/sales', { clientSaleUuid: crypto.randomUUID(),
      items: [{ productId: 701, quantity: 2 }], payments: [{ paymentMethod: 'EFECTIVO', amount: 200 }] });
    const status = await coreA.call('syncStatus');
    coreA.terminate();
    return { started, sale, status, events: coreA.events };`);
  assert.equal(sale.started.type, 'started', JSON.stringify(sale.started));
  assert.equal(sale.sale.status, 201, JSON.stringify(sale.sale.body));
  assert.equal(sale.sale.body.items[0].productName, 'Alfajor triple');
  record('worker_sells_offline_with_opfs', { totalAmount: sale.sale.body.totalAmount });

  // 3. A new worker on the same OPFS: the sale, the stock and the session survived the kill.
  const restarted = await page(`
    window.coreB = openCore('/core-worker.js');
    const started = await coreB.start({ ...window.options, masterKey: window.options.masterKey.slice(0) });
    const items = await coreB.request('GET', '${BRANCH}/items?search=alfajor');
    const preview = await coreB.request('GET', '${BRANCH}/cash-sessions/current/close-preview');
    const closed = await coreB.request('POST', '${BRANCH}/cash-sessions/close', { countedAmount: 200 });
    const offline = await coreB.call('isOffline');
    coreB.terminate();
    return { started, items, preview, closed, offline };`);
  assert.equal(restarted.started.type, 'started', JSON.stringify(restarted.started));
  assert.equal(restarted.items.status, 200, 'the saved token still authorizes requests after the restart');
  const items = Array.isArray(restarted.items.body) ? restarted.items.body : restarted.items.body.content;
  assert.equal(items.find((p) => p.id === 701).quantity, 8);
  assert.equal(restarted.preview.status, 200, JSON.stringify(restarted.preview.body));
  assert.equal(restarted.closed.status, 200, JSON.stringify(restarted.closed.body));
  record('restart_keeps_sale_stock_and_session', { stock: 8, offline: restarted.offline.value });

  // 4. What is on disk: encrypted, no temp file left, a backup kept.
  const disk = await page(`
    for (let i = 0; i < 40; i++) { // the killed worker's handles may need a moment to be released
      try { await readOpfsFile('nuventa-pos.db'); break; } catch { await new Promise((r) => setTimeout(r, 50)); }
    }
    return { db: await readOpfsFile('nuventa-pos.db'), tmp: await readOpfsFile('nuventa-pos.db.tmp'),
      bak: await readOpfsFile('nuventa-pos.db.bak'), key: await readOpfsFile('nuventa-pos.dbkey') };`);
  assert.equal(disk.db.head, 'NVENC1');
  assert.equal(disk.tmp.size, 0);
  assert.ok(disk.bak.size > 0 && disk.key.size > 0);
  record('opfs_files_encrypted_with_backup', { dbBytes: disk.db.size });

  assert.deepEqual(consoleErrors.filter((m) => !/fetch|ERR_CONNECTION_REFUSED|127\.0\.0\.1:9/.test(m)), []);
  win.destroy();
  server.close();
}

app.whenReady().then(run).then(() => {
  console.log(`[CORE-OPFS] ${results.length} escenarios verificados`);
  app.exit(0);
}, (err) => {
  console.error('[CORE-OPFS] FAILED:', err && err.stack || err);
  app.exit(1);
});
