import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const { createTestHarness } = createRequire(import.meta.url)('wrangler');

test('workerd globalThis.fetch accepts redirect: manual and MYOB fails closed on 302', { timeout: 45_000 }, async t => {
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/redirect')) {
      res.writeHead(302, { Location: 'http://127.0.0.1/ok' });
      res.end();
      return;
    }
    if (req.url?.startsWith('/token-ok')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        access_token: 'workerd-access',
        refresh_token: 'workerd-refresh',
        expires_in: 1200,
        scope: 'sme-company-file sme-contacts-customer',
      }));
      return;
    }
    if (req.url?.startsWith('/customer-ok')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ Items: [{ UID: '22222222-2222-4222-8222-222222222222' }] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', () => resolveListen()));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const dir = mkdtempSync(join(tmpdir(), 'cabms-myob-redirect-workerd-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const upstreamEntry = join(dir, 'upstream.ts');
  writeFileSync(upstreamEntry, `
export default {
  async fetch() {
    return new Response(null, { status: 302, headers: { Location: 'https://evil.example/steal' } });
  },
};
`);
  const workerEntry = join(dir, 'worker.ts');
  const securityPath = resolve('backend/modules/accounting/myob/security.ts').replaceAll('\\', '/');
  const transportPath = resolve('backend/modules/accounting/myob/transport.ts').replaceAll('\\', '/');
  writeFileSync(workerEntry, `
import { MyobError, MYOB_SHARED_SANDBOX_04_GUID, requestTokens } from ${JSON.stringify(securityPath)};
import { SandboxMyobTransport } from ${JSON.stringify(transportPath)};

const settings = {
  workspaceId: 'solarcell',
  companyGuid: MYOB_SHARED_SANDBOX_04_GUID,
  clientId: 'fixture-client',
  clientSecret: 'fixture-secret',
  redirectUri: 'https://cabms.test/oauth/myob',
  enableSalesScope: false,
  allowSandboxWrites: true,
  approvedCustomerIds: new Set(['CUST-FIXTURE']),
};
const card = {
  identity: { kind: 'company' as const, name: 'CABMS QA Example' },
  contactPerson: 'QA',
  email: 'qa@example.test',
  phone: '',
  billingAddress: '',
};

export default {
  async fetch(request: Request, env: { TARGET_BASE: string; UPSTREAM: { fetch: typeof fetch } }) {
    const url = new URL(request.url);
    const forward = (path: string): typeof fetch => (_input, init) => globalThis.fetch(env.TARGET_BASE + path, init);
    const upstreamRedirect: typeof fetch = (_input, init) => env.UPSTREAM.fetch('https://upstream.local/redirect', init);
    if (url.pathname === '/token-ok') {
      const tokens = await requestTokens(settings, { code: 'fixture-code' }, forward('/token-ok'), 1_000_000);
      return Response.json({ ok: true, accessToken: tokens.accessToken });
    }
    if (url.pathname === '/token-redirect') {
      try {
        await requestTokens(settings, { code: 'fixture-code' }, upstreamRedirect, 1_000_000);
        return Response.json({ ok: false }, { status: 500 });
      } catch (error) {
        if (error instanceof MyobError) {
          return Response.json({ code: error.code, failureKind: error.failureKind, upstreamStatus: error.upstreamStatus });
        }
        throw error;
      }
    }
    if (url.pathname === '/verify-ok') {
      const transport = new SandboxMyobTransport(settings, async () => 'workerd-access', forward('/customer-ok'));
      const status = await transport.verifyCustomerAccess('solarcell');
      return Response.json({ status });
    }
    if (url.pathname === '/verify-redirect') {
      const transport = new SandboxMyobTransport(settings, async () => 'workerd-access', upstreamRedirect);
      try {
        await transport.verifyCustomerAccess('solarcell');
        return Response.json({ ok: false }, { status: 500 });
      } catch (error) {
        if (error instanceof MyobError) {
          return Response.json({ code: error.code, failureKind: error.failureKind, upstreamStatus: error.upstreamStatus });
        }
        throw error;
      }
    }
    if (url.pathname === '/create-redirect') {
      const transport = new SandboxMyobTransport(settings, async () => 'workerd-access', upstreamRedirect);
      return Response.json(await transport.createCustomer('solarcell', 'CUST-FIXTURE', 'op-1', card));
    }
    return new Response('not found', { status: 404 });
  },
};
`);

  const upstreamName = `myob-redirect-upstream-${randomUUID()}`;
  const upstreamConfig = join(dir, 'upstream.wrangler.json');
  writeFileSync(upstreamConfig, JSON.stringify({
    name: upstreamName,
    main: upstreamEntry,
    compatibility_date: '2026-10-28',
    compatibility_flags: ['nodejs_compat'],
  }));

  const name = `myob-redirect-test-${randomUUID()}`;
  const config = join(dir, 'wrangler.json');
  writeFileSync(config, JSON.stringify({
    name,
    main: workerEntry,
    compatibility_date: '2026-10-28',
    compatibility_flags: ['nodejs_compat'],
    services: [{ binding: 'UPSTREAM', service: upstreamName }],
    vars: { TARGET_BASE: baseUrl },
  }));

  const harness = createTestHarness({ workers: [{ configPath: upstreamConfig }, { configPath: config }] });
  try {
    await harness.listen();
    const worker = harness.getWorker(name);

    const tokenOk = await worker.fetch('http://localhost/token-ok');
    assert.equal(tokenOk.status, 200);
    assert.deepEqual(await tokenOk.json(), { ok: true, accessToken: 'workerd-access' });

    const tokenRedirect = await worker.fetch('http://localhost/token-redirect');
    assert.equal(tokenRedirect.status, 200);
    assert.deepEqual(await tokenRedirect.json(), {
      code: 'PROVIDER_UNAVAILABLE',
      failureKind: 'upstream_redirect',
      upstreamStatus: 302,
    });

    const verifyOk = await worker.fetch('http://localhost/verify-ok');
    assert.equal(verifyOk.status, 200);
    assert.deepEqual(await verifyOk.json(), { status: 200 });

    const verifyRedirect = await worker.fetch('http://localhost/verify-redirect');
    assert.equal(verifyRedirect.status, 200);
    assert.deepEqual(await verifyRedirect.json(), {
      code: 'PROVIDER_UNAVAILABLE',
      failureKind: 'upstream_redirect',
      upstreamStatus: 302,
    });

    const createRedirect = await worker.fetch('http://localhost/create-redirect');
    assert.equal(createRedirect.status, 200);
    assert.deepEqual(await createRedirect.json(), {
      kind: 'uncertain',
      code: 'RECONCILIATION_REQUIRED',
    });
  } finally {
    await harness.close();
  }
});
