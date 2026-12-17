// ============================================================
// Nuventa POS — Electron Main Process
// Loads the REAL web frontend (/login) in BrowserWindow.
// Intercepts /api/* via protocol.handle() → backend directly,
// bypassing the Next.js proxy (which doesn't work in Electron).
// Watches sessionStorage for auth tokens → saves locally for
// offline auth + sync.
// ============================================================
const { app, BrowserWindow, ipcMain, dialog, session, Menu, net, shell, powerSaveBlocker } = require('electron');
const path = require('path');
const fs   = require('fs');
// Must run before any module opens the config, SQLite or a persistent session.
require('./qa-environment').initializeQaEnvironment(app);
const configStore = require('./config-store');
const {
  initDatabase, getDb, closeDatabase, backupDatabaseForUpdate,
  checkDatabaseIntegrity, setMaintenanceLock,
} = require('./database');
const { apiClient } = require('./api-client');
const { authService } = require('./auth-service');
const { startLocalServer, stopLocalServer, getServerPort, loginEvents } = require('./local-server');
const sessionController = require('./session-controller');
const {
  applyActiveBranch, getCachedToken, checkOnlineStatus, startOnlineCheck,
  stopOnlineCheck, handleTokenCaptured, handleTokenCleared,
} = sessionController;
const imageCache = require('./image-cache');
const { createUpdateService } = require('./update-service');
const { isMicrosoftStoreDistribution } = require('./distribution');
const { PrinterService } = require('./printer-service');

let mainWindow = null;
let syncService = null;
let updateService = null;
let printerService = null;
let tokenWatcherTimer = null;
let lastKnownToken = null;
let loggedOut = false; // set on logout to block token re-injection on next page load
let sessionRevocationInProgress = false;
let installQuitInProgress = false;
let displaySleepBlockerId = null;

// ── Enlarge cache ────────────────────────────────────────
app.commandLine.appendSwitch('disk-cache-size', '524288000'); // 500 MB

// ── Helpers ──────────────────────────────────────────────

function getWebAppHost() {
  try { return new URL(configStore.get('webAppUrl')).host; }
  catch { return 'www.nuventa.com.ar'; }
}

function getEffectiveBackendUrl() {
  const backendUrl = configStore.get('backendApiUrl');
  if (backendUrl) return backendUrl.replace(/\/+$/, '');
  return configStore.get('webAppUrl').replace(/\/+$/, '');
}

// ── D03/D04/D05: confianza de orígenes (navegación, window.open, IPC) ──
// Orígenes confiables: el servidor local (loopback), el dominio Nuventa, el webAppUrl configurado y la
// página de fallback local (file:). Cualquier otro destino se considera externo/no confiable.
function isTrustedFrameUrl(frameUrl) {
  try {
    const u = new URL(frameUrl);
    if (u.protocol === 'file:') {
      // R4-#45: NO confiar en CUALQUIER file:// (un HTML local malicioso heredaría preload + token y
      // pasaría todos los IPC). Solo archivos DENTRO del directorio empaquetado `renderer/`.
      try {
        const rendererDir = path.normalize(path.join(__dirname, '..', 'renderer')) + path.sep;
        let p = decodeURIComponent(u.pathname);
        if (process.platform === 'win32') p = p.replace(/^\//, '');
        const filePath = path.normalize(p);
        return filePath.toLowerCase().startsWith(rendererDir.toLowerCase());
      } catch { return false; }
    }
    const host = u.hostname;
    if (host === '127.0.0.1' || host === 'localhost') return true;
    if (host === 'nuventa.com.ar' || host.endsWith('.nuventa.com.ar')) return true;
    try {
      const cfg = new URL(configStore.get('webAppUrl'));
      if (u.origin === cfg.origin) return true;
    } catch { /* webAppUrl mal formado */ }
    return false;
  } catch { return false; }
}

// D05: valida que un mensaje IPC venga de un frame confiable (no de una página externa cargada por
// error en la ventana privilegiada). Evita que un sitio atacante invoque login/logout/sync/credenciales.
function isTrustedSender(event) {
  const frame = event && event.senderFrame;
  return frame ? isTrustedFrameUrl(frame.url) : false;
}

/** Wipes the cached token (session-controller) and the token watcher state. */
function clearLocalToken() {
  sessionController.clearLocalToken();
  lastKnownToken = null;
}

async function requestUpdateInstallation() {
  if (!updateService) return { success: false };
  return updateService.confirmInstallation(async () => {
    const result = await dialog.showMessageBox(mainWindow, {
      type: 'info', title: 'Actualizar Nuventa POS',
      message: 'Seleccioná “Sí” o “Aceptar” en el aviso de Windows',
      detail: 'Nuventa se reiniciará para actualizarse.',
      buttons: ['Continuar y actualizar', 'Ahora no'],
      defaultId: 1, cancelId: 1, noLink: true,
    });
    return result.response === 0;
  }, installReadyUpdate);
}

async function confirmLogoutWithUpdate() {
  if (!updateService) return true;
  return updateService.confirmLogout(async () => {
    const result = await dialog.showMessageBox(mainWindow, {
      type: 'info', title: 'Actualización pendiente',
      message: 'Actualizá el programa antes de cerrar el programa',
      buttons: ['Actualizar ahora', 'Cerrar sesión de todos modos', 'Cancelar'],
      defaultId: 0, cancelId: 2, noLink: true,
    });
    return result.response;
  }, requestUpdateInstallation);
}

async function installReadyUpdate() {
  if (!updateService || updateService.getStatus().state !== 'ready') {
    return { success: false, error: 'No hay una actualización lista para instalar.' };
  }
  setMaintenanceLock(true);
  const prepared = await updateService.prepareInstallation(async (version) => {
    if (syncService) {
      syncService.stop();
      if (!await syncService.drain(3000)) throw new Error('Todavía hay una sincronización en curso. Reintentá en unos segundos.');
    }
    checkDatabaseIntegrity();
    const backup = backupDatabaseForUpdate(version);
    if (!backup) throw new Error('No se pudo crear el backup previo');
  });
  if (!prepared) {
    setMaintenanceLock(false);
    if (syncService && apiClient.token) syncService.start();
    return { success: false, error: updateService.getStatus().error };
  }

  stopOnlineCheck();
  stopTokenWatcher();
  // Keep the paused local services available until Electron actually quits.
  // An emitted installer error can then recover without changing the local port.
  installQuitInProgress = true;
  if (updateService.installDownloadedUpdate()) return { success: true };
  installQuitInProgress = false;

  // No service was destroyed: release maintenance and resume on launch failure.
  try {
    setMaintenanceLock(false);
    startOnlineCheck();
    startTokenWatcher();
    if (syncService && apiClient.token) syncService.start();
  } catch (error) {
    console.error('[UPDATER] No se pudo reabrir el POS después del fallo:', error.message);
  }
  return { success: false, error: updateService.getStatus().error || 'No se pudo iniciar el instalador.' };
}

// ── API Interception ─────────────────────────────────────
// Uses Electron's protocol.handle() to transparently proxy
// /api/* requests to the backend. The browser sees responses
// as same-origin → NO CORS issues, NO preflight problems.
// This replaces the Next.js rewrites proxy that doesn't
// exist inside Electron.

function setupApiInterception() {
  const webUrl = configStore.get('webAppUrl');
  const backendUrl = getEffectiveBackendUrl();
  const webHost = getWebAppHost();
  const backendHost = new URL(backendUrl).host; // e.g. 'localhost:8080'
  const webOrigin = new URL(webUrl).origin;
  const backendOrigin = new URL(backendUrl).origin;
  const needsRedirect = webOrigin !== backendOrigin;
  const webProtocol = new URL(webUrl).protocol.replace(':', ''); // 'http' or 'https'

  console.log(`[INTERCEPT] Web: ${webOrigin}, Backend: ${backendOrigin}`);
  console.log(`[INTERCEPT] Protocol: ${webProtocol}, Redirect needed: ${needsRedirect}`);

  session.defaultSession.protocol.handle(webProtocol, async (request) => {
    const url = new URL(request.url);

    // LOCAL-FIRST: ALL /api/* requests from the renderer are served by the
    // local HTTP server — regardless of which host the frontend addresses.
    // This catches:
    //   1. Relative /api/* (host = 127.0.0.1:{port}, same as static server)
    //   2. Requests to webHost (e.g. localhost:3000 in dev)
    //   3. Requests to backendHost (e.g. localhost:8080 — baked into static
    //      builds by NEXT_PUBLIC_API_URL in .env.local)
    // The sync service (main process fetch) is NOT affected by protocol.handle.
    const isRendererApiCall = url.pathname.startsWith('/api/') &&
      (url.host === webHost || url.host === backendHost || url.hostname === '127.0.0.1');

    if (isRendererApiCall) {
      const localPort = getServerPort();
      if (localPort) {
        const targetUrl = `http://127.0.0.1:${localPort}${url.pathname}${url.search}`;
        const fetchOpts = {
          method: request.method,
          headers: Object.fromEntries(request.headers.entries()),
          bypassCustomProtocolHandlers: true,
        };
        if (request.body) {
          fetchOpts.body = request.body;
          fetchOpts.duplex = 'half';
        }
        return net.fetch(targetUrl, fetchOpts);
      }
    }

    // Everything else: pass through — MUST use bypassCustomProtocolHandlers to
    // avoid re-triggering this handler and causing infinite recursion (blank page).
    const passthroughOpts = {
      method: request.method,
      headers: Object.fromEntries(request.headers.entries()),
      bypassCustomProtocolHandlers: true,
    };
    if (request.body) {
      passthroughOpts.body = request.body;
      passthroughOpts.duplex = 'half';
    }
    return net.fetch(request.url, passthroughOpts);
  });
}

// ── Token Watcher ────────────────────────────────────────
// Polls sessionStorage for the auth token every 2s.
// When a NEW token appears → save user data locally + start sync.
// When token disappears  → stop sync (user logged out).

function startTokenWatcher() {
  if (tokenWatcherTimer) return;
  console.log('[TOKEN] Watcher started');

  tokenWatcherTimer = setInterval(async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try {
      const token = await mainWindow.webContents.executeJavaScript(
        "sessionStorage.getItem('token')", true
      );

      if (token && token !== 'null' && token.length > 20) {
        if (token !== lastKnownToken) {
          console.log('[TOKEN] New token detected');
          lastKnownToken = token;
          await handleTokenCaptured(token);
        }
      } else if (lastKnownToken) {
        console.log('[TOKEN] Token cleared — user logged out');
        lastKnownToken = null;
        handleTokenCleared();
      }
    } catch { /* page not ready or navigating */ }
  }, 2000);
}

function stopTokenWatcher() {
  if (tokenWatcherTimer) {
    clearInterval(tokenWatcherTimer);
    tokenWatcherTimer = null;
  }
}

// ── IPC Handlers ─────────────────────────────────────────

function registerIpcHandlers() {
  let tiendanubeAuthorization = null;
  ipcMain.handle('tiendanube:authorize', async (event, authorizeUrl) => {
    if (!isTrustedSender(event) || event.sender !== mainWindow?.webContents || !apiClient.token)
      throw new Error('Iniciá sesión para vincular Tiendanube.');
    if (tiendanubeAuthorization) throw new Error('Ya hay una vinculación en curso.');
    const epoch = apiClient.authEpoch;
    try {
      tiendanubeAuthorization = require('./tiendanube-oauth').authorizeTiendanube({ BrowserWindow,
        parent: mainWindow, authorizeUrl, webAppUrl: configStore.get('webAppUrl') });
      const result = await tiendanubeAuthorization;
      if (epoch !== apiClient.authEpoch) throw new Error('La sesión cambió durante la vinculación. Reintentá.');
      return result;
    } finally { tiendanubeAuthorization = null; }
  });
  // Environment info — D05: solo a frames confiables (no exponer URLs internas a páginas externas).
  ipcMain.handle('config:get-env', (event) => {
    if (!isTrustedSender(event)) return {};
    return {
      env: configStore.getEnvName(),
      isDev: configStore.isDev(),
      webAppUrl: configStore.get('webAppUrl'),
      backendApiUrl: configStore.get('backendApiUrl'),
    };
  });

  // Synchronous: provide cached token to preload (runs before page scripts)
  ipcMain.on('auth:get-cached-token-sync', (event) => {
    if (!isTrustedSender(event)) { event.returnValue = ''; return; } // D05
    // If the user just logged out, never re-inject the token even if the DB
    // clear is still in-flight (race condition between IPC messages and nav).
    if (loggedOut) {
      loggedOut = false; // reset for next legitimate login
      event.returnValue = '';
      return;
    }
    event.returnValue = getCachedToken() || '';
  });

  // Synchronous version — called via sendSync so removeItem() blocks until
  // loggedOut=true is set.  This eliminates the race with auth:get-cached-token-sync
  // that fired on the next page load before the async IPC was processed.
  ipcMain.on('auth:token-removed-sync', (event) => {
    if (!isTrustedSender(event)) { event.returnValue = false; return; } // D05
    console.log('[AUTH] Token removed by web page (sync) — clearing local DB token');
    loggedOut = true;
    clearLocalToken();
    event.returnValue = true; // required for sendSync to unblock renderer
  });

  // Async fallback (legacy — kept in case sendSync fails)
  ipcMain.on('auth:token-removed', (event) => {
    if (!isTrustedSender(event)) return; // D05
    console.log('[AUTH] Token removed by web page — clearing local DB token');
    loggedOut = true;
    clearLocalToken();
  });

  // Offline login handler (fallback page only)
  ipcMain.handle('auth:offline-login', async (event, email, password) => {
    if (!isTrustedSender(event)) return { success: false, error: 'Origen no autorizado.' }; // D05
    apiClient.setBaseUrl(getEffectiveBackendUrl());
    const result = await authService.login(email, password, {
      onStatus: (status) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('auth:login-status', status);
        }
      },
    });

    if (result.success && !result.isOffline) {
      // Online login succeeded from fallback → transition to web app
      const webUrl = configStore.get('webAppUrl').replace(/\/+$/, '');
      lastKnownToken = result.token; // prevent re-capture
      setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          // P2-09: serializar con JSON.stringify produce un literal JS correctamente escapado,
          // en vez de armar el string a mano (que no cubre saltos de línea, </script>, etc.).
          mainWindow.webContents.executeJavaScript(
            `sessionStorage.setItem('token', ${JSON.stringify(result.token)})`, true
          ).catch(() => {});
          mainWindow.loadURL(webUrl + '/');
          if (syncService && !syncService._timer) syncService.start();
        }
      }, 500);
    }
    return result;
  });

  // Manual logout (called via nuventaAuth.logout() from the web page or fallback)
  // Only clears the token + sets the loggedOut flag.  Does NOT navigate — the
  // renderer handles navigation after the IPC response lands, avoiding the race
  // where loadURL tears down the page before the promise resolves.
  ipcMain.handle('auth:logout', async (event) => {
    if (!isTrustedSender(event)) return false; // D05
    loggedOut = true;
    clearLocalToken(); // wipes DB token + stops sync
    return true;
  });

  ipcMain.handle('auth:set-active-branch', async (event, sucursalId) => {
    if (!isTrustedSender(event)) return { success: false, error: 'Origen no autorizado.' }; // D05
    try {
      return await applyActiveBranch(sucursalId);
    } catch (err) {
      console.error('[AUTH] No se pudo actualizar la sucursal activa:', err.message);
      return { success: false, error: 'No se pudo activar la sucursal seleccionada.' };
    }
  });

  // ── Sync IPC ─────────────────────────────────────────

  ipcMain.handle('sync:force', async (event) => {
    if (!isTrustedSender(event)) return { success: false, error: 'Origen no autorizado.' }; // D05
    if (!syncService) return { success: false, error: 'Sync service not initialized' };
    try {
      await syncService.forceSync();
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('sync:status', () => {
    if (!syncService) return { syncing: false, pendingTotal: 0, lastSyncAt: null };
    try {
      return syncService.getStatus();
    } catch {
      return { syncing: false, pendingTotal: 0, lastSyncAt: null };
    }
  });

  ipcMain.handle('updater:status', (event) => {
    if (!isTrustedSender(event) || !updateService) return { state: 'disabled' };
    return updateService.getStatus();
  });

  ipcMain.handle('updater:check', async (event) => {
    if (!isTrustedSender(event) || !updateService) return { state: 'disabled' };
    return updateService.checkForUpdates({ force: true });
  });

  ipcMain.handle('updater:retry', async (event) => {
    if (!isTrustedSender(event) || !updateService) return { state: 'disabled' };
    return updateService.retry();
  });

  ipcMain.handle('updater:install', async (event) => {
    if (!isTrustedSender(event) || !updateService) return { success: false, error: 'Origen no autorizado.' };
    return requestUpdateInstallation();
  });

  ipcMain.handle('updater:before-logout', async (event) => {
    if (!isTrustedSender(event)) return false;
    return confirmLogoutWithUpdate();
  });

  ipcMain.handle('updater:defer', (event) => {
    if (!isTrustedSender(event) || !updateService) return { state: 'disabled' };
    return updateService.defer();
  });

  ipcMain.handle('updater:open-store', async (event) => {
    if (!isTrustedSender(event)) return false;
    await shell.openExternal('ms-windows-store://pdp/?productid=9MWQ82CX7C5B');
    return true;
  });

  ipcMain.handle('diagnostics:export', async (event) => {
    if (!isTrustedSender(event)) return { success: false, error: 'Origen no autorizado.' };
    const sync = syncService ? syncService.getStatus() : {};
    const update = updateService ? updateService.diagnostics() : {};
    const result = await dialog.showSaveDialog(mainWindow, {
      title: 'Exportar diagnóstico de Nuventa POS',
      defaultPath: `nuventa-pos-diagnostico-${new Date().toISOString().slice(0, 10)}.json`,
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (result.canceled || !result.filePath) return { success: false, canceled: true };
    fs.writeFileSync(result.filePath, JSON.stringify({
      generatedAt: new Date().toISOString(),
      appVersion: app.getVersion(),
      distribution: isMicrosoftStoreDistribution() ? 'store' : 'direct',
      sync, update,
    }, null, 2));
    return { success: true };
  });

  // ── Printer IPC ──────────────────────────────────────────
  // V2 centraliza configuración local, cola, tickets y PDFs en PrinterService.
  // Los tres handlers legacy se conservan para frontends empacados con una versión anterior.

  ipcMain.handle('printer:list', async (event) => {
    if (!isTrustedSender(event)) return []; // D05
    try {
      return await printerService.listPrinters(event.sender);
    } catch (err) {
      console.error('[PRINTER] list error:', err.message);
      return [];
    }
  });

  ipcMain.handle('printer:get-selected', (event) => {
    if (!isTrustedSender(event)) return null; // D05
    return printerService.getConfig().selectedPrinter;
  });

  ipcMain.handle('printer:set-selected', (event, name) => {
    if (!isTrustedSender(event)) return false; // D05
    try {
      const current = printerService.getConfig();
      printerService.saveConfig({ ...current, selectedPrinter: name || null });
      return true;
    } catch {
      return false;
    }
  });

  ipcMain.handle('printer:get-state', async (event) => {
    if (!isTrustedSender(event)) return { version: 2, readiness: 'UNAUTHORIZED', printers: [] };
    return printerService.getState(event.sender);
  });

  ipcMain.handle('printer:open-settings', async (event) => {
    if (!isTrustedSender(event)) return { success: false, error: 'Origen no autorizado.' };
    try {
      await shell.openExternal('ms-settings:printers');
      return { success: true };
    } catch (error) { return { success: false, error: error.message }; }
  });

  ipcMain.handle('printer:save-config', async (event, config) => {
    if (!isTrustedSender(event)) return { success: false, error: 'Origen no autorizado.' };
    try {
      if (config?.selectedPrinter) {
        const printers = await printerService.listPrinters(event.sender);
        if (!printers.some((p) => p.name === config.selectedPrinter)) {
          return { success: false, error: 'La impresora ya no aparece en Windows. Volvé a buscarla.' };
        }
      }
      return { success: true, config: printerService.saveConfig(config) };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('printer:print-pdf', async (event, bytes, opts = {}) => {
    if (!isTrustedSender(event)) return { success: false, error: 'Origen no autorizado.' }; // D05
    return printerService.printPdf(event.sender, bytes, opts);
  });

  ipcMain.handle('printer:print-ticket', async (event, ticket, opts = {}) => {
    if (!isTrustedSender(event)) return { success: false, state: 'FAILED', error: 'Origen no autorizado.' };
    return printerService.printTicket(event.sender, ticket, opts);
  });
}

// ── Main Window ──────────────────────────────────────────

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: configStore.get('windowWidth'),
    height: configStore.get('windowHeight'),
    minWidth: 1024,
    minHeight: 700,
    title: 'Nuventa POS',
    autoHideMenuBar: true,
    icon: path.join(__dirname, '..', '..', 'assets', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // D07: DevTools solo en dev. En prod F12/menú quedan inertes (no se puede abrir el inspector
      // para copiar el JWT de sessionStorage o llamar la API local saltando la UI).
      devTools: configStore.isDev(),
    },
  });

  // Avoid MaxListenersExceededWarning from protocol.handle() + web content
  mainWindow.webContents.setMaxListeners(50);

  // D04: denegar window.open / target=_blank. Los enlaces externos se abren en el navegador del SO
  // (no en una ventana Electron que heredaría el preload + token inyectado).
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url) && !isTrustedFrameUrl(url)) {
      shell.openExternal(url).catch(() => {});
    } else if (isTrustedFrameUrl(url)) {
      shell.openExternal(url).catch(() => {});
    }
    return { action: 'deny' };
  });

  // ── Detect navigation to /login → treat as logout ──────────────────────
  // With contextIsolation:true the preload's sessionStorage.removeItem
  // override does NOT reach the renderer, so the IPC interception never
  // fires.  Instead we detect when the renderer navigates to /login and
  // proactively clear the cached token so the preload won't re-inject it.
  mainWindow.webContents.on('will-navigate', (event, url) => {
    // D03: allowlist de navegación. La ventana privilegiada (con preload + token) solo puede navegar a
    // orígenes confiables (loopback / Nuventa / webAppUrl / file). Un link/redirect/MITM a un sitio
    // externo se bloquea y, si es http(s), se abre en el navegador del SO.
    if (!isTrustedFrameUrl(url)) {
      event.preventDefault();
      console.warn('[NAV] Navegación bloqueada a origen no confiable:', url);
      if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
      return;
    }
    try {
      const dest = new URL(url);
      if (dest.pathname === '/login' || dest.pathname === '/login/') {
        console.log('[AUTH] Navigation to /login detected — clearing local token');
        loggedOut = true;
        clearLocalToken();
      }
    } catch { /* malformed URL — ignore */ }
  });

  // D03: bloquear también redirecciones (will-redirect) hacia orígenes no confiables.
  mainWindow.webContents.on('will-redirect', (event, url) => {
    if (!isTrustedFrameUrl(url)) {
      event.preventDefault();
      console.warn('[NAV] Redirección bloqueada a origen no confiable:', url);
    }
  });

  mainWindow.on('resize', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      const [w, h] = mainWindow.getSize();
      configStore.set('windowWidth', w);
      configStore.set('windowHeight', h);
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    stopTokenWatcher();
  });

  return mainWindow;
}

// ── Load the App ─────────────────────────────────────────

async function loadApp() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();
  }

  // ── STATIC-FIRST loading ─────────────────────────────────────────────────
  // Priority 1: local static build (resources/web from Next.js export)
  //             Served by the local HTTP server → 100% offline capable.
  // Priority 2: cloud URL fallback (dev mode or if assets not yet bundled)
  // Safety net: if both fail → offline fallback HTML page.
  const localPort  = getServerPort();
  const webIndex   = path.join(__dirname, '..', '..', 'resources', 'web', 'index.html');
  const hasStaticBuild = localPort && fs.existsSync(webIndex);

  let startUrl;
  if (hasStaticBuild) {
    startUrl = `http://127.0.0.1:${localPort}/`;
    console.log('[MAIN] Loading from local static build:', startUrl);
  } else {
    // No static build: load from cloud (requires internet; dev/CI scenario)
    startUrl = configStore.get('webAppUrl').replace(/\/+$/, '') + '/';
    console.log('[MAIN] No static build found — loading from cloud:', startUrl);
  }

  mainWindow.webContents.once('did-fail-load', (event, errorCode, errorDescription) => {
    if (errorCode === -3) return; // aborted — normal during redirects
    console.log(`[MAIN] Page load failed (${errorCode}): ${errorDescription} — offline fallback`);
    mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  });

  mainWindow.loadURL(startUrl);
  startTokenWatcher();

  if (process.argv.includes('--dev')) {
    mainWindow.webContents.openDevTools();
  }
}

// ── Application Menu ─────────────────────────────────────

function buildMenu() {
  const template = [
    {
      label: 'Nuventa POS',
      submenu: [
        {
          label: 'Cerrar sesión',
          accelerator: 'CmdOrCtrl+Shift+L',
          click: async () => {
            if (!await confirmLogoutWithUpdate()) return;
            // Clear DB token FIRST so the preload won't re-inject it
            // when the page navigates to /login.
            loggedOut = true;
            clearLocalToken();
            if (mainWindow && !mainWindow.isDestroyed()) {
              // Remove from sessionStorage too (in case page is still alive)
              mainWindow.webContents.executeJavaScript(
                "sessionStorage.removeItem('token'); window.location.href = '/login';",
                true
              ).catch(() => {});
            }
          },
        },
        {
          label: 'Ir a Punto de Venta',
          accelerator: 'CmdOrCtrl+Shift+V',
          click: () => {
            if (mainWindow && !mainWindow.isDestroyed()) {
              const url = configStore.get('webAppUrl').replace(/\/+$/, '');
              mainWindow.loadURL(url + '/sale-form');
            }
          },
        },
        { type: 'separator' },
        {
          label: 'Estado offline',
          click: () => {
            const db = getDb();
            const pendingSales = db.get("SELECT COUNT(*) as cnt FROM sales WHERE sync_status = 'pending'");
            const activeClientId = Number(db.get("SELECT value FROM app_config WHERE key='client_id'")?.value || 0);
            const activeBranchId = Number(db.get("SELECT value FROM app_config WHERE key='sucursal_id'")?.value || 0);
            const productCount = db.get(`SELECT COUNT(*) as cnt FROM products
              WHERE active = 1 AND client_id = ? AND sucursal_id = ?`, [activeClientId, activeBranchId]);
            const registerCount = db.get(`SELECT COUNT(*) as cnt FROM cash_registers
              WHERE client_id = ? AND sucursal_id = ?`, [activeClientId, activeBranchId]);
            const lastSync = db.get("SELECT value FROM app_config WHERE key = 'last_product_sync'");
            const userCount = db.get("SELECT COUNT(*) as cnt FROM users");
            const imgStats = imageCache.getStats();
            const imageLine = !imgStats
              ? 'Imagenes locales: N/A'
              : imgStats.disabled
                ? 'Imagenes locales: DESHABILITADO (fallo al iniciar)'
                : `Imagenes locales: ${imgStats.fileCount} (${imgStats.imageCount} full + ${imgStats.thumbnailCount} mini, ${imgStats.totalMB} MB / ${imgStats.cacheLimitMB} MB)${imgStats.suspended ? ' ⚠ PAUSADO' : ''}\n` +
                  `Cola: ${imgStats.pendingJobs} pendientes, ${imgStats.activeDownloads} activas, ${imgStats.delayedJobs} demoradas, ${imgStats.failedJobs} fallidas\n` +
                  `Recuperadas: ${imgStats.recoveredFiles} · Espacio libre: ${imgStats.freeDiskGB} GB` +
                  (imgStats.suspensionReason ? `\nMotivo de pausa: ${imgStats.suspensionReason}` : '') +
                  (imgStats.lastError ? `\nÚltimo error: ${imgStats.lastError.message}` : '');
            dialog.showMessageBox({
              type: 'info',
              title: 'Estado Offline',
              message: `Conexión: ${sessionController.isOffline() ? '❌ Sin conexión' : '✅ Conectado'}\n` +
                `Usuarios locales: ${userCount?.cnt || 0}\n` +
                `Productos cacheados: ${productCount?.cnt || 0}\n` +
                imageLine + '\n' +
                `Cajas registradoras: ${registerCount?.cnt || 0}\n` +
                `Ventas pendientes de sync: ${pendingSales?.cnt || 0}\n` +
                `Último sync: ${lastSync?.value || 'Nunca'}`,
            });
          },
        },
        { type: 'separator' },
        {
          label: 'Buscar actualizaciones',
          click: () => { if (updateService) void updateService.requestNotification(); },
        },
        {
          label: 'Recargar página',
          accelerator: 'CmdOrCtrl+R',
          click: () => {
            if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.reload();
          },
        },
        // D07: el ítem DevTools solo existe en dev (en prod webPreferences.devTools=false ya lo inhabilita).
        ...(configStore.isDev() ? [{
          label: 'DevTools',
          accelerator: 'F12',
          click: () => {
            if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.toggleDevTools();
          },
        }, { type: 'separator' }] : []),
        {
          label: 'Salir',
          click: () => {
            if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
            else app.quit();
          },
        },
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ── App lifecycle ────────────────────────────────────────

// R5-#14: lock de instancia única. Sin esto, abrir el .exe dos veces carga dos copias de la
// misma DB sql.js en memoria y cada db.save() reescribe el ARCHIVO ENTERO (last-writer-wins),
// perdiendo silenciosamente ventas/movimientos offline y descuadrando el arqueo. La 2da
// instancia enfoca la ventana existente y no arranca su propia DB/servidor local.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

app.whenReady().then(async () => {
  if (!gotSingleInstanceLock) return; // 2da instancia: ya se llamó app.quit(); no inicializar nada

  // Keep the checkout screen awake for the entire app lifetime, including when minimized.
  // This is a process-scoped request, not a permanent change to the Windows power plan.
  displaySleepBlockerId = powerSaveBlocker.start('prevent-display-sleep');

  // 0. Main-process fetch() through Chromium's network stack. Node's fetch ignores the
  // Windows proxy and certificate store, so behind a proxy or an antivirus that inspects
  // HTTPS the browser works but every cloud call (login included) fails as "offline".
  // bypassCustomProtocolHandlers is mandatory: https is intercepted by protocol.handle().
  globalThis.fetch = (input, init = {}) => net.fetch(input, { ...init, bypassCustomProtocolHandlers: true });

  // 1. Config
  configStore.loadConfig();
  sessionController.configureSession({ getBackendUrl: getEffectiveBackendUrl });

  // 2. Initialize SQLite database
  await initDatabase();

  // 2a. Initialize the Windows-spooler printing service before registering IPC.
  printerService = new PrinterService({
    configStore,
    BrowserWindow,
    getTempPath: () => app.getPath('temp'),
    emitStatus: (status) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('printer:job-status', status);
      }
    },
  });

  // 2b. Initialize image cache (product images for offline display)
  imageCache.initialize();

  // 3. Start local API server (handles ALL /api/* requests in local-first mode)
  const localPort = await startLocalServer();
  console.log(`[MAIN] Local API server on port ${localPort}`);

  // 3b. React to login/status events emitted by the local server's auth handler
  loginEvents.on('login-status', (status) => {
    // Forward download progress to renderer (shows steps during first-time branch sync)
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('auth:login-status', status);
    }
  });

  loginEvents.on('login-success', (result) => {
    sessionRevocationInProgress = false;
    console.log(`[MAIN] Login completed (offline=${result.isOffline})`);
    // apiClient was already configured by authService inside the login flow.
    // Start background sync only when we are online.
    if (syncService && !syncService._timer && !result.isOffline) {
      syncService.start();
    }
  });

  // R7-#16: la nube rechazó la autenticación (sesión revocada: empleado dado de baja, suscripción
  // suspendida, sesión reemplazada). proxyToCloud ya seteó el flag cloud_session_revoked y
  // emitió este evento, pero antes nadie lo consumía: la UI seguía cargada e interactiva.
  // Ahora forzamos el logout y redirigimos a /login, igual que el "Cerrar sesión" del menú.
  loginEvents.on('session-revoked', async (info) => {
    if (sessionRevocationInProgress) return;
    sessionRevocationInProgress = true;
    console.warn(`[MAIN] Sesión revocada por la nube (${info?.reason}); forzando logout`);
    loggedOut = true;
    clearLocalToken(); // borra token DB + detiene sync
    if (mainWindow && !mainWindow.isDestroyed()) {
      try {
        await dialog.showMessageBox(mainWindow, {
          type: 'warning',
          title: 'Sesión cerrada',
          message: 'Tu sesión se cerró porque la cuenta se inició en otro dispositivo.',
          detail: 'Por seguridad, este dispositivo fue desconectado. Volvé a iniciar sesión para continuar.',
          buttons: ['Volver a iniciar sesión'],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        });
      } catch (_) { /* si el diálogo no puede mostrarse, redirigir igualmente */ }

      if (!mainWindow.isDestroyed()) {
        await mainWindow.webContents.executeJavaScript(
          "sessionStorage.removeItem('token'); window.location.href = '/login';",
          true
        ).catch(() => {});
      }
    }
  });

  // 4. Register IPC handlers + build menu
  registerIpcHandlers();
  buildMenu();

  // 5. API interception (protocol handler — replaces Next.js proxy)
  setupApiInterception();

  // 6. Check online status
  await checkOnlineStatus();
  startOnlineCheck();

  // 7. Configure API client with backend URL
  const backendUrl = getEffectiveBackendUrl();
  apiClient.setBaseUrl(backendUrl);
  console.log(`[MAIN] Environment: ${configStore.getEnvName().toUpperCase()}`);
  console.log(`[MAIN] Web URL:     ${configStore.get('webAppUrl')}`);
  console.log(`[MAIN] Backend URL: ${backendUrl}`);

  // 8. Restore cached auth for sync service
  sessionController.restoreCachedAuth();

  // 9. Start sync service (will run if auth is available)
  syncService = sessionController.createSyncService();
  sessionController.sessionEvents.on('sync-status', (status) => {
    // Forward to renderer so SyncButton can update
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('sync-status', status);
    }
    if (status.online && updateService) updateService.checkForUpdates().catch(() => {});
  });
  sessionController.sessionEvents.on('sync-complete', (results) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('sync-complete', results);
    }
  });
  if (apiClient.token) syncService.start();

  // The Microsoft Store owns updates for MSIX installs. Direct NSIS installs
  // keep using electron-updater through the Nuventa R2 release feed.
  const configuredUpdateFeed = process.env.NUVENTA_POS_UPDATE_FEED_URL
    || configStore.get('updateFeedUrl');
  const updateRequestHeaders = {};
  if (process.env.CF_ACCESS_CLIENT_ID && process.env.CF_ACCESS_CLIENT_SECRET) {
    updateRequestHeaders['CF-Access-Client-Id'] = process.env.CF_ACCESS_CLIENT_ID;
    updateRequestHeaders['CF-Access-Client-Secret'] = process.env.CF_ACCESS_CLIENT_SECRET;
  }
  updateService = createUpdateService({
    feedUrl: configuredUpdateFeed,
    requestHeaders: updateRequestHeaders,
  });
  updateService.on('status', (status) => {
    if (status.state === 'recoverable-error' && installQuitInProgress) {
      installQuitInProgress = false;
      setMaintenanceLock(false);
      startOnlineCheck();
      startTokenWatcher();
      if (syncService && apiClient.token) syncService.start();
    }
    console.log(`[UPDATER] ${status.state}${status.availableVersion ? ` v${status.availableVersion}` : ''}`);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('updater:status', status);
    }
  });
  updateService.start({
    disabled: configStore.isDev(),
    managedByStore: isMicrosoftStoreDistribution(),
  });

  // 10. Load the app — web frontend (online) or fallback (offline)
  //     Cached token is injected by the preload script.
  await loadApp();
});

app.on('will-quit', () => {
  if (displaySleepBlockerId !== null) {
    powerSaveBlocker.stop(displaySleepBlockerId);
    displaySleepBlockerId = null;
  }
});

app.on('window-all-closed', async () => {
  if (installQuitInProgress) return;
  if (updateService) updateService.stop();
  stopOnlineCheck();
  stopTokenWatcher();

  // El cierre normal nunca inicia red ni espera una descarga. Sólo concede hasta 3 s a una
  // sincronización que ya estaba en vuelo; el outbox ya está persistido.
  if (syncService) await syncService.syncBeforeShutdown().catch((err) => {
    console.error('[SYNC] No se pudo drenar la sincronización en curso:', err.message);
  });

  // Clear cached token on exit — user must log in again on next launch.
  try {
    const db = getDb();
    db.run("DELETE FROM app_config WHERE key = 'auth_token'");
    db.run("DELETE FROM app_config WHERE key = 'roles'"); // R4-#37: roles no deben sobrevivir a otro login
    // Keep the encrypted cloud credential behind the next password login. The UI
    // session is cleared above; no user is automatically logged in on restart.
    db.save();
  } catch { /* best-effort */ }
  await imageCache.shutdown();
  await stopLocalServer();
  closeDatabase();
  app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) loadApp();
});

process.on('uncaughtException', (err) => {
  // D11: el detalle (rutas/SQL/stack) va SOLO al log, no al usuario. Se persiste y cierra la DB para
  // no dejar estado a medias (ej. expected_amount actualizado pero venta no insertada) y se termina de
  // forma controlada en vez de seguir corriendo en estado posiblemente inconsistente.
  console.error('[MAIN] Uncaught exception:', err);
  try { closeDatabase(); } catch { /* best-effort */ }
  try {
    dialog.showErrorBox('Error inesperado',
      'Ocurrió un error inesperado. La aplicación se cerrará para proteger los datos; volvé a abrirla.');
  } catch { /* dialog puede no estar disponible */ }
  app.exit(1);
});
