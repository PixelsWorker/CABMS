import test from 'node:test';
import assert from 'node:assert/strict';
import { AuthenticationUnavailable, createAuthenticationService } from '../backend/workers/auth.ts';
import { createFirebaseFixture } from './support/firebaseTokens.ts';
import type { D1Database } from '../backend/db/d1.ts';

function createAuthDb(uid = 'synthetic-user'): D1Database {
  return {
    prepare(query: string) {
      const statement = {
        bind() {
          return statement;
        },
        async first() {
          if (query.includes('SELECT firebase_project_id FROM g01_environment_identity')) {
            return { firebase_project_id: 'cabms-test' };
          }
          if (query.includes('SELECT user_id FROM user_identity_mappings')) {
            return { user_id: uid };
          }
          if (query.includes('SELECT id, email, display_name, disabled FROM users')) {
            return { id: uid, email: 'synthetic@example.invalid', display_name: 'Synthetic User', disabled: 0 };
          }
          if (query.includes('FROM workspace_memberships')) {
            return { role: 'user', workspace_id: 'ws-1' };
          }
          return null;
        },
      };
      return statement;
    },
  } as unknown as D1Database;
}

const env = {
  FIREBASE_PROJECT_ID: 'cabms-test',
  FIREBASE_API_KEY: 'synthetic-api-key',
  ENVIRONMENT: 'test',
} as never;

test('transient accounts:lookup 503 and timeout recover on bounded retry', async t => {
  await t.test('recovers from single 503 response', async () => {
    const fixture = await createFirebaseFixture();
    const token = await fixture.token('synthetic-user', 'synthetic@example.invalid');
    let lookupCalls = 0;

    fixture.setLookup(() => {
      lookupCalls += 1;
      if (lookupCalls === 1) {
        return new Response('upstream unavailable', { status: 503 });
      }
      return new Response(
        JSON.stringify({ users: [{ localId: 'synthetic-user', disabled: false }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const service = createAuthenticationService(fixture.transport);
    const req = new Request('https://cabms.invalid/api/v1/auth/me', {
      headers: { Authorization: `Bearer ${token}` },
    });

    const result = await service.authenticateRequest(createAuthDb(), req, env);
    assert.equal(lookupCalls, 2);
    assert.ok(result !== null);
    assert.equal(result.userId, 'synthetic-user');
  });

  await t.test('recovers from single AbortError/TimeoutError', async () => {
    const fixture = await createFirebaseFixture();
    const token = await fixture.token('synthetic-user', 'synthetic@example.invalid');
    let lookupCalls = 0;

    fixture.setLookup(() => {
      lookupCalls += 1;
      if (lookupCalls === 1) {
        const timeoutErr = new Error('The operation timed out');
        timeoutErr.name = 'TimeoutError';
        throw timeoutErr;
      }
      return new Response(
        JSON.stringify({ users: [{ localId: 'synthetic-user', disabled: false }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const service = createAuthenticationService(fixture.transport);
    const req = new Request('https://cabms.invalid/api/v1/auth/me', {
      headers: { Authorization: `Bearer ${token}` },
    });

    const result = await service.authenticateRequest(createAuthDb(), req, env);
    assert.equal(lookupCalls, 2);
    assert.ok(result !== null);
    assert.equal(result.userId, 'synthetic-user');
  });
});

test('concurrent requests share in-flight accounts:lookup without weakening validSince or disabled rejection', async t => {
  await t.test('deduplicates concurrent lookup and rejects disabled account', async () => {
    const fixture = await createFirebaseFixture();
    const token = await fixture.token('synthetic-user', 'synthetic@example.invalid');
    let lookupCalls = 0;

    fixture.setLookup(async () => {
      lookupCalls += 1;
      await new Promise(resolve => setTimeout(resolve, 25));
      return new Response(
        JSON.stringify({ users: [{ localId: 'synthetic-user', disabled: true }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const service = createAuthenticationService(fixture.transport);
    const db = createAuthDb();
    const req1 = new Request('https://cabms.invalid/api/v1/auth/me', { headers: { Authorization: `Bearer ${token}` } });
    const req2 = new Request('https://cabms.invalid/api/v1/projects', { headers: { Authorization: `Bearer ${token}` } });

    const [res1, res2] = await Promise.all([
      service.authenticateRequest(db, req1, env),
      service.authenticateRequest(db, req2, env),
    ]);

    assert.equal(lookupCalls, 1);
    assert.equal(res1, null);
    assert.equal(res2, null);
  });

  await t.test('deduplicates concurrent lookup and rejects validSince-revoked token', async () => {
    const fixture = await createFirebaseFixture();
    const token = await fixture.token('synthetic-user', 'synthetic@example.invalid');
    let lookupCalls = 0;
    const futureValidSince = String(Math.floor(Date.now() / 1000) + 3600);

    fixture.setLookup(async () => {
      lookupCalls += 1;
      await new Promise(resolve => setTimeout(resolve, 25));
      return new Response(
        JSON.stringify({ users: [{ localId: 'synthetic-user', disabled: false, validSince: futureValidSince }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const service = createAuthenticationService(fixture.transport);
    const db = createAuthDb();
    const req1 = new Request('https://cabms.invalid/api/v1/auth/me', { headers: { Authorization: `Bearer ${token}` } });
    const req2 = new Request('https://cabms.invalid/api/v1/projects', { headers: { Authorization: `Bearer ${token}` } });

    const [res1, res2] = await Promise.all([
      service.authenticateRequest(db, req1, env),
      service.authenticateRequest(db, req2, env),
    ]);

    assert.equal(lookupCalls, 1);
    assert.equal(res1, null);
    assert.equal(res2, null);
  });
});

test('fails closed with AuthenticationUnavailable when all accounts:lookup retries fail', async () => {
  const fixture = await createFirebaseFixture();
  const token = await fixture.token('synthetic-user', 'synthetic@example.invalid');
  let lookupCalls = 0;

  fixture.setLookup(() => {
    lookupCalls += 1;
    return new Response('upstream unavailable', { status: 503 });
  });

  const service = createAuthenticationService(fixture.transport);
  const req = new Request('https://cabms.invalid/api/v1/auth/me', {
    headers: { Authorization: `Bearer ${token}` },
  });

  await assert.rejects(
    service.authenticateRequest(createAuthDb(), req, env),
    err => err instanceof AuthenticationUnavailable && err.category === 'provider_unavailable',
  );
  assert.equal(lookupCalls, 2);
});
