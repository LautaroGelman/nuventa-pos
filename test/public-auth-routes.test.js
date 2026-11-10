'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isPublicAuthMutation } = require('../src/main/public-auth-routes');

test('el login con tarjeta + PIN y el refresco de tarjetas no exigen sesión previa', () => {
  for (const path of ['/api/auth/quick-login', '/api/auth/remembered-logins/status', '/api/auth/remembered-logins/forget']) {
    assert.equal(isPublicAuthMutation(path), true, path);
  }
});

test('los pasos públicos de login siguen sin exigir sesión', () => {
  for (const path of ['/api/auth/login', '/api/auth/logout', '/api/auth/verify-device', '/api/auth/resend-verification-code']) {
    assert.equal(isPublicAuthMutation(path), true, path);
  }
});

test('recordar al usuario y el resto de las mutaciones siguen exigiendo sesión', () => {
  for (const path of ['/api/auth/remembered-logins', '/api/auth/me/pin', '/api/client-panel/1/sales', '/api/auth/quick-login/extra']) {
    assert.equal(isPublicAuthMutation(path), false, path);
  }
});
