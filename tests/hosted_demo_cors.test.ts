import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorker } from '../backend/index.ts';
import type { Env } from '../backend/types.ts';

const worker = createWorker();
const devEnv = {
  ENVIRONMENT: 'development',
  CORS_ALLOWED_ORIGINS: 'https://cabms-dev.web.app',
} as Env;

async function preflight(origin: string, env: Env = devEnv) {
  return worker.fetch(new Request('https://api.example.invalid/api/v1/auth/me', {
    method: 'OPTIONS',
    headers: {
      Origin: origin,
      'Access-Control-Request-Method': 'GET',
      'Access-Control-Request-Headers': 'authorization,content-type,if-match,idempotency-key,x-answer-version',
    },
  }), env);
}

test('hosted demo preflight allows the exact cabms-dev Hosting origin and required headers', async () => {
  const response = await preflight('https://cabms-dev.web.app');
  assert.equal(response.status, 204);
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), 'https://cabms-dev.web.app');
  assert.match(response.headers.get('Vary') || '', /(?:^|,\s*)Origin(?:,|$)/i);
  assert.match(response.headers.get('Access-Control-Allow-Methods') || '', /GET/);
  const headers = response.headers.get('Access-Control-Allow-Headers') || '';
  for (const header of ['Authorization', 'Content-Type', 'If-Match', 'Idempotency-Key', 'X-Answer-Version']) {
    assert.ok(headers.toLowerCase().split(/,\s*/).includes(header.toLowerCase()), `${header} is allowed`);
  }
  assert.equal(response.headers.has('Access-Control-Allow-Credentials'), false);
  const exposed = response.headers.get('Access-Control-Expose-Headers') || '';
  assert.ok(exposed.toLowerCase().split(/,\s*/).includes('x-preview-status'));
});

test('local Vite origin remains allowed while arbitrary origins are denied', async () => {
  const local = await preflight('http://localhost:3000');
  assert.equal(local.status, 204);
  assert.equal(local.headers.get('Access-Control-Allow-Origin'), 'http://localhost:3000');

  const denied = await preflight('https://attacker.example');
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.has('Access-Control-Allow-Origin'), false);

  const wildcardConfig = await preflight('https://cabms-dev.web.app', {
    ...devEnv,
    CORS_ALLOWED_ORIGINS: '*',
  } as Env);
  assert.equal(wildcardConfig.status, 403, 'a wildcard configuration never authorizes the hosted demo origin');
  assert.equal(wildcardConfig.headers.has('Access-Control-Allow-Origin'), false);
});

test('actual development responses expose CORS only to the exact allowed origins', async () => {
  for (const origin of ['https://cabms-dev.web.app', 'http://localhost:3000']) {
    const response = await worker.fetch(new Request('https://api.example.invalid/api/v1/auth/me', {
      headers: { Origin: origin },
    }), devEnv);
    assert.equal(response.status, 401, 'the protected endpoint still requires authentication');
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), origin);
    assert.match(response.headers.get('Vary') || '', /(?:^|,\s*)Origin(?:,|$)/i);
    assert.ok((response.headers.get('Access-Control-Expose-Headers') || '').toLowerCase().includes('x-preview-status'));
  }

  const denied = await worker.fetch(new Request('https://api.example.invalid/api/v1/auth/me', {
    headers: { Origin: 'https://attacker.example' },
  }), devEnv);
  assert.equal(denied.status, 401);
  assert.equal(denied.headers.has('Access-Control-Allow-Origin'), false);
});

test('production preflight behavior is unchanged', async () => {
  const response = await preflight('https://cabms-dev.web.app', { ENVIRONMENT: 'production' } as Env);
  assert.equal(response.status, 405);
  assert.equal(response.headers.has('Access-Control-Allow-Origin'), false);
});
