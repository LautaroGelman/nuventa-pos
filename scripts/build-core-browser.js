'use strict';

// ============================================================
// Builds the offline core for the mobile app (docs/architecture.md §10).
//
//   node scripts/build-core-browser.js
//
// Output in dist/core-browser/:
//   core-worker.js            Web Worker the app loads (OPFS storage)
//   core-runtime.cjs          same core as a CommonJS module (tests in Node)
//   sql-wasm.wasm             SQLite for the worker
//   manifest.json             POS version, git commit and SHA-256 of each file
// nuventa-mobile copies this folder into its assets (scripts/build-core.ps1).
// ============================================================

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const esbuild = require('esbuild');

const root = path.join(__dirname, '..');
const outDir = path.join(root, 'dist', 'core-browser');
const shims = path.join(root, 'src', 'core-browser', 'shims');
const sqlJsDist = path.join(root, 'node_modules', 'sql.js', 'dist');

// Node built-ins and Electron the core requires, replaced for the browser.
const alias = {
  crypto: path.join(shims, 'crypto.js'),
  fs: path.join(shims, 'fs.js'),
  zlib: path.join(shims, 'zlib.js'),
  http: path.join(shims, 'http.js'),
  electron: path.join(shims, 'electron.js'),
  path: require.resolve('path-browserify'),
  events: require.resolve('events/'),
  // Not the package's "browser" field (sql-wasm-browser.js): see mobileModules below.
  'sql.js': path.join(sqlJsDist, 'sql-wasm.js'),
};

// The desktop image cache (disk + local HTTP) is swapped for a no-op on mobile.
const mobileModules = {
  name: 'mobile-modules',
  setup(build) {
    build.onResolve({ filter: /^\.\/image-cache$/ }, (args) => (
      args.importer.includes(`${path.sep}src${path.sep}main${path.sep}`)
        ? { path: path.join(shims, 'image-cache.js') }
        : undefined));
    // sql.js is the same universal build the desktop uses (the "-browser" build of 1.14.0 binds
    // strings as NULL). It only requires node:fs/node:crypto when process.versions.node exists,
    // which never happens in the phone's worker, so those two stay external for sql.js alone.
    build.onResolve({ filter: /^node:(fs|crypto)$/ }, (args) => (
      args.importer.includes(`${path.sep}node_modules${path.sep}sql.js${path.sep}`)
        ? { path: args.path, external: true }
        : undefined));
    // Anything else from Node must fail the build instead of failing on the phone.
    build.onResolve({ filter: /^(node:.*|https|stream|stream\/promises|child_process|os|net|tls|util|url)$/ }, (args) => ({
      errors: [{ text: `"${args.path}" no está disponible en el núcleo móvil (lo pide ${path.relative(root, args.importer)})` }],
    }));
  },
};

const common = {
  bundle: true,
  alias,
  plugins: [mobileModules],
  inject: [path.join(shims, 'buffer-global.mjs')],
  define: {
    __dirname: JSON.stringify('/nuventa-core/main'),
    'process.env.NODE_ENV': JSON.stringify('production'),
  },
  platform: 'browser',
  target: ['chrome100', 'safari16'],
  charset: 'utf8',
  legalComments: 'none',
  logLevel: 'warning',
};

function gitCommit() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

function gitDirty() {
  try {
    return execFileSync('git', ['status', '--porcelain', '--', 'src', 'package.json'], { cwd: root, encoding: 'utf8' }).trim() !== '';
  } catch {
    return null;
  }
}

async function main() {
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  await esbuild.build({
    ...common,
    entryPoints: [path.join(root, 'src', 'core-browser', 'worker.js')],
    outfile: path.join(outDir, 'core-worker.js'),
    format: 'iife',
  });
  await esbuild.build({
    ...common,
    entryPoints: [path.join(root, 'src', 'core-browser', 'core-runtime.js')],
    outfile: path.join(outDir, 'core-runtime.cjs'),
    format: 'cjs',
  });
  fs.copyFileSync(path.join(sqlJsDist, 'sql-wasm.wasm'), path.join(outDir, 'sql-wasm.wasm'));

  const files = {};
  for (const name of fs.readdirSync(outDir).sort()) {
    files[name] = crypto.createHash('sha256').update(fs.readFileSync(path.join(outDir, name))).digest('hex');
  }
  const manifest = {
    posVersion: require('../package.json').version,
    contractVersion: require('../pos-contract.json').contractVersion,
    gitCommit: gitCommit(),
    gitDirty: gitDirty(),
    builtAt: new Date().toISOString(),
    files,
  };
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  const kb = (name) => Math.round(fs.statSync(path.join(outDir, name)).size / 1024);
  console.log(`[CORE] dist/core-browser: core-worker.js ${kb('core-worker.js')} KB, wasm ${kb('sql-wasm.wasm')} KB, commit ${manifest.gitCommit?.slice(0, 7)}${manifest.gitDirty ? ' (con cambios sin commitear)' : ''}`);
}

// The tests bundle their own worker entries with the same aliases and shims.
module.exports = { buildOptions: common, buildCoreBrowser: main, outDir };

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
  });
}
