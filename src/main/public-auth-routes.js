// ===========================================================================
// Public auth mutations: POST endpoints the login screen calls before any session token exists.
// The local server requires a session token for every other mutation (R6-#44), so a route
// missing here fails with 401 "No hay sesión activa" on the login screen.
// ===========================================================================

const PUBLIC_AUTH_MUTATIONS = new Set([
  '/api/auth/login',
  '/api/auth/logout',
  '/api/auth/verify-device',
  '/api/auth/resend-verification-code',
  // Remembered-user cards: entering with card + PIN and refreshing/forgetting cards happen
  // on the login screen. The credential secret never leaves the main process, so these
  // routes give nothing to a caller that does not already hold it.
  '/api/auth/quick-login',
  '/api/auth/remembered-logins/status',
  '/api/auth/remembered-logins/forget',
]);

function isPublicAuthMutation(path) {
  return PUBLIC_AUTH_MUTATIONS.has(path);
}

module.exports = { isPublicAuthMutation, PUBLIC_AUTH_MUTATIONS };
