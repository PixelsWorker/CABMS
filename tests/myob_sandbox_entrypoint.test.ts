import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorker } from '../backend/index.ts';
import { createAuthenticationService } from '../backend/workers/auth.ts';

test('MYOB status endpoints are registered on the application Worker entry point', async () => {
  const authentication = createAuthenticationService(async () => { throw new Error('unexpected JWKS request'); });
  const worker = createWorker(authentication);
  const env = { DB: {} as never, ENVIRONMENT: 'test' };

  for (const path of [
    '/api/v1/workspaces/solarcell/myob/status',
    '/api/v1/workspaces/solarcell/customers/CUST-TEST/myob/status',
  ]) {
    const response = await worker.fetch(new Request(`https://cabms.test${path}`), env);
    assert.equal(response.status, 401, `${path} must reach the authenticated MYOB handler`);
    assert.equal((await response.json() as { code: string }).code, 'AUTHENTICATION_REQUIRED');
  }
});
