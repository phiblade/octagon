const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  externalFailure,
  localFailure,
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


test('local failures preserve useful detail without allowing log injection', () => {
  const error = localFailure(
    'Cannot initialize Octagon',
    new Error('agents.apple.agent.fast must be a boolean\nfor gpt-plan-local'),
  );

  assert.equal(error instanceof SafeDiagnosticError, true);
  assert.equal(
    error.message,
    'Cannot initialize Octagon: agents.apple.agent.fast must be a boolean for gpt-plan-local',
  );
  assert.doesNotMatch(error.message, /\n/);
  assert.equal(
    localFailure('Cannot initialize Octagon', null).message,
    'Cannot initialize Octagon: unknown local failure',
  );
});
