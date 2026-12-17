'use strict';

// Test-only worker: opens the core on the same OPFS files as core-worker.js and seeds data
// the cashier API cannot create (catalog, register, open cash session, token).
const { startCore } = require('../../../src/core-browser/core-runtime');
const { createOpfsBackend } = require('../../../src/core-browser/worker');

let core = null;

self.onmessage = async (event) => {
  const { id, action, options, statements, token } = event.data || {};
  try {
    if (action === 'start') {
      core = await startCore({ ...options, masterKey: new Uint8Array(options.masterKey), storage: await createOpfsBackend(), exposeInternals: true, onlineCheck: false });
    } else if (action === 'seed') {
      const db = core.internals.db();
      db.transaction(() => { for (const [sql, params] of statements) db.run(sql, params || []); });
      db.save();
      await core.setToken(token);
    } else if (action === 'close') {
      await core.close();
    }
    self.postMessage({ id, ok: true });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err && err.stack || err) });
  }
};
