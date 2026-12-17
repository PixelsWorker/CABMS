import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createAuthenticationService } from '../backend/workers/auth.ts';
import { createFirebaseFixture } from './support/firebaseTokens.ts';
import type { D1Database } from '../backend/db/d1.ts';

const requestId = 'req_3f3a08b3-4147-45d4-a72d-283e6a565593';
const db = { prepare(query: string) {
  if (query.includes('SELECT firebase_project_id FROM g01_environment_identity')) {
    const statement = { bind() { return statement; }, async first() { return { firebase_project_id: 'cabms-test' }; } };
    return statement;
  }
  throw new Error('database must not be reached before provider failure');
} } as unknown as D1Database;

async function captureProviderFailure(stage: 'jwks' | 'accounts', t: TestContext) {
  const fixture = await createFirebaseFixture();
  const secretToken = await fixture.token('synthetic-user', 'synthetic@example.invalid');
  const apiKey = 'synthetic-api-key-must-not-be-logged';
  const transport: typeof fetch = async input => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (stage === 'jwks' && url === 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com') {
      return new Response('provider secret response body', { status: 503 });
    }
    return fixture.transport(input);
  };
  if (stage === 'accounts') fixture.setLookup(() => new Response('provider secret response body', { status: 503 }));
  const service = createAuthenticationService(transport);
  const request = new Request('https://cabms.invalid/api/v1/auth/me', {
    headers: { Authorization: `Bearer ${secretToken}` },
  });
  service.setRequestDiagnostics(request, requestId);
  const messages: string[] = [];
  const originalWarn = console.warn;
  t.after(() => { console.warn = originalWarn; });
  console.warn = message => { messages.push(String(message)); };

  await assert.rejects(service.authenticateRequest(db, request, {
    FIREBASE_PROJECT_ID: 'cabms-test', FIREBASE_API_KEY: apiKey, ENVIRONMENT: 'test',
  } as never));
  assert.equal(messages.length, 1);
  const event = JSON.parse(messages[0]) as Record<string, unknown>;
  assert.equal(event.event, 'FIREBASE_VERIFICATION_PROVIDER_FAILURE');
  assert.equal(event.request_id, requestId);
  assert.equal(event.stage, stage === 'jwks' ? 'google_jwks' : 'firebase_accounts_lookup');
  assert.equal(event.category, 'provider_unavailable');
  assert.equal(typeof event.duration_ms, 'number');
  const serialized = JSON.stringify(event);
  assert.equal(serialized.includes(secretToken), false);
  assert.equal(serialized.includes(apiKey), false);
  assert.equal(serialized.includes('provider secret response body'), false);
}

test('Firebase provider diagnostics distinguish JWKS and account lookup outages without sensitive values', async t => {
  await t.test('JWKS unavailable', async t => captureProviderFailure('jwks', t));
  await t.test('accounts:lookup unavailable', async t => captureProviderFailure('accounts', t));
});
