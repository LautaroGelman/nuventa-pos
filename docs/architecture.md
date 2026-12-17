# Arquitectura

> Documento de referencia técnica de **Nuventa POS**. Para el mapa rápido de archivos y reglas de
> trabajo, ver [../CLAUDE.md](../CLAUDE.md). Para el overview de producto, ver [../README.md](../README.md).

---

## 1. Idea central

Nuventa POS toma el **frontend web de Nuventa** (Next.js, repo hermano `nuventa-frontend-dev`,
exportado como sitio estático a `resources/web/`) y lo empaqueta en una app de escritorio Electron
con **capacidad offline-first**.

El frontend fue escrito para hablar con un backend Spring Boot por HTTP (`fetch('/api/...')`).
Dentro de Electron no existe ese backend ni el proxy de *rewrites* de Next.js. La solución:

1. Un **servidor HTTP local** (`src/main/local-server.js`) que sirve los archivos estáticos del
   frontend **y** emula la REST API del backend usando SQLite local.
2. La intercepción de `protocol.handle()` (`src/main/index.js`) que redirige toda llamada
   `/api/*` del renderer hacia ese servidor local.

Resultado: el frontend funciona igual offline que online, sin modificaciones.

## 2. Modelo de procesos

Electron corre dos clases de proceso. Este repo controla el **main** y el **preload**; el
**renderer** ejecuta el frontend de Nuventa (que no vive acá).

```
┌─────────────────────────── PROCESO MAIN (Node.js) ───────────────────────────┐
│  index.js          orquestador: lifecycle, ventana, intercepción, IPC, menú   │
│  config-store.js   entorno (dev/prod) + config persistida                     │
│  database.js       SQLite (sql.js/WASM) — fuente de verdad local              │
│  local-server.js   HTTP local: estáticos + REST↔SQLite + proxy a la nube      │
│  auth-service.js   login local-first, descarga inicial de sucursal            │
│  sync-service.js   sube pendientes / baja catálogo cada 1 h                   │
│  api-client.js     cliente HTTP saliente hacia la nube                        │
│  token-crypto.js   cifra/descifra el JWT en reposo (safeStorage del SO)       │
└───────────────────────────────────┬───────────────────────────────────────────┘
                                     │ contextBridge (IPC)
┌───────────────────────────── PRELOAD (aislado) ──────────────────────────────┐
│  preload/index.js   inyecta token en sessionStorage + expone nuventaAuth/Sync │
└───────────────────────────────────┬───────────────────────────────────────────┘
                                     │
┌──────────────────────────── PROCESO RENDERER (Chromium) ──────────────────────┐
│  resources/web/*    Frontend Next.js compilado  (la UI real del POS)          │
│  src/renderer/*     Página de FALLBACK offline (solo si la web no carga)      │
└────────────────────────────────────────────────────────────────────────────────┘
```

## 3. Ciclo de vida del arranque

La instancia principal activa `powerSaveBlocker` con `prevent-display-sleep` al
iniciar Electron y lo libera en `will-quit`. Mantiene la pantalla encendida por
inactividad mientras Nuventa esté abierto, incluso minimizado o sin sesión de caja.
No modifica el plan de energía de Windows: al salir vuelve a regir su tiempo
configurado. No impide un bloqueo o suspensión solicitados manualmente.
Referencia: [powerSaveBlocker de Electron](https://www.electronjs.org/docs/latest/api/power-save-blocker).

Secuencia de `app.whenReady()` en [../src/main/index.js:594](../src/main/index.js#L594):

1. **Config** — `configStore.loadConfig()`: detecta entorno por el flag `--dev`.
2. **Base de datos** — `initDatabase()`: abre/crea `nuventa-pos.db`, corre migraciones.
3. **Servidor local** — `startLocalServer()`: levanta HTTP en `127.0.0.1` con puerto aleatorio.
4. **Listeners de login** — engancha `loginEvents` (emitidos por el servidor local) para arrancar
   sync y reenviar progreso al renderer.
5. **IPC + menú** — `registerIpcHandlers()` + `buildMenu()`.
6. **Intercepción** — `setupApiInterception()`: registra `protocol.handle()` para `/api/*`.
7. **Online check** — `checkOnlineStatus()` + chequeo periódico cada 30 s.
8. **API client** — fija la URL del backend según entorno.
9. **Restaurar auth** — si hay token cacheado, configura `apiClient` y arranca el `sync-service`.
10. **Cargar la app** — `loadApp()`: carga la UI (ver §5).

## 4. Ciclo de vida de un request `/api/*`

```
Frontend: fetch('/api/client-panel/7/sucursales/3/items?q=coca')
   │
   ▼
protocol.handle('http')  [index.js:138]
   │  ¿es /api/* dirigido al host web/backend/127.0.0.1?
   ├── sí ─▶ net.fetch a http://127.0.0.1:<puerto-local>/api/...
   │            │
   │            ▼
   │        local-server.js — http.createServer  [local-server.js:1373]
   │            │  1. OPTIONS → CORS preflight
   │            │  2. ¿no empieza con /api/? → servir archivo estático
   │            │  3. parseRoute → { clientId, sucursalId, subpath }
   │            │  4. ¿ruta cloud-only?  ── admin/owner → proxyToCloud
   │            │                         └ otro rol    → 403
   │            │  5. ¿ruta all-branches? → proxyToCloud (cualquier rol)
   │            │  6. routeRequest(method, pathname, route) → handler
   │            │       ├── handler local → responde desde SQLite
   │            │       ├── sin handler + admin/owner → proxyToCloud (fallback)
   │            │       └── sin handler + otro rol → 404
   │            ▼
   │        Respuesta JSON (DTO camelCase) → frontend
   │
   └── no  ─▶ net.fetch passthrough (bypassCustomProtocolHandlers) — assets, etc.
```

Puntos clave:
- **`bypassCustomProtocolHandlers: true`** es obligatorio en el passthrough; sin él, el handler se
  re-dispara recursivamente y la página queda en blanco ([index.js:170](../src/main/index.js#L170)).
- Al arrancar, `index.js` reemplaza el `fetch` global del proceso main por `net.fetch` (red de
  Chromium: proxy y certificados de Windows, igual que el navegador) con
  `bypassCustomProtocolHandlers: true`. El `fetch` de Node ignoraba ambos y, detrás de un proxy o
  de un antivirus que inspecciona HTTPS, todas las llamadas a la nube fallaban como "sin conexión".
  Gracias al bypass, `api-client`, `sync-service` y los proxies del servidor local hablan directo
  con la nube sin caer en el servidor local. Los errores de red llegan como `Error: net::ERR_*`.

## 5. Carga de la UI (static-first)

`loadApp()` ([../src/main/index.js:469](../src/main/index.js#L469)) elige el origen con esta
prioridad:

1. **Build estático local** (`resources/web/index.html` servido por el servidor local) → 100%
   offline. Es el caso normal de producción.
2. **URL de la nube** (fallback dev/CI si no hay build estático).
3. **Página de fallback** (`src/renderer/index.html`) si la carga falla (`did-fail-load`): un login
   offline mínimo.

El token cacheado se inyecta en `sessionStorage` desde el **preload** *antes* de que corran los
scripts de la página, para que el `AuthContext` del frontend lo encuentre al montar.

## 6. Los tres modos de operación

El comportamiento se decide por el **rol** del usuario autenticado (roles guardados en
`app_config.roles`). Ver helpers en [../src/main/local-server.js:155](../src/main/local-server.js#L155).

| Rol | Roles internos | Modo | Detalle |
|-----|----------------|------|---------|
| **Cajero** | `ROLE_CAJERO` | Local-first | Todo desde SQLite. Sync auto cada 1 h. Rutas cloud-only → 403. |
| **Inventario** | `ROLE_INVENTARIO` | Local-first | Igual que cajero + puede crear inventario + sync manual. |
| **Multifunción** | `ROLE_MULTIFUNCION` | Local-first | Igual que inventario. |
| **Administrador** | `ROLE_ADMINISTRADOR`, `ROLE_ADMIN` | Online | Proxy a la nube en cada request. |
| **Dueño** | `ROLE_PROPIETARIO`, `ROLE_OWNER` | Online | Igual que administrador. |

Jerarquía: `PROPIETARIO > ADMINISTRADOR > MULTIFUNCION > INVENTARIO > CAJERO`.

**Excepción transversal:** la búsqueda multi-sucursal (`GET /inventory/page`) siempre va a la
nube, para cualquier rol — requiere conexión. El inventario de la sucursal activa
(`GET /items/page`) continúa disponible desde SQLite.

## 7. Conectividad y offline

- **Sonda de conexión:** `GET /api/auth/session-status` contra el backend, con timeout de 5 s.
  Se chequea al arrancar y cada 30 s ([index.js:91](../src/main/index.js#L91)).
- **Gracia offline:** un usuario ya logueado puede operar sin internet hasta **7 días**
  (`OFFLINE_MAX_DAYS`); pasado ese plazo, debe reconectarse. Ver
  [authentication.md](authentication.md).
- **Operación sin red:** las ventas/devoluciones/movimientos quedan `pending` en SQLite y se suben
  en el próximo ciclo de sync. El cajero nunca se entera del corte.

## 8. Flujo de datos (local ↔ nube)

```
            ┌──────────────────── NUBE (Spring Boot) ────────────────────┐
            │                                                            │
   (subida) │  POST /sales, /returns, /cash-movements, /cash-sessions    │ (bajada)
   pendientes ▲                                                        ▼ catálogo
            │  sync-service._uploadPending*()        _downloadProducts() │
            │                                        _downloadRegisters()│
            └──────────────────────────┬─────────────────────────────────┘
                                        │
                          ┌─────────────▼─────────────┐
                          │   SQLite local (sql.js)    │
                          │  products, sales, returns, │
                          │  cash_*, users, sync_log…  │
                          └─────────────┬─────────────┘
                                        │  lectura/escritura
                          ┌─────────────▼─────────────┐
                          │   local-server (REST↔DB)   │
                          └─────────────┬─────────────┘
                                        │  /api/*
                          ┌─────────────▼─────────────┐
                          │   Frontend Next.js (UI)    │
                          └────────────────────────────┘
```

- **Local → nube:** `sync-service` sube en lotes de 20 los registros `pending` (ventas,
  devoluciones, movimientos de caja, sesiones cerradas) y los marca `synced`.
- **Nube → local:** baja el catálogo de productos y las cajas registradoras de la sucursal.
- Detalle completo en [synchronization.md](synchronization.md).

## 9. Seguridad

- **Token en reposo cifrado** con `safeStorage` del SO (DPAPI en Windows) — ver
  [token-crypto.js](../src/main/token-crypto.js) y [modules.md](modules.md).
- **`contextIsolation: true`, `nodeIntegration: false`** en la `BrowserWindow`
  ([index.js:425](../src/main/index.js#L425)). El renderer solo accede a lo expuesto por el
  preload vía `contextBridge`.
- **Cabeceras de seguridad** (CSP, X-Frame-Options, nosniff…) en cada respuesta del servidor local
  ([local-server.js:46](../src/main/local-server.js#L46)).
- **Anti path-traversal** al servir estáticos ([local-server.js:68](../src/main/local-server.js#L68)).
- **401 de la nube enmascarado como 503** para no forzar logout indebido (ver
  [local-api.md](local-api.md)).

## 10. Núcleo compartido con la app móvil

El modo sin conexión es el mismo código para el POS de escritorio y para la app Android/iOS
(`nuventa-mobile`). En el celular corre dentro de un Web Worker de la WebView, sin servidor HTTP.
Para eso el núcleo tiene tres bordes:

| Borde | Archivo | Escritorio | Celular |
|---|---|---|---|
| Pedidos `/api/*` | `dispatchApiRequest(req, res)` en [local-server.js](../src/main/local-server.js) | Lo llama el servidor HTTP local (`handleHttpRequest`), que se queda con URL, origen, CORS y archivos estáticos. | Lo llama el worker con `req`/`res` simulados. |
| Sistema | [platform.js](../src/main/platform.js) | Electron: `userData`, `safeStorage`, wasm de `node_modules`, headers del POS. | `configurePlatform()` con el almacenamiento seguro de la app y sus headers. |
| Sesión y sincronización | [session-controller.js](../src/main/session-controller.js) | `index.js` le pasa el token capturado, la URL de la nube y reenvía sus eventos a la ventana. | El worker hace lo mismo con el puente de la app. |

Reglas para no romper el celular:
- Nada del núcleo (`local-server`, `database`, `auth-service`, `sync-*`, `session-controller`,
  `remembered-users`, `purchase-receipt*`) usa `require('electron')` directo: va por `platform.js`.
- El hash de contraseñas y PIN (PBKDF2, 200.000 iteraciones) es **asíncrono**
  (`hashPassword`/`verifyPassword` devuelven promesas); en el celular corre sobre WebCrypto. Los logins
  sin conexión se atienden de a uno para que el bloqueo de 5 intentos (P2-04) no se pueda saltear en paralelo.
- Lo que el núcleo pide de Node tiene que existir en [src/core-browser/shims/](../src/core-browser/shims/)
  (`crypto`, `fs`, `zlib`, `http`, `electron`). Un `require` nuevo de Node rompe el armado del paquete
  (`npm run build:core-browser` falla con el módulo y quién lo pide), no el celular.
- `Buffer` en el celular es el paquete `buffer` con `base64url` agregado; otras codificaciones raras de Node no están.

### El paquete para el celular

`npm run build:core-browser` arma con esbuild `dist/core-browser/`:

| Archivo | Qué es |
|---|---|
| `core-worker.js` | El Web Worker que carga la app ([src/core-browser/worker.js](../src/core-browser/worker.js)). |
| `core-runtime.cjs` | El mismo núcleo como módulo, para probarlo en Node. |
| `sql-wasm.wasm` | SQLite. Se usa el build universal de sql.js (el mismo del escritorio): el `sql-wasm-browser.js` de la 1.14.0 guarda los textos como NULL. |
| `manifest.json` | Versión del POS, commit de git (y si había cambios sin commitear) y SHA-256 de cada archivo. |

Diferencias del celular, todas en [core-runtime.js](../src/core-browser/core-runtime.js):
- **Almacenamiento:** OPFS con `createSyncAccessHandle` (solo existe en workers). `database.js` no cambia:
  el `fs` simulado guarda la base, `.tmp`, `.bak` y `.dbkey` en OPFS. Como OPFS no tiene `rename`
  atómico, se copia y se vacía el origen. Cada escritura **sobrescribe y después recorta** (nunca vacía
  primero): si la app muere en el medio, la base queda ilegible pero no vacía, y el próximo arranque recupera
  del `.bak`. Un archivo vacío cuenta como inexistente.
  Lo que `database.js` aparta como `.unreadable-*` (base que no se pudo descifrar) en el celular queda solo en memoria.
- **Arranque:** sin clave maestra de 32 bytes el núcleo no arranca (no corre sin cifrar). Si el worker anterior
  todavía tiene los archivos tomados (recarga de la página), reintenta hasta 4 s.
- **Logout:** `setToken(null)` borra el token de la base (en el escritorio muere al cerrar la app; en el celular se
  conserva entre arranques, así que un logout tiene que borrarlo).
- **Claves:** la app le pasa una clave maestra de 32 bytes guardada en el Keystore/Keychain; con ella se cifran
  (AES-GCM) la clave de la base y el token, como hace `safeStorage` en el escritorio.
- **409 de sesión en otro equipo:** `sessionConflictPolicy: 'ask'`. El login local devuelve el 409 de la nube con
  `hasActiveSession` y el login web pregunta y reintenta con `?forceLogout=true`. El escritorio sigue en `'force'`.
- **Headers:** `X-Nuventa-App-Version/Platform/Contract` en vez de los del POS.
- **Fotos:** sin caché local (un módulo vacío reemplaza `image-cache.js`); se ven las URLs de la nube.
- **Sincronización:** la app avisa `pause` (guarda y frena timers) y `resume` al pasar a segundo plano y volver.

Pruebas: `test/core-browser.test.js` (el paquete en Node, almacenamiento en memoria) y
`npm run test:core-browser` (el worker real en el Chromium de Electron, con OPFS, matándolo sin cerrar y
volviendo a abrir).

## Ver también

- [database.md](database.md) — el schema que respalda todo lo anterior.
- [local-api.md](local-api.md) — el catálogo de endpoints del servidor local.
- [authentication.md](authentication.md) — cómo se obtiene y mantiene la sesión.
- [synchronization.md](synchronization.md) — cómo se reconcilian local y nube.
</content>
