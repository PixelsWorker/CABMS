import test from 'node:test';
import assert from 'node:assert/strict';
import { MYOB_SHARED_SANDBOX_04_GUID, MyobError, requestTokens, validateTokenScopes, type MyobSandboxSettings } from '../backend/modules/accounting/myob/security.ts';
import { SandboxMyobTransport } from '../backend/modules/accounting/myob/transport.ts';

const SETTINGS: MyobSandboxSettings = {
  workspaceId: 'solarcell',
  clientId: 'myob-client-id',
  clientSecret: 'myob-client-secret',
  redirectUri: 'https://cabms.example/api/myob/callback',
  companyGuid: MYOB_SHARED_SANDBOX_04_GUID,
  companyFileToken: 'cf-token',
  enableSalesScope: false,
  allowSandboxWrites: true,
  approvedCustomerIds: new Set(['c1']),
};

test('Failure matrix: strict-this ordinary function fetcher rejects invalid receiver', async () => {
  function strictFetcher(this: unknown, _input: RequestInfo | URL, _init?: RequestInit): Promise<Response> {
    if (this !== undefined && this !== globalThis) {
      throw new TypeError("Illegal invocation: function called with incorrect 'this' reference");
    }
    return Promise.resolve(Response.json({ Items: [{ UID: 'cust-1' }] }));
  }

  const transport = new SandboxMyobTransport(SETTINGS, async () => 'access-token', strictFetcher as typeof fetch);
  const status = await transport.verifyCustomerAccess('solarcell');
  assert.equal(status, 200);
});

test('Failure matrix: timeout, network reject, 302/opaqueredirect, 400/401/403/429/503, invalid JSON, and CRLF headers', async () => {
  const mkTransport = (fetcher: typeof fetch) => new SandboxMyobTransport(SETTINGS, async () => 'access-token', fetcher);

  await assert.rejects(
    () => mkTransport(async () => { throw new DOMException('timed out', 'TimeoutError'); }).verifyCustomerAccess('solarcell'),
    (e: unknown) => e instanceof MyobError && e.code === 'PROVIDER_UNAVAILABLE' && e.failureKind === 'fetch_rejected',
  );

  await assert.rejects(
    () => mkTransport(async () => { throw new TypeError('network error'); }).verifyCustomerAccess('solarcell'),
    (e: unknown) => e instanceof MyobError && e.code === 'PROVIDER_UNAVAILABLE' && e.failureKind === 'fetch_rejected',
  );

  await assert.rejects(
    () => mkTransport(async () => new Response(null, { status: 302, headers: { Location: 'https://evil.example/' } })).verifyCustomerAccess('solarcell'),
    (e: unknown) => e instanceof MyobError && e.code === 'PROVIDER_UNAVAILABLE' && e.failureKind === 'upstream_redirect' && e.upstreamStatus === 302,
  );

  await assert.rejects(
    () => mkTransport(async () => ({ ok: false, status: 0, type: 'opaqueredirect' } as Response)).verifyCustomerAccess('solarcell'),
    (e: unknown) => e instanceof MyobError && e.code === 'PROVIDER_UNAVAILABLE' && e.failureKind === 'upstream_redirect',
  );

  for (const status of [400, 401, 403, 429, 503]) {
    await assert.rejects(
      () => mkTransport(async () => new Response('err', { status, headers: status === 429 ? { 'Retry-After': '15' } : {} })).verifyCustomerAccess('solarcell'),
      (e: unknown) => e instanceof MyobError && e.upstreamStatus === status,
    );
  }

  await assert.rejects(
    () => mkTransport(async () => new Response('not-json', { status: 200 })).verifyCustomerAccess('solarcell'),
    (e: unknown) => e instanceof MyobError && e.code === 'PROVIDER_UNAVAILABLE' && e.failureKind === 'response_validation_failed',
  );

  // CRLF in credential-bearing header -> rejected pre-dispatch
  const crlfTransport = new SandboxMyobTransport({ ...SETTINGS, companyFileToken: 'bad\r\ntoken' }, async () => 'access-token', async () => {
    throw new Error('should not dispatch');
  });
  await assert.rejects(
    () => crlfTransport.verifyCustomerAccess('solarcell'),
    (e: unknown) => e instanceof MyobError && e.code === 'INVALID_REQUEST' && e.exceptionHint === 'invalid_header',
  );
});

test('Failure matrix: OAuth scope acceptance/rejection and refresh-token rules', async () => {
  assert.equal(validateTokenScopes(SETTINGS, 'sme-company-file sme-contacts-customer openid offline_access', true)?.ok, true);
  assert.equal(validateTokenScopes(SETTINGS, undefined, true)?.ok, false);
  assert.equal(validateTokenScopes(SETTINGS, 123, true)?.ok, false);
  assert.equal(validateTokenScopes(SETTINGS, 'sme-company-file', true)?.ok, false);
  assert.equal(validateTokenScopes(SETTINGS, 'sme-company-file sme-contacts-customer sme-sales', true)?.ok, false);

  const refreshed = await requestTokens(
    SETTINGS,
    { refreshToken: 'ref-1' },
    async () => Response.json({ access_token: 'new-acc', refresh_token: 'new-ref', expires_in: 1200 }),
    Date.now(),
  );
  assert.equal(refreshed.accessToken, 'new-acc');
});
