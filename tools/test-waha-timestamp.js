const assert = require('node:assert/strict');
const { test } = require('node:test');
const { parseWebhook } = require('./backend/whatsapp');

function inboundTimestamp(timestamp) {
  const { messages } = parseWebhook({
    event: 'message',
    session: 'default',
    payload: { id: 'false_timestamp_test', from: '51900000000@c.us', timestamp },
  });
  assert.equal(messages.length, 1);
  return messages[0].at;
}

test('WAHA accepts timestamps in seconds and milliseconds', () => {
  const expected = new Date(1780000000000).toISOString();
  assert.equal(inboundTimestamp(1780000000), expected);
  assert.equal(inboundTimestamp(1780000000000), expected);
});

test('WAHA uses receipt time for an out-of-range timestamp', () => {
  const before = Date.now();
  const at = Date.parse(inboundTimestamp(1e20));
  assert.ok(at >= before && at <= Date.now());
});
