const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createWhatsApp } = require('./backend/whatsapp');

test('WAHA internal authentication checks the token byte length before comparing', () => {
  const whatsapp = createWhatsApp({ repos: {}, env: { RTQ_N8N_TOKEN: 'abcd' } });
  const authenticate = token => whatsapp.isServiceRequest({ headers: { 'x-rtq-token': token } });
  assert.equal(authenticate('abcd'), true);
  assert.equal(authenticate('abce'), false);
  assert.equal(authenticate('éabc'), false);
  assert.equal(authenticate(undefined), false);
});
