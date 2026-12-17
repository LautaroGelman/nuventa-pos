// ============================================================
// Nuventa POS — SQLite Database Layer (sql.js / WASM)
// Enhanced for offline-first: products, sales, cash registers,
// cash sessions, auth cache, sync tracking
// ============================================================
const initSqlJs = require('sql.js');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { getPlatform } = require('./platform');

let db = null;
let dbPath = null;
let _saveTimer = null;
let _dbKey = null; // clave AES-256 para cifrar la DB en reposo (derivada del safeStorage del SO)
let _warnedNoPersist = false;     // R4-#7: avisar una sola vez del modo solo-memoria
let _loadedLegacyPlaintext = false; // R4-#55: la DB cargada estaba en texto plano (migración pendiente)
let _maintenanceLocked = false;

// ── Cifrado en reposo de la DB (sin dependencia nueva: node:crypto + Electron safeStorage) ──
// Antes el .sqlite quedaba en TEXTO PLANO en disco (hashes, emails, ventas, etc.). Ahora se cifra
// con AES-256-GCM; la clave vive cifrada por el SO (DPAPI en Windows) en un sidecar `nuventa-pos.dbkey`.
const DB_ENC_MAGIC = Buffer.from('NVENC1'); // marca al inicio del archivo cuando está cifrado

function getKeyPath() {
  return path.join(getPlatform().userDataPath(), 'nuventa-pos.dbkey');
}

// Clave AES-256 (Buffer 32B) persistida cifrada con safeStorage. Null si no hay safeStorage.
function getOrCreateDbKey() {
  const safeStorage = getPlatform().secretStorage();
  if (!safeStorage || !safeStorage.isEncryptionAvailable()) return null;
  const keyPath = getKeyPath();
  try {
    if (fs.existsSync(keyPath)) {
      const b64 = safeStorage.decryptString(fs.readFileSync(keyPath));
      return Buffer.from(b64, 'base64');
    }
    const key = crypto.randomBytes(32);
    // R4-#53: permisos restrictivos (solo propietario) en POSIX; en Windows el modo se ignora.
    fs.writeFileSync(keyPath, safeStorage.encryptString(key.toString('base64')), { mode: 0o600 });
    return key;
  } catch (e) {
    console.error('[DB] No se pudo obtener/crear la clave de cifrado:', e.message);
    return null;
  }
}

function _isEncrypted(buf) {
  return buf.length >= DB_ENC_MAGIC.length && buf.subarray(0, DB_ENC_MAGIC.length).equals(DB_ENC_MAGIC);
}

function _encryptDb(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', _dbKey, iv);
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([DB_ENC_MAGIC, iv, cipher.getAuthTag(), ct]);
}

function _decryptDb(file) {
  const off = DB_ENC_MAGIC.length;
  const iv = file.subarray(off, off + 12);
  const tag = file.subarray(off + 12, off + 28);
  const ct = file.subarray(off + 28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', _dbKey, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

function getDbPath() {
  const userDataPath = getPlatform().userDataPath();
  return path.join(userDataPath, 'nuventa-pos.db');
}

async function initDatabase() {
  dbPath = getDbPath();
  console.log('[DB] Opening database at', dbPath);

  const wasmPath = getPlatform().sqlWasmPath();

  const SQL = await initSqlJs({ locateFile: () => wasmPath });

  // #6: cifrado de la DB en reposo. La clave vive cifrada por el SO (safeStorage/DPAPI).
  _dbKey = getOrCreateDbKey();
  if (!_dbKey) {
    // R4-#7: sin clave NO se persiste en texto plano (ver _persist). Modo solo-memoria esta sesión.
    console.error('[DB] safeStorage NO disponible — modo SOLO-MEMORIA: la base no se persiste en disco para evitar texto plano.');
  }

  if (fs.existsSync(dbPath)) {
    let buf = fs.readFileSync(dbPath);
    if (_isEncrypted(buf)) {
      if (!_dbKey) {
        // R4-#41: hay DB cifrada pero no podemos descifrarla (safeStorage/DPAPI no disponible, o clave
        // perdida: cambio de password de Windows/SID, restore de userData en otra máquina). NO bloquear
        // el arranque: apartar la base ilegible y arrancar una nueva (el catálogo se re-descarga del
        // cloud y se exige re-login). Mejor degradar que dejar la app inutilizable para siempre.
        const aside = dbPath + '.unreadable-' + Date.now();
        try { fs.renameSync(dbPath, aside); } catch (_) { /* best-effort */ }
        console.error('[DB] DB cifrada pero sin clave para descifrarla: se apartó en ' + aside + ' y se arranca una base nueva (resync requerido).');
        db = new SQL.Database();
      } else {
        try {
          buf = _decryptDb(buf);
          db = new SQL.Database(buf);
        } catch (e) {
          // R4-#23: archivo cifrado corrupto/truncado (corte a mitad de escritura → falla el auth tag
          // GCM). Intentar el backup .bak; si no, arrancar fresca en vez de bloquear.
          console.error('[DB] No se pudo descifrar la base (' + e.message + '); intentando backup .bak…');
          db = _loadFromBakOrFresh(SQL);
        }
      }
    } else {
      // DB legacy en texto plano → se carga tal cual; el _persist() de abajo la reescribe cifrada.
      _loadedLegacyPlaintext = true;
      db = new SQL.Database(buf);
    }
  } else {
    db = new SQL.Database();
  }

  db.run('PRAGMA foreign_keys = ON;');
  runMigrations();
  _persist();
  console.log('[DB] Database initialized successfully');
}

function _persist(throwOnError = false) {
  if (!db || !dbPath) return;
  // R4-#7: sin clave del SO NO se escribe la DB en TEXTO PLANO (mismo criterio que token-crypto).
  // Se opera en memoria esta sesión: preferible perder persistencia a filtrar PII/hashes/ventas a disco.
  if (!_dbKey) {
    if (!_warnedNoPersist) {
      console.error('[DB] safeStorage no disponible — la base NO se persiste (modo solo-memoria) para evitar texto plano.');
      _warnedNoPersist = true;
    }
    if (throwOnError) {
      throw new Error('El almacenamiento seguro de Windows no está disponible; no se puede confirmar una operación durable');
    }
    return;
  }
  let tmp = null;
  try {
    const out = _encryptDb(Buffer.from(db.export())); // #6: cifrado en reposo (siempre, ya hay clave)
    // R4-#23: escritura atómica (write-temp + rename) — un corte a mitad de un writeFileSync directo
    // dejaba la base truncada e irrecuperable (un solo byte faltante invalida el auth tag GCM).
    tmp = dbPath + '.tmp';
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeFileSync(fd, out);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // Verify exact bytes, authenticated decryption and SQLite structure before replacing the
    // last known-good database. A full disk or interrupted write is never acknowledged as durable.
    const persisted = fs.readFileSync(tmp);
    const expectedHash = crypto.createHash('sha256').update(out).digest();
    const persistedHash = crypto.createHash('sha256').update(persisted).digest();
    if (!crypto.timingSafeEqual(expectedHash, persistedHash)) {
      throw new Error('La verificación del archivo temporal no coincide');
    }
    const verifier = new db.constructor(_decryptDb(persisted));
    try {
      const integrity = verifier.exec('PRAGMA integrity_check');
      if (String(integrity?.[0]?.values?.[0]?.[0]).toLowerCase() !== 'ok') {
        throw new Error('El archivo temporal no supera integrity_check');
      }
    } finally {
      verifier.close();
    }
    // R4-#23/#55: respaldar el anterior SOLO si ya estaba cifrado. Nunca respaldar una DB legacy en
    // texto plano (filtraría justo los datos que estamos migrando a cifrado).
    try {
      if (fs.existsSync(dbPath)) {
        const existing = fs.readFileSync(dbPath);
        if (_isEncrypted(existing)) fs.copyFileSync(dbPath, dbPath + '.bak');
      }
    } catch (_) { /* backup best-effort */ }
    fs.renameSync(tmp, dbPath); // rename atómico (mismo volumen) — reemplaza el contenido anterior
    if (_loadedLegacyPlaintext) {
      // R4-#55: ya reescribimos cifrado encima del legacy plano; quitar cualquier .bak heredado que
      // pudiera contener texto plano y dar por completada la migración.
      try { if (fs.existsSync(dbPath + '.bak')) fs.unlinkSync(dbPath + '.bak'); } catch (_) {}
      _loadedLegacyPlaintext = false;
      console.log('[DB] Migración a cifrado en reposo completada (legacy plano reemplazado).');
    }
  } catch (e) {
    try { if (tmp && fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) { /* best effort */ }
    console.error('[DB] persist error:', e.message);
    if (throwOnError) throw e;
  }
}

// R4-#23/#41: recuperar desde el backup .bak si la base principal no se pudo descifrar; si tampoco
// hay backup utilizable, arrancar una base nueva (resync desde el cloud) en vez de bloquear la app.
function _loadFromBakOrFresh(SQL) {
  const bak = dbPath + '.bak';
  try {
    if (fs.existsSync(bak)) {
      let bbuf = fs.readFileSync(bak);
      if (_isEncrypted(bbuf)) bbuf = _decryptDb(bbuf);
      console.error('[DB] Base recuperada desde backup .bak.');
      return new SQL.Database(bbuf);
    }
  } catch (e) {
    console.error('[DB] Backup .bak también ilegible: ' + e.message);
  }
  console.error('[DB] Sin backup utilizable: se arranca una base nueva (resync requerido).');
  return new SQL.Database();
}

// R4-#57: barrido único de tokens legacy en texto plano. Si hay safeStorage, se re-cifran; si no,
// se anulan (NULL) para no dejar el JWT legible en la DB hasta el próximo login online.
function _purgeLegacyPlaintextTokens() {
  let encryptToken;
  try { ({ encryptToken } = require('./token-crypto')); } catch (_) { return; }
  try {
    const rows = all("SELECT id, last_token FROM users WHERE last_token IS NOT NULL AND last_token NOT LIKE 'enc:%'");
    for (const r of rows) {
      db.run('UPDATE users SET last_token = ? WHERE id = ?', [encryptToken(r.last_token), r.id]);
    }
  } catch (_) { /* tabla/columna puede no existir aún en DBs muy viejas */ }
  try {
    const row = get("SELECT value FROM app_config WHERE key = 'auth_token'");
    if (row && row.value && !String(row.value).startsWith('enc:')) {
      db.run("UPDATE app_config SET value = ? WHERE key = 'auth_token'", [encryptToken(row.value)]);
    }
  } catch (_) { /* noop */ }
}

function saveSoon() {
  if (_saveTimer) return;
  _saveTimer = setTimeout(() => { _saveTimer = null; _persist(); }, 500);
}

// ── Migrations ──────────────────────────────────────────

function runMigrations() {
  db.run(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version    INTEGER PRIMARY KEY,
    name       TEXT NOT NULL,
    applied_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);

  // Key-value config store
  db.run(`CREATE TABLE IF NOT EXISTS app_config (
    key   TEXT PRIMARY KEY,
    value TEXT
  )`);

  // Products (cached from server)
  db.run(`CREATE TABLE IF NOT EXISTS products (
    id                      INTEGER PRIMARY KEY,
    code                    TEXT,
    no_code                 INTEGER DEFAULT 0,
    -- Pesable: la columna code guarda el PLU de balanza y el precio de venta lo fija
    -- la etiqueta. No se le descuenta stock (ver local-server.js).
    weighable               INTEGER DEFAULT 0,
    max_unit_price          REAL,
    -- SKU opcional del comercio (se publica en Tiendanube). Solo lectura en el POS.
    sku                     TEXT,
    name                    TEXT NOT NULL,
    description             TEXT,
    price                   REAL NOT NULL,
    cost                    REAL,
    cost_derived            INTEGER DEFAULT 0,
    quantity                INTEGER DEFAULT 0,
    low_stock_threshold     INTEGER,
    reorder_qty_default     INTEGER,
    preferred_provider_id   INTEGER,
    preferred_provider_name TEXT,
    category_ids            TEXT,
    subcategory_ids         TEXT DEFAULT '[]',
    provider_ids            TEXT,
    image_url               TEXT,
    thumbnail_url           TEXT,
    active                  INTEGER DEFAULT 1,
    client_id               INTEGER,
    sucursal_id             INTEGER,
    synced_at               TEXT
  )`);
  db.run('CREATE INDEX IF NOT EXISTS idx_products_code   ON products(code)');
  db.run('CREATE INDEX IF NOT EXISTS idx_products_name   ON products(name)');
  db.run('CREATE INDEX IF NOT EXISTS idx_products_active ON products(active)');

  // Sales (created locally, synced to cloud)
  db.run(`CREATE TABLE IF NOT EXISTS sales (
    local_id          INTEGER PRIMARY KEY AUTOINCREMENT,
    cloud_id          INTEGER,
    client_sale_uuid  TEXT,
    sale_date         TEXT NOT NULL,
    employee_id       INTEGER,
    employee_name     TEXT,
    status            TEXT DEFAULT 'COMPLETED',
    total_amount      REAL NOT NULL,
    total_discount    REAL DEFAULT 0,
    original_total    REAL,
    final_total       REAL,
    cash_register_id  INTEGER,
    cash_session_id   INTEGER,
    sync_status       TEXT DEFAULT 'pending',
    sync_error        TEXT,
    retry_count       INTEGER DEFAULT 0,
    created_at        TEXT DEFAULT (datetime('now','localtime')),
    synced_at         TEXT
  )`);
  db.run('CREATE INDEX IF NOT EXISTS idx_sales_sync ON sales(sync_status)');
  db.run('CREATE INDEX IF NOT EXISTS idx_sales_date ON sales(sale_date)');

  db.run(`CREATE TABLE IF NOT EXISTS sale_items (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    sale_local_id INTEGER NOT NULL REFERENCES sales(local_id) ON DELETE CASCADE,
    product_id    INTEGER NOT NULL,
    product_name  TEXT NOT NULL,
    product_code  TEXT,
    quantity      INTEGER NOT NULL,
    unit_price    REAL NOT NULL
  )`);
  db.run('CREATE INDEX IF NOT EXISTS idx_sale_items_sale ON sale_items(sale_local_id)');

  db.run(`CREATE TABLE IF NOT EXISTS sale_payments (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    sale_local_id  INTEGER NOT NULL REFERENCES sales(local_id) ON DELETE CASCADE,
    payment_method TEXT NOT NULL,
    amount         REAL NOT NULL,
    external_ref   TEXT
  )`);
  db.run('CREATE INDEX IF NOT EXISTS idx_sale_payments_sale ON sale_payments(sale_local_id)');

  db.run(`CREATE TABLE IF NOT EXISTS sale_promotion_discounts (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    sale_local_id   INTEGER NOT NULL REFERENCES sales(local_id) ON DELETE CASCADE,
    promotion_id    INTEGER,
    promotion_name  TEXT,
    discount_amount REAL
  )`);

  // Cash Registers (cached from server)
  db.run(`CREATE TABLE IF NOT EXISTS cash_registers (
    id                      INTEGER PRIMARY KEY,
    code                    TEXT,
    name                    TEXT NOT NULL,
    active                  INTEGER DEFAULT 1,
    default_opening_float   REAL DEFAULT 0,
    blind_count_enabled     INTEGER DEFAULT 0,
    client_id               INTEGER,
    sucursal_id             INTEGER,
    external_pos_id         TEXT,
    qr_url                  TEXT,
    point_device_id         TEXT,
    created_at              TEXT,
    synced_at               TEXT
  )`);

  // Cash Sessions (tracked locally)
  db.run(`CREATE TABLE IF NOT EXISTS cash_sessions (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    cloud_id            INTEGER,
    client_session_uuid TEXT,
    client_id           INTEGER,
    sucursal_id         INTEGER,
    employee_id         INTEGER,
    employee_name       TEXT,
    status              TEXT DEFAULT 'OPEN',
    business_date       TEXT,
    opening_time        TEXT,
    closing_time        TEXT,
    initial_amount      REAL DEFAULT 0,
    expected_amount     REAL DEFAULT 0,
    counted_amount      REAL,
    difference          REAL,
    cash_register_id    INTEGER,
    cash_register_name  TEXT,
    cash_register_code  TEXT,
    closing_note        TEXT,
    float_left_for_next REAL,
    sync_status         TEXT DEFAULT 'pending',
    sync_error          TEXT,
    retry_count         INTEGER DEFAULT 0,
    synced_at           TEXT
  )`);
  db.run('CREATE INDEX IF NOT EXISTS idx_cash_sessions_status ON cash_sessions(status)');
  db.run('CREATE INDEX IF NOT EXISTS idx_cash_sessions_sync   ON cash_sessions(sync_status)');

  // Returns (created locally, synced to cloud)
  db.run(`CREATE TABLE IF NOT EXISTS returns (
    local_id            INTEGER PRIMARY KEY AUTOINCREMENT,
    cloud_id            INTEGER,
    client_return_uuid  TEXT,
    sale_local_id       INTEGER,
    sale_cloud_id       INTEGER,
    return_date         TEXT NOT NULL,
    reason              TEXT,
    refund_method       TEXT,
    total_refund_amount REAL NOT NULL DEFAULT 0,
    employee_id         INTEGER,
    employee_name       TEXT,
    cash_session_id     INTEGER,
    fiscal_status       TEXT DEFAULT 'PENDING_SYNC',
    fiscal_message      TEXT,
    fiscal_invoice_id   INTEGER,
    fiscal_type         TEXT,
    fiscal_number       TEXT,
    fiscal_cae          TEXT,
    fiscal_cae_expiration TEXT,
    fiscal_updated_at   TEXT,
    fiscal_retryable    INTEGER DEFAULT 0,
    sync_status         TEXT DEFAULT 'pending',
    sync_error          TEXT,
    retry_count         INTEGER DEFAULT 0,
    created_at          TEXT DEFAULT (datetime('now','localtime')),
    synced_at           TEXT
  )`);
  db.run('CREATE INDEX IF NOT EXISTS idx_returns_sync       ON returns(sync_status)');
  db.run('CREATE INDEX IF NOT EXISTS idx_returns_sale_local ON returns(sale_local_id)');
  db.run('CREATE INDEX IF NOT EXISTS idx_returns_date       ON returns(return_date)');

  db.run(`CREATE TABLE IF NOT EXISTS return_items (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    return_local_id  INTEGER NOT NULL REFERENCES returns(local_id) ON DELETE CASCADE,
    sale_item_id     INTEGER,
    product_id       INTEGER NOT NULL,
    product_name     TEXT,
    product_code     TEXT,
    quantity         INTEGER NOT NULL,
    unit_price       REAL NOT NULL
  )`);
  db.run('CREATE INDEX IF NOT EXISTS idx_return_items_return ON return_items(return_local_id)');

  // Cash Movements (injections, withdrawals, expenses — created locally, synced to cloud)
  db.run(`CREATE TABLE IF NOT EXISTS cash_movements (
    local_id             INTEGER PRIMARY KEY AUTOINCREMENT,
    cloud_id             INTEGER,
    client_movement_uuid TEXT,
    type            TEXT NOT NULL,
    scope           TEXT DEFAULT 'SESSION',
    amount          REAL NOT NULL,
    description     TEXT,
    expense_category_id INTEGER,
    employee_id     INTEGER,
    employee_name   TEXT,
    cash_session_id INTEGER,
    movement_date   TEXT NOT NULL,
    sync_status     TEXT DEFAULT 'pending',
    sync_error      TEXT,
    retry_count     INTEGER DEFAULT 0,
    created_at      TEXT DEFAULT (datetime('now','localtime')),
    synced_at       TEXT
  )`);
  db.run('CREATE INDEX IF NOT EXISTS idx_cash_movements_sync    ON cash_movements(sync_status)');
  db.run('CREATE INDEX IF NOT EXISTS idx_cash_movements_session ON cash_movements(cash_session_id)');
  db.run('CREATE INDEX IF NOT EXISTS idx_cash_movements_type    ON cash_movements(type)');

  // Users (for offline-first auth — stores credentials per user)
  db.run(`CREATE TABLE IF NOT EXISTS users (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    email               TEXT UNIQUE NOT NULL,
    pw_hash             TEXT NOT NULL,
    pw_salt             TEXT NOT NULL,
    client_id           INTEGER,
    sucursal_id         INTEGER,
    employee_id         INTEGER,
    employee_name       TEXT,
    client_name         TEXT,
    roles               TEXT,
    subscription_status TEXT,
    last_token          TEXT,
    last_login_at       TEXT,
    last_online_at      TEXT,
    created_at          TEXT DEFAULT (datetime('now','localtime'))
  )`);
  db.run('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email)');

  // Remembered users (login cards + PIN). secret_enc holds the cloud credential encrypted with
  // safeStorage; pin_hash is a local PBKDF2 copy of the PIN, written after the first online
  // quick login on this PC so the card also works offline.
  db.run(`CREATE TABLE IF NOT EXISTS remembered_users (
    credential_id   TEXT PRIMARY KEY,
    employee_id     INTEGER NOT NULL,
    email           TEXT NOT NULL,
    employee_name   TEXT,
    role            TEXT,
    client_id       INTEGER,
    client_name     TEXT,
    sucursal_name   TEXT,
    has_pin         INTEGER NOT NULL DEFAULT 0,
    pin_required    INTEGER NOT NULL DEFAULT 0,
    secret_enc      TEXT NOT NULL,
    pin_hash        TEXT,
    pin_salt        TEXT,
    last_used_at    TEXT,
    created_at      TEXT DEFAULT (datetime('now','localtime'))
  )`);

  // Branch data status (tracks which branches have been synced)
  db.run(`CREATE TABLE IF NOT EXISTS branch_data_status (
    sucursal_id          INTEGER PRIMARY KEY,
    client_id            INTEGER,
    products_synced_at   TEXT,
    registers_synced_at  TEXT,
    full_sync_completed  INTEGER DEFAULT 0
  )`);

  // Sync log
  db.run(`CREATE TABLE IF NOT EXISTS sync_log (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    action     TEXT NOT NULL,
    detail     TEXT,
    status     TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`);

  // ── v2: add subcategory_ids to products (safe for existing DBs) ──
  try {
    db.run("ALTER TABLE products ADD COLUMN subcategory_ids TEXT DEFAULT '[]'");
  } catch (_) { /* column already exists */ }

  // ── v3: idempotencia de sync + dead-letter (C01/C02/C14/C15) ──
  // Clave de idempotencia generada en el POS (se envía en cada reintento, el backend deduplica)
  // y contador de reintentos para escalar a 'needs_review' cuando un error transitorio persiste.
  // Guardado en try/catch por columna: en DBs preexistentes algunas ya existen.
  const v3Columns = [
    "ALTER TABLE sales          ADD COLUMN client_sale_uuid     TEXT",
    "ALTER TABLE sales          ADD COLUMN retry_count          INTEGER DEFAULT 0",
    "ALTER TABLE returns        ADD COLUMN client_return_uuid   TEXT",
    "ALTER TABLE returns        ADD COLUMN retry_count          INTEGER DEFAULT 0",
    "ALTER TABLE cash_movements ADD COLUMN client_movement_uuid TEXT",
    "ALTER TABLE cash_movements ADD COLUMN retry_count          INTEGER DEFAULT 0",
    "ALTER TABLE cash_movements ADD COLUMN expense_category_id  INTEGER",
    "ALTER TABLE cash_sessions  ADD COLUMN client_session_uuid  TEXT",
    "ALTER TABLE cash_sessions  ADD COLUMN retry_count          INTEGER DEFAULT 0",
  ];
  for (const stmt of v3Columns) {
    try { db.run(stmt); } catch (_) { /* column already exists */ }
  }

  // ── v4: client_id/sucursal_id por fila pendiente (R4-#40) para subir al tenant/sucursal de ORIGEN,
  //        no al del usuario logueado al momento del sync. ──
  const v4Columns = [
    "ALTER TABLE sales          ADD COLUMN client_id   INTEGER",
    "ALTER TABLE sales          ADD COLUMN sucursal_id INTEGER",
    "ALTER TABLE returns        ADD COLUMN client_id   INTEGER",
    "ALTER TABLE returns        ADD COLUMN sucursal_id INTEGER",
    "ALTER TABLE cash_movements ADD COLUMN client_id   INTEGER",
    "ALTER TABLE cash_movements ADD COLUMN sucursal_id INTEGER",
    // R4-#5 p3: persistir la intención de facturar de una venta offline para reenviarla al sync
    // (antes el POS la descartaba en silencio y el cajero creía que había facturado).
    "ALTER TABLE sales          ADD COLUMN invoice_json TEXT",
  ];
  for (const stmt of v4Columns) {
    try { db.run(stmt); } catch (_) { /* column already exists */ }
  }

  // ── v5: productos PESABLES (balanza etiquetadora) ──
  // El cajero escanea la etiqueta que imprime la balanza: un EAN-13 con el PLU y el importe ya
  // calculado. El POS necesita saber qué productos son pesables para resolver el PLU y para NO
  // descontarles stock (se venden por kilo y quantity es entero).
  const v5Columns = [
    "ALTER TABLE products ADD COLUMN weighable      INTEGER DEFAULT 0",
    "ALTER TABLE products ADD COLUMN max_unit_price REAL",
  ];
  for (const stmt of v5Columns) {
    try { db.run(stmt); } catch (_) { /* column already exists */ }
  }

  // ── SKU opcional del producto: llega con el catálogo para mostrarlo y buscar por él ──
  try { db.run('ALTER TABLE products ADD COLUMN sku TEXT'); } catch (_) { /* column already exists */ }

  // ── v6: precio EFECTIVO vs. precio ENVIADO por el cliente en un ítem de venta ──
  // `unit_price` pasa a ser siempre el precio efectivo de la línea (resuelto del catálogo local
  // cuando el frontend no lo manda). `client_unit_price` conserva sólo el precio que SÍ mandó el
  // cliente — pesable (importe de la etiqueta) o ítem independiente (precio libre) — porque es el
  // único que el sync debe reenviar a la nube: ver el comentario en POST /sales (local-server.js).
  try {
    db.run('ALTER TABLE sale_items ADD COLUMN client_unit_price REAL');
    // El ALTER no lanzó → la columna acaba de crearse, o sea que esta DB tiene filas anteriores al
    // fix. En ellas un unit_price > 0 sólo puede venir de un precio enviado por el cliente (las de
    // catálogo quedaron en 0: ése era el bug), así que sembrarlas con ese criterio preserva el
    // payload de sync de las ventas que quedaron pendientes de antes. Corre UNA sola vez.
    db.run('UPDATE sale_items SET client_unit_price = unit_price WHERE unit_price > 0');

    // Backfill de las filas que arrastran el bug (unit_price = 0 en ítems de catálogo). Se usa el
    // precio del catálogo local ACTUAL, que puede haber derivado respecto del que se cobró: es una
    // aproximación deliberada, porque la alternativa —dejar el 0— hace que una DEVOLUCIÓN offline
    // contra una de estas ventas reembolse $0 y el cierre le impute al cajero un faltante por el
    // importe completo. Errar por la deriva del precio es mucho menos que errar por el total.
    // client_unit_price queda NULL en estas filas, así que el sync las sigue omitiendo y el backend
    // recalcula desde su propio catálogo: el contrato con la nube no cambia.
    db.run(`
      UPDATE sale_items
         SET unit_price = (SELECT p.price FROM products p WHERE p.id = sale_items.product_id)
       WHERE unit_price = 0
         AND product_id IS NOT NULL
         AND EXISTS (SELECT 1 FROM products p WHERE p.id = sale_items.product_id)
    `);

    // Y recomputar el total de las ventas que la nube nunca vio: en las ya sincronizadas
    // total_amount se reconcilió con el autoritativo del backend (R4-#26/#43), pero una venta
    // 'pending' o 'needs_review' vale $0 localmente y nadie más la va a corregir. Se excluyen las
    // que tienen final_total (promociones) porque ahí el total no sale de la suma de las líneas.
    db.run(`
      UPDATE sales
         SET total_amount = (SELECT ROUND(SUM(si.quantity * si.unit_price), 2)
                               FROM sale_items si WHERE si.sale_local_id = sales.local_id)
       WHERE total_amount = 0
         AND sync_status IN ('pending', 'needs_review')
         AND COALESCE(final_total, 0) = 0
         AND EXISTS (SELECT 1 FROM sale_items si WHERE si.sale_local_id = sales.local_id)
    `);
  } catch (_) { /* column already exists */ }

  // v7: sólo se cachean URLs; los binarios permanecen en CloudFront y requieren conexión.
  const v7Columns = [
    "ALTER TABLE products ADD COLUMN image_url     TEXT",
    "ALTER TABLE products ADD COLUMN thumbnail_url TEXT",
  ];
  for (const stmt of v7Columns) {
    try { db.run(stmt); } catch (_) { /* column already exists */ }
  }

  // v8: trazabilidad de la Nota de Crédito de cada devolución. Antes de sincronizar se muestra
  // PENDING_SYNC; después se conserva el resultado autoritativo devuelto por el backend.
  const returnFiscalColumns = [
    "ALTER TABLE returns ADD COLUMN fiscal_status TEXT DEFAULT 'PENDING_SYNC'",
    'ALTER TABLE returns ADD COLUMN fiscal_message TEXT',
    'ALTER TABLE returns ADD COLUMN fiscal_invoice_id INTEGER',
    'ALTER TABLE returns ADD COLUMN fiscal_type TEXT',
    'ALTER TABLE returns ADD COLUMN fiscal_number TEXT',
    'ALTER TABLE returns ADD COLUMN fiscal_cae TEXT',
    'ALTER TABLE returns ADD COLUMN fiscal_cae_expiration TEXT',
    'ALTER TABLE returns ADD COLUMN fiscal_updated_at TEXT',
    'ALTER TABLE returns ADD COLUMN fiscal_retryable INTEGER DEFAULT 0',
  ];
  for (const stmt of returnFiscalColumns) {
    try { db.run(stmt); } catch (_) { /* column already exists */ }
  }

  // R4-#57: cerrar la ventana de tokens JWT legacy en texto plano (instalaciones previas al cifrado).
  applyMigration(9, 'bundle_sync_v2', () => {
    const columns = [
      'ALTER TABLE products ADD COLUMN stock_tracked INTEGER DEFAULT 1',
      'ALTER TABLE products ADD COLUMN cloud_quantity INTEGER DEFAULT 0',
      'ALTER TABLE products ADD COLUMN catalog_revision INTEGER DEFAULT 0',
      'ALTER TABLE products ADD COLUMN price_proof TEXT',
      'ALTER TABLE sale_items ADD COLUMN catalog_revision INTEGER',
      'ALTER TABLE sale_items ADD COLUMN price_proof TEXT',
    ];
    for (const stmt of columns) {
      try { db.run(stmt); } catch (_) { /* column already present */ }
    }
    // This migration runs exactly once, so every pre-v2 quantity is the last cloud baseline.
    db.run('UPDATE products SET cloud_quantity=quantity');
    db.run(`CREATE TABLE IF NOT EXISTS sync_outbox (
      sequence         INTEGER PRIMARY KEY AUTOINCREMENT,
      mutation_type    TEXT NOT NULL,
      source_table     TEXT NOT NULL,
      source_id        INTEGER NOT NULL,
      idempotency_key  TEXT NOT NULL,
      occurred_at      TEXT NOT NULL,
      payload_json     TEXT,
      payload_hash     TEXT,
      state            TEXT NOT NULL DEFAULT 'PENDING',
      attempts         INTEGER NOT NULL DEFAULT 0,
      next_retry_at    TEXT,
      last_error       TEXT,
      cloud_id         INTEGER,
      warning_code     TEXT,
      created_at       TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at       TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(mutation_type, idempotency_key)
    )`);
    db.run('CREATE INDEX IF NOT EXISTS idx_sync_outbox_due ON sync_outbox(state, next_retry_at, sequence)');
    db.run(`CREATE TABLE IF NOT EXISTS sync_state (
      client_id        INTEGER NOT NULL,
      sucursal_id      INTEGER NOT NULL,
      device_id        TEXT NOT NULL,
      cursor           TEXT,
      protocol_version INTEGER NOT NULL DEFAULT 2,
      last_success_at  TEXT,
      last_error       TEXT,
      PRIMARY KEY(client_id, sucursal_id)
    )`);

    db.run(`CREATE TRIGGER IF NOT EXISTS trg_outbox_sale_insert
      AFTER INSERT ON sales WHEN NEW.client_sale_uuid IS NOT NULL AND NEW.sync_status='pending'
      BEGIN
        INSERT OR IGNORE INTO sync_outbox
          (mutation_type, source_table, source_id, idempotency_key, occurred_at)
        VALUES ('SALE', 'sales', NEW.local_id, NEW.client_sale_uuid, NEW.sale_date);
      END`);
    db.run(`CREATE TRIGGER IF NOT EXISTS trg_outbox_return_insert
      AFTER INSERT ON returns WHEN NEW.client_return_uuid IS NOT NULL AND NEW.sync_status='pending'
      BEGIN
        INSERT OR IGNORE INTO sync_outbox
          (mutation_type, source_table, source_id, idempotency_key, occurred_at)
        VALUES ('RETURN', 'returns', NEW.local_id, NEW.client_return_uuid, NEW.return_date);
      END`);
    db.run(`CREATE TRIGGER IF NOT EXISTS trg_outbox_movement_insert
      AFTER INSERT ON cash_movements WHEN NEW.client_movement_uuid IS NOT NULL AND NEW.sync_status='pending'
      BEGIN
        INSERT OR IGNORE INTO sync_outbox
          (mutation_type, source_table, source_id, idempotency_key, occurred_at)
        VALUES ('CASH_MOVEMENT', 'cash_movements', NEW.local_id,
                NEW.client_movement_uuid, NEW.movement_date);
      END`);
    db.run(`CREATE TRIGGER IF NOT EXISTS trg_outbox_session_open
      AFTER INSERT ON cash_sessions WHEN NEW.client_session_uuid IS NOT NULL AND NEW.sync_status='pending'
      BEGIN
        INSERT OR IGNORE INTO sync_outbox
          (mutation_type, source_table, source_id, idempotency_key, occurred_at)
        VALUES ('CASH_SESSION_OPEN', 'cash_sessions', NEW.id,
                NEW.client_session_uuid, COALESCE(NEW.opening_time, datetime('now')));
      END`);
    db.run(`CREATE TRIGGER IF NOT EXISTS trg_outbox_session_close
      AFTER UPDATE OF status ON cash_sessions
      WHEN NEW.status='CLOSED' AND OLD.status!='CLOSED' AND NEW.client_session_uuid IS NOT NULL
        AND NEW.sync_status='pending'
      BEGIN
        INSERT OR IGNORE INTO sync_outbox
          (mutation_type, source_table, source_id, idempotency_key, occurred_at)
        VALUES ('CASH_SESSION_CLOSE', 'cash_sessions', NEW.id,
                NEW.client_session_uuid || ':close', COALESCE(NEW.closing_time, datetime('now')));
      END`);

    db.run(`INSERT OR IGNORE INTO sync_outbox
      (mutation_type, source_table, source_id, idempotency_key, occurred_at)
      SELECT 'SALE','sales',local_id,client_sale_uuid,sale_date FROM sales
       WHERE sync_status='pending' AND client_sale_uuid IS NOT NULL`);
    db.run(`INSERT OR IGNORE INTO sync_outbox
      (mutation_type, source_table, source_id, idempotency_key, occurred_at)
      SELECT 'RETURN','returns',local_id,client_return_uuid,return_date FROM returns
       WHERE sync_status='pending' AND client_return_uuid IS NOT NULL`);
    db.run(`INSERT OR IGNORE INTO sync_outbox
      (mutation_type, source_table, source_id, idempotency_key, occurred_at)
      SELECT 'CASH_MOVEMENT','cash_movements',local_id,client_movement_uuid,movement_date
        FROM cash_movements WHERE sync_status='pending' AND client_movement_uuid IS NOT NULL`);
    db.run(`INSERT OR IGNORE INTO sync_outbox
      (mutation_type, source_table, source_id, idempotency_key, occurred_at)
      SELECT 'CASH_SESSION_OPEN','cash_sessions',id,client_session_uuid,opening_time
        FROM cash_sessions WHERE sync_status='pending' AND client_session_uuid IS NOT NULL`);
    db.run(`INSERT OR IGNORE INTO sync_outbox
      (mutation_type, source_table, source_id, idempotency_key, occurred_at)
      SELECT 'CASH_SESSION_CLOSE','cash_sessions',id,client_session_uuid || ':close',closing_time
        FROM cash_sessions WHERE status='CLOSED' AND sync_status='pending'
         AND client_session_uuid IS NOT NULL`);
  });

  // v10: bind every durable mutation to the tenant/branch where it originated.  The source
  // rows already carried this information since v4, but persisting it on the frozen outbox row
  // prevents a later login/branch change from ever replaying that payload into another scope.
  applyMigration(10, 'sync_outbox_scope', () => {
    for (const stmt of [
      'ALTER TABLE sync_outbox ADD COLUMN client_id INTEGER',
      'ALTER TABLE sync_outbox ADD COLUMN sucursal_id INTEGER',
    ]) {
      try { db.run(stmt); } catch (_) { /* column already present */ }
    }

    db.run(`UPDATE sync_outbox SET
      client_id=CASE source_table
        WHEN 'sales' THEN (SELECT client_id FROM sales WHERE local_id=source_id)
        WHEN 'returns' THEN (SELECT client_id FROM returns WHERE local_id=source_id)
        WHEN 'cash_movements' THEN (SELECT client_id FROM cash_movements WHERE local_id=source_id)
        WHEN 'cash_sessions' THEN (SELECT client_id FROM cash_sessions WHERE id=source_id)
        ELSE client_id END,
      sucursal_id=CASE source_table
        WHEN 'sales' THEN (SELECT sucursal_id FROM sales WHERE local_id=source_id)
        WHEN 'returns' THEN (SELECT sucursal_id FROM returns WHERE local_id=source_id)
        WHEN 'cash_movements' THEN (SELECT sucursal_id FROM cash_movements WHERE local_id=source_id)
        WHEN 'cash_sessions' THEN (SELECT sucursal_id FROM cash_sessions WHERE id=source_id)
        ELSE sucursal_id END`);

    for (const trigger of [
      'trg_outbox_sale_insert', 'trg_outbox_return_insert', 'trg_outbox_movement_insert',
      'trg_outbox_session_open', 'trg_outbox_session_close',
    ]) db.run(`DROP TRIGGER IF EXISTS ${trigger}`);

    db.run(`CREATE TRIGGER trg_outbox_sale_insert
      AFTER INSERT ON sales WHEN NEW.client_sale_uuid IS NOT NULL AND NEW.sync_status='pending'
      BEGIN
        INSERT OR IGNORE INTO sync_outbox
          (mutation_type,source_table,source_id,idempotency_key,occurred_at,client_id,sucursal_id)
        VALUES ('SALE','sales',NEW.local_id,NEW.client_sale_uuid,NEW.sale_date,
                NEW.client_id,NEW.sucursal_id);
      END`);
    db.run(`CREATE TRIGGER trg_outbox_return_insert
      AFTER INSERT ON returns WHEN NEW.client_return_uuid IS NOT NULL AND NEW.sync_status='pending'
      BEGIN
        INSERT OR IGNORE INTO sync_outbox
          (mutation_type,source_table,source_id,idempotency_key,occurred_at,client_id,sucursal_id)
        VALUES ('RETURN','returns',NEW.local_id,NEW.client_return_uuid,NEW.return_date,
                NEW.client_id,NEW.sucursal_id);
      END`);
    db.run(`CREATE TRIGGER trg_outbox_movement_insert
      AFTER INSERT ON cash_movements WHEN NEW.client_movement_uuid IS NOT NULL AND NEW.sync_status='pending'
      BEGIN
        INSERT OR IGNORE INTO sync_outbox
          (mutation_type,source_table,source_id,idempotency_key,occurred_at,client_id,sucursal_id)
        VALUES ('CASH_MOVEMENT','cash_movements',NEW.local_id,NEW.client_movement_uuid,
                NEW.movement_date,NEW.client_id,NEW.sucursal_id);
      END`);
    db.run(`CREATE TRIGGER trg_outbox_session_open
      AFTER INSERT ON cash_sessions WHEN NEW.client_session_uuid IS NOT NULL AND NEW.sync_status='pending'
      BEGIN
        INSERT OR IGNORE INTO sync_outbox
          (mutation_type,source_table,source_id,idempotency_key,occurred_at,client_id,sucursal_id)
        VALUES ('CASH_SESSION_OPEN','cash_sessions',NEW.id,NEW.client_session_uuid,
                COALESCE(NEW.opening_time,datetime('now')),NEW.client_id,NEW.sucursal_id);
      END`);
    db.run(`CREATE TRIGGER trg_outbox_session_close
      AFTER UPDATE OF status ON cash_sessions
      WHEN NEW.status='CLOSED' AND OLD.status!='CLOSED' AND NEW.client_session_uuid IS NOT NULL
        AND NEW.sync_status='pending'
      BEGIN
        INSERT OR IGNORE INTO sync_outbox
          (mutation_type,source_table,source_id,idempotency_key,occurred_at,client_id,sucursal_id)
        VALUES ('CASH_SESSION_CLOSE','cash_sessions',NEW.id,NEW.client_session_uuid || ':close',
                COALESCE(NEW.closing_time,datetime('now')),NEW.client_id,NEW.sucursal_id);
      END`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_sync_outbox_scope_due
      ON sync_outbox(client_id,sucursal_id,state,next_retry_at,sequence)`);
  });

  // v11: keep branch catalogs side by side. A per-branch v2 cursor can resume without
  // accidentally showing the products left active by the branch visited immediately before it.
  applyMigration(11, 'product_catalog_scope', () => {
    for (const stmt of [
      'ALTER TABLE products ADD COLUMN client_id INTEGER',
      'ALTER TABLE products ADD COLUMN sucursal_id INTEGER',
    ]) {
      try { db.run(stmt); } catch (_) { /* column already present on fresh databases */ }
    }
    db.run(`UPDATE products SET
      client_id=COALESCE(client_id,(SELECT CAST(value AS INTEGER) FROM app_config WHERE key='client_id')),
      sucursal_id=COALESCE(sucursal_id,(SELECT CAST(value AS INTEGER) FROM app_config WHERE key='sucursal_id'))`);
    db.run('CREATE INDEX IF NOT EXISTS idx_products_scope_active ON products(client_id,sucursal_id,active,name)');
  });

  // v12: an opening which already returned a cloud_id was acknowledged online and must not
  // remain queued for replay. Old builds marked every local mirror as pending, which could
  // re-open an existing shift when the server later enabled bundle v2.
  applyMigration(12, 'acknowledge_online_cash_session_open', () => {
    db.run(`DELETE FROM sync_outbox
      WHERE mutation_type='CASH_SESSION_OPEN' AND source_table='cash_sessions'
        AND source_id IN (SELECT id FROM cash_sessions WHERE status='OPEN' AND cloud_id IS NOT NULL)`);
    db.run(`UPDATE cash_sessions
      SET sync_status='synced', synced_at=COALESCE(synced_at,datetime('now','localtime')), sync_error=NULL
      WHERE status='OPEN' AND cloud_id IS NOT NULL AND sync_status='pending'`);
  });

  _purgeLegacyPlaintextTokens();
  applyMigration(13, 'snapshot_staging', () => {
    db.run('ALTER TABLE sync_state ADD COLUMN snapshot_in_progress INTEGER NOT NULL DEFAULT 0');
    db.run(`CREATE TABLE sync_snapshot_changes (
      client_id INTEGER NOT NULL, sucursal_id INTEGER NOT NULL,
      entity_type TEXT NOT NULL, entity_id INTEGER NOT NULL, change_json TEXT NOT NULL,
      PRIMARY KEY(client_id,sucursal_id,entity_type,entity_id))`);
    db.run(`CREATE TABLE expense_categories (
      id INTEGER NOT NULL, client_id INTEGER NOT NULL, sucursal_id INTEGER NOT NULL,
      name TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY(client_id,sucursal_id,id))`);
    db.run('ALTER TABLE sales ADD COLUMN local_request_hash TEXT');
  });

  // Additive migration for existing v2 installations; never change an already applied migration.
  applyMigration(14, 'product_wholesale_pricing', () => {
    for (const statement of [
      'ALTER TABLE products ADD COLUMN wholesale_enabled INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE products ADD COLUMN wholesale_configured INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE products ADD COLUMN wholesale_price REAL',
      'ALTER TABLE products ADD COLUMN wholesale_minimum_quantity INTEGER',
      'ALTER TABLE products ADD COLUMN wholesale_price_proof TEXT',
      'ALTER TABLE sale_items ADD COLUMN wholesale_minimum_quantity INTEGER',
      'ALTER TABLE sales ADD COLUMN product_pricing_version INTEGER',
    ]) db.run(statement);
  });

  applyMigration(15, 'purchase_receipts_and_provisional_products', () => {
    for (const statement of [
      'ALTER TABLE products ADD COLUMN client_product_uuid TEXT',
      'ALTER TABLE products ADD COLUMN cost_pending INTEGER NOT NULL DEFAULT 0',
      "ALTER TABLE products ADD COLUMN pricing_mode TEXT NOT NULL DEFAULT 'MANUAL'",
      'ALTER TABLE products ADD COLUMN target_markup_percent REAL',
      'ALTER TABLE sale_items ADD COLUMN client_product_uuid TEXT',
      'ALTER TABLE sale_items ADD COLUMN unit_cost_at_sale REAL',
      'ALTER TABLE sale_items ADD COLUMN cost_pending INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE return_items ADD COLUMN client_product_uuid TEXT',
    ]) db.run(statement);
    db.run('CREATE UNIQUE INDEX idx_product_client_uuid ON products(client_id,sucursal_id,client_product_uuid)');
    db.run(`CREATE TABLE purchase_receipts (
      local_id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT NOT NULL, client_id INTEGER NOT NULL,
      sucursal_id INTEGER NOT NULL, employee_id INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'DRAFT',
      draft_json TEXT, request_json TEXT, request_hash TEXT, receipt_json TEXT NOT NULL,
      sync_status TEXT NOT NULL DEFAULT 'pending', sync_error TEXT, remote_version INTEGER,
      created_at TEXT NOT NULL, synced_at TEXT,
      UNIQUE(client_id,sucursal_id,uuid))`);
    db.run(`CREATE TABLE purchase_receipt_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT, receipt_local_id INTEGER NOT NULL REFERENCES purchase_receipts(local_id),
      uuid TEXT NOT NULL, product_id INTEGER, client_product_uuid TEXT, quantity INTEGER NOT NULL,
      UNIQUE(receipt_local_id,uuid))`);
    db.run('CREATE INDEX idx_receipt_line_product ON purchase_receipt_lines(product_id,receipt_local_id)');
    db.run(`CREATE TABLE purchase_receipt_amendments (
      local_id INTEGER PRIMARY KEY AUTOINCREMENT, receipt_local_id INTEGER NOT NULL REFERENCES purchase_receipts(local_id),
      uuid TEXT NOT NULL, client_id INTEGER NOT NULL, sucursal_id INTEGER NOT NULL, employee_id INTEGER NOT NULL,
      payload_json TEXT NOT NULL, payload_hash TEXT NOT NULL,
      sync_status TEXT NOT NULL DEFAULT 'pending', sync_error TEXT, created_at TEXT NOT NULL,
      UNIQUE(client_id,sucursal_id,uuid))`);
    db.run(`CREATE TABLE product_client_references (
      client_id INTEGER NOT NULL, sucursal_id INTEGER NOT NULL, client_product_uuid TEXT NOT NULL,
      local_product_id INTEGER NOT NULL, remote_product_id INTEGER,
      PRIMARY KEY(client_id,sucursal_id,client_product_uuid))`);
  });
  applyMigration(16, 'purchase_receipt_price_references', () => {
    db.run('ALTER TABLE products ADD COLUMN pending_price_receipt_uuid TEXT');
    db.run('ALTER TABLE sale_items ADD COLUMN receipt_price_uuid TEXT');
  });
  applyMigration(17, 'receipt_corrections_and_stock_warnings', () => {
    db.run('ALTER TABLE products ADD COLUMN pricing_revision INTEGER NOT NULL DEFAULT 0');
    db.run('ALTER TABLE sale_items ADD COLUMN stock_before INTEGER');
    db.run("ALTER TABLE purchase_receipt_amendments ADD COLUMN kind TEXT NOT NULL DEFAULT 'AMOUNTS'");
    db.run('ALTER TABLE purchase_receipt_amendments ADD COLUMN result_json TEXT');
    db.run(`CREATE TABLE purchase_receipt_correction_deltas (
      amendment_id INTEGER NOT NULL REFERENCES purchase_receipt_amendments(local_id),
      product_id INTEGER NOT NULL, client_product_uuid TEXT, delta INTEGER NOT NULL,
      PRIMARY KEY(amendment_id,product_id))`);
    db.run(`CREATE TRIGGER product_pricing_revision AFTER UPDATE OF cost,price,cost_pending,cost_derived,pricing_mode,target_markup_percent ON products
      WHEN NEW.pricing_revision=OLD.pricing_revision AND (NEW.cost IS NOT OLD.cost OR NEW.price IS NOT OLD.price OR NEW.cost_pending IS NOT OLD.cost_pending OR NEW.cost_derived IS NOT OLD.cost_derived OR NEW.pricing_mode IS NOT OLD.pricing_mode OR NEW.target_markup_percent IS NOT OLD.target_markup_percent)
      BEGIN UPDATE products SET pricing_revision=OLD.pricing_revision+(NEW.cost IS NOT OLD.cost)+(NEW.price IS NOT OLD.price)+(NEW.cost_pending IS NOT OLD.cost_pending)+(NEW.cost_derived IS NOT OLD.cost_derived)+(NEW.pricing_mode IS NOT OLD.pricing_mode)+(NEW.target_markup_percent IS NOT OLD.target_markup_percent) WHERE id=NEW.id; END`);
  });
  applyMigration(18, 'sale_items_scale_label', () => {
    db.run('ALTER TABLE sale_items ADD COLUMN scale_label TEXT');
  });

}

function applyMigration(version, name, migrate) {
  const exists = get('SELECT version FROM schema_migrations WHERE version=?', [version]);
  if (exists) return;
  db.run('BEGIN');
  try {
    migrate();
    db.run('INSERT INTO schema_migrations(version,name) VALUES (?,?)', [version, name]);
    db.run('COMMIT');
  } catch (error) {
    try { db.run('ROLLBACK'); } catch (_) { /* no-op */ }
    throw error;
  }
}

// ── Helper wrappers ──────────────────────────────────────

function all(sql, params = []) {
  const stmt = db.prepare(sql);
  if (params.length) stmt.bind(params);
  const rows = [];
  while (stmt.step()) rows.push(stmt.getAsObject());
  stmt.free();
  return rows;
}

function get(sql, params = []) {
  const stmt = db.prepare(sql);
  if (params.length) stmt.bind(params);
  let row = null;
  if (stmt.step()) row = stmt.getAsObject();
  stmt.free();
  return row;
}

function run(sql, params = []) {
  db.run(sql, params);
  const changes = db.getRowsModified();
  const r = get('SELECT last_insert_rowid() AS id');
  saveSoon();
  return { changes, lastId: r ? Number(r.id) : 0 };
}

function exec(sql) {
  db.run(sql);
  saveSoon();
}

// Atomic unit of work. sql.js does not support nested transactions, so a
// transaction() called while another is active simply joins the outer one.
// On success the change set is flushed to disk synchronously (durable);
// on error everything is rolled back. Use this to wrap any mutation that
// spans more than one table (sale + items + payments + stock, etc.).
let _inTx = false;
function transaction(fn) {
  if (_maintenanceLocked) throw new Error('El POS se está preparando para actualizar');
  if (_inTx) return fn();
  // sql.js COMMIT only commits memory. Keep the previous image until the atomic
  // encrypted file replacement succeeds, so a failed fsync cannot leave a ghost sale.
  const previous = db.export();
  db.run('PRAGMA foreign_keys = ON');
  const previousSequence = Number(get('SELECT COALESCE(MAX(sequence),0) n FROM sync_outbox').n);
  _inTx = true;
  db.run('BEGIN');
  try {
    const result = fn();
    if (result && typeof result.then === 'function') throw new Error('La transacción debe ser síncrona');
    require('./sync-bundle-v2').freezeNewMutations(getDb(), previousSequence);
    db.run('COMMIT');
    _persist(true);
    db.run('PRAGMA foreign_keys = ON');
    _inTx = false;
    return result;
  } catch (e) {
    try { db.run('ROLLBACK'); } catch (_) { /* nothing to roll back */ }
    const Database = db.constructor;
    db.close();
    db = new Database(previous);
    db.run('PRAGMA foreign_keys = ON');
    _inTx = false;
    throw e;
  }
}

// ── Public API ───────────────────────────────────────────

function getDb() {
  if (!db) throw new Error('Database not initialized');
  return { all, get, run, exec, transaction, save: _persist };
}

function setMaintenanceLock(locked) {
  _maintenanceLocked = !!locked;
}

function checkDatabaseIntegrity() {
  if (!db) throw new Error('Database not initialized');
  const result = get('PRAGMA integrity_check');
  const value = result ? Object.values(result)[0] : null;
  if (String(value).toLowerCase() !== 'ok') {
    throw new Error(`SQLite integrity_check: ${value || 'sin respuesta'}`);
  }
  _persist(true);
  return true;
}

function closeDatabase() {
  if (_saveTimer) { clearTimeout(_saveTimer); _saveTimer = null; }
  if (db) { _persist(); db.close(); db = null; }
}

function backupDatabaseForUpdate(targetVersion) {
  if (!db) throw new Error('Database not initialized');
  _persist(true);
  if (!dbPath || !fs.existsSync(dbPath)) return null;

  const safeVersion = String(targetVersion || 'unknown').replace(/[^0-9A-Za-z.-]/g, '_');
  const backupDir = path.join(getPlatform().userDataPath(), 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const backupPath = path.join(backupDir, `pre-update-${safeVersion}-${Date.now()}.db`);
  fs.copyFileSync(dbPath, backupPath);

  const sourceHash = crypto.createHash('sha256').update(fs.readFileSync(dbPath)).digest('hex');
  const backupHash = crypto.createHash('sha256').update(fs.readFileSync(backupPath)).digest('hex');
  if (sourceHash !== backupHash) {
    try { fs.unlinkSync(backupPath); } catch (_) { /* best effort */ }
    throw new Error('El backup no coincide con la base local');
  }

  const backups = fs.readdirSync(backupDir)
    .filter((name) => /^pre-update-.*\.db$/.test(name))
    .map((name) => ({ name, mtime: fs.statSync(path.join(backupDir, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  for (const stale of backups.slice(3)) {
    fs.unlinkSync(path.join(backupDir, stale.name));
  }
  console.log('[DB] Pre-update backup created at', backupPath);
  return backupPath;
}

module.exports = {
  initDatabase, getDb, closeDatabase, backupDatabaseForUpdate,
  checkDatabaseIntegrity, setMaintenanceLock,
};
