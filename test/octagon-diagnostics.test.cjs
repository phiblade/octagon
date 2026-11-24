const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  externalFailure,
  SafeDiagnosticError,
} = require('../dist/octagon/diagnostics');

test('external failures expose safe routing metadata but not provider text', () => {
  const error = externalFailure('Discord DM failed for agent apple', {
    status: 403,
    code: 50007,
    request_id: 'discord_request_1',
    message: 'private upstream response body',
  });

  assert.equal(error instanceof SafeDiagnosticError, true);
  assert.equal(
    error.message,
    'Discord DM failed for agent apple (HTTP 403, code 50007, request discord_request_1)',
  );
  assert.doesNotMatch(error.message, /private upstream/);
});
