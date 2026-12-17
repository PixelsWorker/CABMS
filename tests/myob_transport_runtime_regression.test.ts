import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import {
  classifyExceptionHint, MYOB_SHARED_SANDBOX_04_GUID, MyobError, requestTokens,
} from '../backend/modules/accounting/myob/security.ts';
import { SandboxMyobTransport } from '../backend/modules/accounting/myob/transport.ts';

const req = createRequire(import.meta.url);
const { Miniflare, Response: MfResponse } = createRequire(req.resolve('wrangler'))('miniflare');

const baseSettings = {
  workspaceId: 'solarcell',
  companyGuid: MYOB_SHARED_SANDBOX_04_GUID,
  clientId: 'fixture-client',
  clientSecret: 'fixture-secret',
  redirectUri: 'https://cabms.test/oauth/myob',
  enableSalesScope: false,
  allowSandboxWrites: true,
  approvedCustomerIds: new Set(['CUST-FIXTURE']),
};

test('workerd SandboxMyobTransport(..., globalThis.fetch) succeeds with 200 via Miniflare outboundService', { timeout: 45_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cabms-myob-transport-reg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const transportPath = resolve('backend/modules/accounting/myob/transport.ts').replaceAll('\\', '/');
  const securityPath = resolve('backend/modules/accounting/myob/security.ts').replaceAll('\\', '/');
  const workerEntry = join(dir, 'worker.ts');
  writeFileSync(workerEntry, `
import { MYOB_SHARED_SANDBOX_04_GUID, MyobError } from ${JSON.stringify(securityPath)};
import { SandboxMyobTransport } from ${JSON.stringify(transportPath)};

const settings = {
  workspaceId: 'solarcell',
  companyGuid: MYOB_SHARED_SANDBOX_04_GUID,
  clientId: 'fixture-client',
  clientSecret: 'fixture-secret',
  redirectUri: 'https://cabms.test/oauth/myob',
  enableSalesScope: false,
  allowSandboxWrites: false,
  approvedCustomerIds: new Set<string>(),
};

export default {
  async fetch() {
    const transport = new SandboxMyobTransport(settings, async () => 'workerd-access', globalThis.fetch);
    try {
      const status = await transport.verifyCustomerAccess('solarcell');
      return Response.json({ ok: true, status });
    } catch (error) {
      if (error instanceof MyobError) {
        return Response.json({
          ok: false,
          code: error.code,
          failureKind: error.failureKind,
          exceptionName: error.exceptionName,
          exceptionHint: error.exceptionHint,
        });
      }
      return Response.json({ ok: false, error: String(error) }, { status: 500 });
    }
  },
};
`);

  const outfile = join(dir, 'worker.mjs');
  await build({
    entryPoints: [workerEntry],
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    mainFields: ['module', 'main'],
    conditions: ['workerd', 'worker', 'browser'],
    external: ['node:*', 'cloudflare:*'],
  });
  const workerCode = readFileSync(outfile, 'utf8');

  let outboundHost: string | undefined;
  const mf = new Miniflare({
    workers: [{
      config: {
        name: 'myob-transport-reg',
        compatibilityDate: '2026-10-28',
        compatibilityFlags: ['nodejs_compat'],
        manifest: { mainModule: 'worker.mjs', modules: { 'worker.mjs': { contents: workerCode, type: 'esm' } } },
      },
      dev: {
        outboundService: {
          type: 'fetcher',
          async handler(request: Request) {
            const url = new URL(request.url);
            outboundHost = url.hostname;
            if (url.hostname === 'api.myob.com') {
              return new MfResponse(JSON.stringify({ Items: [{ UID: '22222222-2222-4222-8222-222222222222' }] }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              });
            }
            return new MfResponse('unexpected host', { status: 502 });
          },
        },
      },
    }],
  });
  t.after(() => mf.dispose());

  const res = await mf.dispatchFetch('http://localhost/');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, status: 200 });
  assert.equal(outboundHost, 'api.myob.com');
});

test('CRLF and NUL in credential-bearing headers are rejected pre-dispatch without calling fetcher', async () => {
  let called = false;
  const neverFetch: typeof fetch = async () => { called = true; return new Response(null, { status: 200 }); };

  for (const bad of ['abc\r', 'abc\n', 'abc\r\ndef', 'abc\u0000']) {
    const transport = new SandboxMyobTransport({ ...baseSettings, companyFileToken: bad }, async () => 'ok-token', neverFetch);
    await assert.rejects(
      () => transport.verifyCustomerAccess('solarcell'),
      (err: unknown) => err instanceof MyobError && err.code === 'INVALID_REQUEST' && err.failureKind === 'local_exception' && err.exceptionHint === 'invalid_header',
    );
    assert.equal(called, false);

    const tokenTransport = new SandboxMyobTransport(baseSettings, async () => bad, neverFetch);
    await assert.rejects(
      () => tokenTransport.verifyCustomerAccess('solarcell'),
      (err: unknown) => err instanceof MyobError && err.code === 'INVALID_REQUEST' && err.failureKind === 'local_exception' && err.exceptionHint === 'invalid_header',
    );
    assert.equal(called, false);

    await assert.rejects(
      () => requestTokens({ ...baseSettings, clientSecret: bad }, { code: 'fixture-code' }, neverFetch, Date.now()),
      (err: unknown) => err instanceof MyobError && err.code === 'INVALID_REQUEST' && err.failureKind === 'local_exception' && err.exceptionHint === 'invalid_header',
    );
    assert.equal(called, false);
  }
});

test('classifyExceptionHint maps TimeoutError, Illegal invocation, invalid header, invalid url, and other', () => {
  const timeoutErr = new Error('The operation timed out');
  timeoutErr.name = 'TimeoutError';
  assert.equal(classifyExceptionHint(timeoutErr), 'timeout');
  assert.equal(classifyExceptionHint(new TypeError('Illegal invocation: function called with incorrect `this` reference')), 'illegal_invocation');
  assert.equal(classifyExceptionHint(new TypeError('Invalid header value')), 'invalid_header');
  assert.equal(classifyExceptionHint(new TypeError('Invalid URL')), 'invalid_url');
  assert.equal(classifyExceptionHint(new Error('something else')), 'other');
  assert.equal(classifyExceptionHint('not-an-error'), 'other');
});
