// Disposable local workerd entry ONLY. Production wrangler.jsonc uses backend/index.ts.
import { createWorker } from '../../backend/index.ts';
import { createAuthenticationService } from '../../backend/workers/auth.ts';
import type { Env } from '../../backend/types.ts';
import type { D1Database } from '../../backend/db/d1.ts';
import { installG01TestAuthFixtures } from './g01SyntheticFixtures.ts';

type TestEnv = Env & {
  TEST_PUBLIC_JWKS: string;
  TEST_RUN_ID: string;
  TEST_SETUP_SECRET: string;
  TEST_COMMUNICATION_TIME?: string;
};
// One immutable service per local workerd isolate. A new run requires a new isolate.
let service: { runId: string; jwks: string; worker: ReturnType<typeof createWorker> } | undefined;
const evidenceReadBarriers = new Map<string, { entered: boolean; wait: Promise<void>; release: () => void }>();
const signingBatchBarriers = new Map<string, { entered: boolean; wait: Promise<void>; release: () => void }>();

export default {
  async fetch(request: Request, env: TestEnv): Promise<Response> {
    if (env.ENVIRONMENT !== 'test' || !env.TEST_RUN_ID || !env.TEST_SETUP_SECRET) {
      return new Response('Unavailable', { status: 503 });
    }
    if (service && (service.runId !== env.TEST_RUN_ID || service.jwks !== env.TEST_PUBLIC_JWKS)) {
      throw new Error('Test Worker isolate cannot be reused for another run or key set');
    }
    let current = service;
    if (!current) {
      const jwks = env.TEST_PUBLIC_JWKS;
      const transport: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com') {
          return Response.json(JSON.parse(jwks), { headers: { 'Cache-Control': 'max-age=0' } });
        }
        throw new Error('Unexpected test identity transport request');
      };
      const clock = env.TEST_COMMUNICATION_TIME ? () => Date.parse(env.TEST_COMMUNICATION_TIME!) : Date.now;
      current = { runId: env.TEST_RUN_ID, jwks, worker: createWorker(createAuthenticationService(transport), clock) };
      service = current;
    }

    const url = new URL(request.url);
    let response: Response;
    const barrierMatch = /^\/__g01_test\/evidence-read-barrier\/(create|status|release)\/([A-Za-z0-9-]{1,80})$/.exec(url.pathname);
    const signingBarrierMatch = /^\/__g01_test\/signing-batch-barrier\/(create|status|release)\/([A-Za-z0-9-]{1,80})$/.exec(url.pathname);
    if (signingBarrierMatch) {
      if (request.headers.get('X-G01-Test-Setup-Secret') !== env.TEST_SETUP_SECRET) {
        response = new Response('Forbidden', { status: 403 });
      } else if (signingBarrierMatch[1] === 'create' && request.method === 'POST') {
        let release!: () => void;
        const wait = new Promise<void>(resolve => { release = resolve; });
        signingBatchBarriers.set(signingBarrierMatch[2], { entered: false, wait, release });
        response = Response.json({ created: true });
      } else if (signingBarrierMatch[1] === 'status' && request.method === 'GET') {
        const barrier = signingBatchBarriers.get(signingBarrierMatch[2]);
        response = barrier ? Response.json({ entered: barrier.entered }) : new Response('Not found', { status: 404 });
      } else if (signingBarrierMatch[1] === 'release' && request.method === 'POST') {
        const barrier = signingBatchBarriers.get(signingBarrierMatch[2]);
        if (!barrier) response = new Response('Not found', { status: 404 });
        else { barrier.release(); signingBatchBarriers.delete(signingBarrierMatch[2]); response = Response.json({ released: true }); }
      } else {
        response = new Response(null, { status: 405 });
      }
    } else if (barrierMatch) {
      if (request.headers.get('X-G01-Test-Setup-Secret') !== env.TEST_SETUP_SECRET) {
        response = new Response('Forbidden', { status: 403 });
      } else if (barrierMatch[1] === 'create' && request.method === 'POST') {
        let release!: () => void;
        const wait = new Promise<void>(resolve => { release = resolve; });
        evidenceReadBarriers.set(barrierMatch[2], { entered: false, wait, release });
        response = Response.json({ created: true });
      } else if (barrierMatch[1] === 'status' && request.method === 'GET') {
        const barrier = evidenceReadBarriers.get(barrierMatch[2]);
        response = barrier ? Response.json({ entered: barrier.entered }) : new Response('Not found', { status: 404 });
      } else if (barrierMatch[1] === 'release' && request.method === 'POST') {
        const barrier = evidenceReadBarriers.get(barrierMatch[2]);
        if (!barrier) response = new Response('Not found', { status: 404 });
        else { barrier.release(); evidenceReadBarriers.delete(barrierMatch[2]); response = Response.json({ released: true }); }
      } else {
        response = new Response(null, { status: 405 });
      }
    } else if (url.pathname === '/__g01_test/install-auth-fixtures') {
      const allowed = request.method === 'POST'
        && request.headers.get('X-G01-Test-Setup-Secret') === env.TEST_SETUP_SECRET;
      if (!allowed) {
        response = new Response('Forbidden', { status: 403 });
      } else {
        await installG01TestAuthFixtures(env.DB);
        const fk = await env.DB.prepare('PRAGMA foreign_key_check').all();
        if (fk.results.length !== 0) throw new Error('G01 fixture foreign-key violation');
        response = Response.json({ installed: true, counts: [4, 4, 6], foreign_keys_ok: true });
      }
    } else {
      const barrierId = request.headers.get('X-G01-Test-Evidence-Read-Barrier');
      const barrier = barrierId ? evidenceReadBarriers.get(barrierId) : undefined;
      const store = env.PRIVATE_EVIDENCE;
      const signingBarrierId = request.headers.get('X-G01-Test-Signing-Batch-Barrier');
      const signingBarrier = signingBarrierId ? signingBatchBarriers.get(signingBarrierId) : undefined;
      if (signingBarrier && /\/forms\/[^/]+\/sign$/.test(url.pathname)) {
        const statementSql = new WeakMap<object, string>();
        const gatedDb = new Proxy(env.DB, {
          get(target, property) {
            if (property === 'prepare') return (sql: string) => {
              const statement = target.prepare(sql);
              statementSql.set(statement as object, sql);
              return new Proxy(statement, {
                get(statementTarget, statementProperty) {
                  if (statementProperty === 'bind') return (...values: unknown[]) => {
                    const bound = statementTarget.bind(...values);
                    statementSql.set(bound as object, sql);
                    return bound;
                  };
                  const value = Reflect.get(statementTarget, statementProperty, statementTarget);
                  return typeof value === 'function' ? value.bind(statementTarget) : value;
                },
              });
            };
            if (property === 'batch') return async (statements: Parameters<D1Database['batch']>[0]) => {
              const firstSql = statements.length ? statementSql.get(statements[0] as object) ?? '' : '';
              if (/^INSERT INTO compliance_operations\b/.test(firstSql)) {
                signingBarrier.entered = true;
                await signingBarrier.wait;
              }
              return target.batch(statements);
            };
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        response = await current.worker.fetch(request, { ...env, DB: gatedDb });
      } else if (barrier && store) {
        const gatedStore = new Proxy(store, {
          get(target, property) {
            if (property === 'get') return async (key: string) => {
              const object = await target.get(key);
              if (key.startsWith('stage/')) { barrier.entered = true; await barrier.wait; }
              return object;
            };
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        response = await current.worker.fetch(request, { ...env, PRIVATE_EVIDENCE: gatedStore });
      } else {
        response = await current.worker.fetch(request, env);
      }
    }
    const headers = new Headers(response.headers);
    headers.set('X-G01-Test-Run', env.TEST_RUN_ID);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  },
};
