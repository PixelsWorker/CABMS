import assert from 'node:assert/strict';
import test from 'node:test';
import { MYOB_SHARED_SANDBOX_04_GUID, parseMyobCallback, createMyobAuthorizationUrl, MyobTokenVault, assertSandboxSettings, MyobError, requestTokens } from '../backend/modules/accounting/myob/security.ts';
import { createWorkspaceMyobConnection, handleMyobSandbox } from '../backend/modules/accounting/myob/routes.ts';
import { MyobConnection } from '../backend/modules/accounting/myob/connection.ts';
import { SandboxMyobTransport } from '../backend/modules/accounting/myob/transport.ts';
import { createLocalD1Database, type LocalD1Database } from '../backend/db/d1.ts';
import { runLocalMigrations } from '../backend/db/migrate.ts';
import type { AuthenticationService } from '../backend/workers/auth.ts';
import { createFirebaseFixture } from './support/firebaseTokens.ts';
import { G01_TEST_AUTH, installG01TestAuthFixtures } from './support/g01SyntheticFixtures.ts';

const companyGuid = MYOB_SHARED_SANDBOX_04_GUID;
const customerUid = '22222222-2222-4222-8222-222222222222';
const rejectedGuid = '33333333-3333-4333-8333-333333333333';
const settings = {
  workspaceId: 'solarcell',
  companyGuid,
  forbiddenGuid: rejectedGuid,
  clientId: 'fixture-client',
  clientSecret: 'fixture-secret',
  redirectUri: 'https://cabms.test/oauth/myob',
  enableSalesScope: false,
  allowSandboxWrites: true,
  approvedCustomerIds: new Set(['CUST-FIXTURE']),
};
const state = 'a'.repeat(64);
const card = { identity: { kind: 'company' as const, name: 'CABMS synthetic contact' }, contactPerson: 'Synthetic', email: 'nobody@example.test', phone: '', billingAddress: '' };

test('sandbox settings hard-pin Shared Sandbox 04 and allow only an absent or distinct valid exclusion GUID', () => {
  assert.equal(assertSandboxSettings({ ...settings, forbiddenGuid: undefined }), companyGuid);
  assert.throws(() => assertSandboxSettings({ ...settings, companyGuid: rejectedGuid }));
  assert.throws(() => assertSandboxSettings({ ...settings, forbiddenGuid: 'not-a-guid' }));
  assert.throws(() => assertSandboxSettings({ ...settings, forbiddenGuid: companyGuid.toUpperCase() }));
  assert.equal(assertSandboxSettings({ ...settings, forbiddenGuid: rejectedGuid }), companyGuid);
});

test('connection factory permits strict sandbox without exclusion but rejects non-sandbox or conflicting identities', () => {
  const base = {
    DB: {} as never, MYOB_ACCOUNTING_MODE: 'sandbox' as const, MYOB_SANDBOX_WORKSPACE: 'solarcell',
    MYOB_SANDBOX_COMPANY_GUID: companyGuid, MYOB_CLIENT_ID: 'fixture-client', MYOB_CLIENT_SECRET: 'fixture-secret',
    MYOB_CALLBACK_URI: 'https://cabms.test/oauth/myob', MYOB_TOKEN_ENCRYPTION_KEY: 'ab'.repeat(32),
    MYOB_SANDBOX_APPROVED_SALES_SCOPE: 'false', MYOB_SANDBOX_APPROVED_WRITES: 'false',
  };
  assert.ok(createWorkspaceMyobConnection(base as never, 'solarcell'));
  assert.equal(createWorkspaceMyobConnection({ ...base, MYOB_ACCOUNTING_MODE: 'production' } as never, 'solarcell'), null);
  assert.equal(createWorkspaceMyobConnection({ ...base, MYOB_ACCOUNTING_MODE: 'synthetic' } as never, 'solarcell'), null);
  assert.equal(createWorkspaceMyobConnection({ ...base, MYOB_SANDBOX_COMPANY_GUID: rejectedGuid } as never, 'solarcell'), null);
  assert.equal(createWorkspaceMyobConnection({ ...base, MYOB_FORBIDDEN_PRODUCTION_GUID: 'invalid' } as never, 'solarcell'), null);
  assert.equal(createWorkspaceMyobConnection({ ...base, MYOB_FORBIDDEN_PRODUCTION_GUID: companyGuid } as never, 'solarcell'), null);
  assert.equal(createWorkspaceMyobConnection(base as never, 'smart_home'), null);
});

test('OAuth start uses exact callback, current least-privilege scopes and consent', () => {
  const url = new URL(createMyobAuthorizationUrl(settings, state));
  assert.equal(url.origin, 'https://secure.myob.com');
  assert.equal(url.searchParams.get('state'), state);
  assert.equal(url.searchParams.get('redirect_uri'), settings.redirectUri);
  assert.equal(url.searchParams.get('prompt'), 'consent');
  assert.equal(url.searchParams.get('scope'), 'sme-company-file sme-contacts-customer');
  assert.throws(() => createMyobAuthorizationUrl({ ...settings, redirectUri: 'https://oauth.pstmn.io/v1/browser-callback' }, state));
});

test('callback rejects duplicate, mismatching, or ambiguous file identity', () => {
  const url = new URL(settings.redirectUri);
  url.search = new URLSearchParams({ code: 'fixture-code', state, businessId: companyGuid, businessName: 'MYOB Shared Sandbox 04' }).toString();
  assert.equal(parseMyobCallback(settings, url).code, 'fixture-code');
  url.searchParams.set('businessId', rejectedGuid);
  assert.throws(() => parseMyobCallback(settings, url), (error: unknown) => error instanceof MyobError && error.code === 'COMPANY_NOT_AUTHORIZED');
  url.searchParams.set('businessId', companyGuid);
  url.searchParams.append('businessId', companyGuid);
  assert.throws(() => parseMyobCallback(settings, url));
});

test('OAuth token exchange preserves a provider 503 Retry-After hint without exposing provider text', async () => {
  await assert.rejects(
    () => requestTokens(settings, { code: 'fixture-code' }, async () =>
      new Response('provider diagnostics must not escape', { status: 503, headers: { 'Retry-After': '20' } }), Date.now()),
    (error: unknown) => error instanceof MyobError && error.code === 'PROVIDER_UNAVAILABLE' && error.retryAfterSeconds === 20
  );
});

test('MYOB callback returns a safe 503 and forwards provider Retry-After', async t => {
  const diagnostics: string[] = [];
  const originalInfo = console.info;
  console.info = (...values: unknown[]) => { diagnostics.push(values.map(String).join(' ')); };
  t.after(() => { console.info = originalInfo; });
  const db = createLocalD1Database() as LocalD1Database;
  t.after(() => db.getSqliteHandle().close());
  await runLocalMigrations(db, { disposableTest: true });
  await installG01TestAuthFixtures(db);
  const firebase = await createFirebaseFixture();
  const account = G01_TEST_AUTH.ownerAdmin;
  const auth = {
    authenticateRequest: async () => ({
      userId: account.userId, email: account.email, displayName: account.name,
      providerId: 'firebase', providerSubjectId: account.uid,
    }),
  } as unknown as AuthenticationService;
  const bearer = await firebase.token(account.uid, account.email);
  const calls: string[] = [];
  let providerAvailable = false;
  const connection = new MyobConnection(db, settings, new MyobTokenVault('00'.repeat(32)), async input => {
    const url = String(input);
    calls.push(url);
    if (!providerAvailable) return new Response('private provider diagnostics', { status: 503, headers: { 'Retry-After': '20' } });
    if (url.includes('/oauth2/v1/authorize')) return Response.json({
      access_token: 'fixture-access-token', refresh_token: 'fixture-refresh-token', expires_in: 3600,
      scope: 'sme-company-file sme-contacts-customer',
    });
    return Response.json({ Items: [] });
  });
  const authorization = new URL(await connection.begin({ userId: account.userId, providerSubjectId: account.uid }));
  const callback = new URL(settings.redirectUri);
  callback.search = new URLSearchParams({
    code: 'fixture-code', state: authorization.searchParams.get('state')!,
    businessId: companyGuid, businessName: 'MYOB Shared Sandbox 04',
  }).toString();
  const env = { DB: db, ENVIRONMENT: 'development', MYOB_ACCOUNTING_MODE: 'sandbox' as const, FIREBASE_PROJECT_ID: 'cabms-test' };
  const factory = (() => connection) as typeof createWorkspaceMyobConnection;

  const response = await handleMyobSandbox(new Request('http://localhost/api/v1/workspaces/solarcell/myob/callback', {
    method: 'POST', headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ callback_url: callback.href }),
  }), env, 'solarcell', 'callback', 'req_00000000-0000-4000-8000-000000000002', undefined, auth, factory);

  assert.equal(response.status, 503);
  assert.equal(response.headers.get('Retry-After'), '20');
  assert.deepEqual(await response.json(), {
    code: 'PROVIDER_UNAVAILABLE', request_id: 'req_00000000-0000-4000-8000-000000000002',
  });
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes('/oauth2/v1/authorize'));
  const diagnosticRecords = diagnostics.map(line => JSON.parse(line) as Record<string, unknown>);
  const exchangeFailure = diagnosticRecords.find(record => record.stage === 'token_exchange' && record.outcome === 'FAILED');
  assert.deepEqual(exchangeFailure, {
    timestamp: exchangeFailure?.timestamp, event: 'MYOB_CALLBACK_DIAGNOSTIC',
    request_id: 'req_00000000-0000-4000-8000-000000000002', stage: 'token_exchange', outcome: 'FAILED',
    error_code: 'PROVIDER_UNAVAILABLE', upstream_status: 503, failure_kind: 'upstream_http_error',
  });
  assert.ok(diagnosticRecords.some(record => record.stage === 'session_consume' && record.outcome === 'SUCCEEDED'));
  const diagnosticText = diagnostics.join('\n');
  assert.doesNotMatch(diagnosticText, /fixture-code|fixture-client|fixture-secret|private provider diagnostics|access_token|refresh_token/i);
  assert.ok(!diagnosticText.includes(authorization.searchParams.get('state')!), 'raw OAuth state is not logged');

  const diagnosticsBeforeProductionReplay = diagnostics.length;
  const productionEnv = { ...env, ENVIRONMENT: 'production' };
  const replay = await handleMyobSandbox(new Request('http://localhost/api/v1/workspaces/solarcell/myob/callback', {
    method: 'POST', headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ callback_url: callback.href }),
  }), productionEnv, 'solarcell', 'callback', 'req_00000000-0000-4000-8000-000000000003', undefined, auth, factory);

  assert.equal(replay.status, 403, 'a failed token exchange consumes the OAuth state; replay requires a fresh authorization');
  assert.deepEqual(await replay.json(), {
    code: 'AUTHORIZATION_REQUIRED', request_id: 'req_00000000-0000-4000-8000-000000000003',
  });
  assert.equal(calls.length, 1, 'replaying a consumed callback must not retry the provider exchange');
  assert.equal(diagnostics.length, diagnosticsBeforeProductionReplay, 'callback diagnostics are disabled outside development');

  providerAvailable = true;
  await db.prepare('UPDATE myob_oauth_sessions SET consumed_at=? WHERE workspace_id=?')
    .bind(Date.now() - 31_000, 'solarcell').run();
  const authorization2 = new URL(await connection.begin({ userId: account.userId, providerSubjectId: account.uid }));
  const callback2 = new URL(settings.redirectUri);
  callback2.search = new URLSearchParams({
    code: 'fixture-code-2', state: authorization2.searchParams.get('state')!,
    businessId: companyGuid, businessName: 'MYOB Shared Sandbox 04',
  }).toString();
  const success = await handleMyobSandbox(new Request('http://localhost/api/v1/workspaces/solarcell/myob/callback', {
    method: 'POST', headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ callback_url: callback2.href }),
  }), env, 'solarcell', 'callback', 'req_00000000-0000-4000-8000-000000000009', undefined, auth, factory);
  assert.equal(success.status, 200);
  const successfulStages = new Set(diagnostics.map(line => JSON.parse(line) as Record<string, unknown>)
    .filter(record => record.request_id === 'req_00000000-0000-4000-8000-000000000009' && record.outcome === 'SUCCEEDED')
    .map(record => record.stage as string));
  for (const stage of ['callback_identity_validation', 'state_digest', 'config_digest', 'session_consume',
    'token_exchange', 'sandbox_access_validation', 'token_encryption', 'connection_persist', 'callback_final']) {
    assert.ok(successfulStages.has(stage), `diagnostics include stage ${stage}`);
  }
  const finalSuccess = diagnostics.map(line => JSON.parse(line) as Record<string, unknown>).find(record =>
    record.request_id === 'req_00000000-0000-4000-8000-000000000009' && record.stage === 'callback_final' && record.outcome === 'SUCCEEDED');
  assert.equal(finalSuccess?.http_status, 200, 'final callback outcome includes response status after connection.status()');
  assert.equal(calls.length, 3, 'fresh authorization performs one exchange and one read-only sandbox validation');
  assert.doesNotMatch(diagnostics.join('\n'), /fixture-code-2|fixture-access-token|fixture-refresh-token/i);
});

test('vault ciphertext is bound to workspace, company and nonce', async () => {
  const vault = new MyobTokenVault('00'.repeat(32));
  const value = { accessToken: 'fixture-access', refreshToken: 'fixture-refresh', expiresAt: 1000 };
  const a = await vault.seal(settings.workspaceId, companyGuid, value);
  const b = await vault.seal(settings.workspaceId, companyGuid, value);
  assert.notEqual(a, b);
  assert.ok(!a.includes(value.accessToken));
  assert.deepEqual(await vault.open(settings.workspaceId, companyGuid, a), value);
  await assert.rejects(() => vault.open('other', companyGuid, a));
  await assert.rejects(() => vault.open(settings.workspaceId, rejectedGuid, a));
});

test('customer POST is pinned, handles Location and verifies exact customer reference', async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  let file: Record<string, unknown> = {};
  const transport = new SandboxMyobTransport(settings, async () => 'fixture-access', async (input, init) => {
    const url = String(input);
    requests.push({ url, init });
    if (init?.method === 'POST') {
      file = JSON.parse(String(init.body));
      return new Response(null, { status: 201, headers: { Location: `https://api.myob.com/accountright/${companyGuid}/Contact/Customer/${customerUid}` } });
    }
    return Response.json({ UID: customerUid, RowVersion: 'fixture-version', ...file });
  });
  const result = await transport.createCustomer('solarcell', 'CUST-FIXTURE', 'fixture-operation', card);
  assert.equal(result.kind, 'confirmed');
  assert.equal(requests.length, 2);
  assert.equal(requests[0].init?.redirect, 'manual');
  assert.equal(requests[0].url, `https://api.myob.com/accountright/${companyGuid}/Contact/Customer`);
  assert.equal((await transport.createCustomer('other', 'CUST-FIXTURE', 'fixture-operation', card)).kind, 'rejected');
  assert.equal(requests.length, 2);
});

test('ambiguous create and untrusted Location never retry or forward credentials', async () => {
  for (const response of [
    () => { throw new Error('fixture transport loss'); },
    () => new Response(null, { status: 503 }),
    () => new Response(null, { status: 201, headers: { Location: 'https://untrusted.test/location' } }),
  ]) {
    let count = 0;
    const transport = new SandboxMyobTransport(settings, async () => 'fixture-access', async () => {
      count++;
      return response();
    });
    assert.equal((await transport.createCustomer('solarcell', 'CUST-FIXTURE', 'fixture-operation', card)).kind, 'uncertain');
    assert.equal(count, 1);
  }
});

test('invoice transport sends the exact workspace-pinned customer, terms, and rounded payload', async () => {
  const accountUid = '44444444-4444-4444-8444-444444444444';
  const taxCodeUid = '55555555-5555-4555-8555-555555555555';
  const invoiceUid = '66666666-6666-4666-8666-666666666666';
  const input = {
    companyGuid, customerUid, reference: 'CABMS-QA-001', issueDate: '2026-12-02', dueDate: '2026-12-16',
    currency: 'AUD' as const, subtotalMinor: 101, taxMinor: 10, totalMinor: 111,
    lines: [{ description: 'Fixture service', quantity: 1.005, unitAmountMinor: 100, lineTotalMinor: 101,
      taxTreatment: 'GST' as const, ledgerAccountUid: accountUid, taxCodeUid }],
  };
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const transport = new SandboxMyobTransport({ ...settings, enableSalesScope: true }, async () => 'fixture-access', async (url, init) => {
    requests.push({ url: String(url), init });
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(body.Customer, { UID: customerUid });
    assert.deepEqual(body.Terms, { PaymentIsDue: 'InAGivenNumberOfDays', BalanceDueDate: 14 });
    assert.equal(body.Lines[0].Total, 1.01);
    assert.deepEqual(body.Lines[0].TaxCode, { UID: taxCodeUid });
    assert.equal(body.OnlinePaymentMethod, 'None');
    return Response.json({
      UID: invoiceUid, Customer: { UID: customerUid }, Terms: { DueDate: '2026-12-16T00:00:00' },
      Number: '0000000400001', CustomerPurchaseOrderNumber: input.reference, RowVersion: 'invoice-version',
      Status: 'Open', Subtotal: 1.01, TotalTax: 0.1, TotalAmount: 1.11, BalanceDueAmount: 1.11,
    });
  });

  const result = await transport.createInvoice('solarcell', 'fixture-invoice-operation', input);
  assert.equal(result.kind, 'confirmed');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, `https://api.myob.com/accountright/${companyGuid}/Sale/Invoice/Service`);
  assert.equal(requests[0].init?.method, 'POST');
  assert.equal(requests[0].init?.redirect, 'manual');
  if (result.kind === 'confirmed') {
    assert.deepEqual(result.receipt, {
      uid: invoiceUid, rowVersion: 'invoice-version', number: '0000000400001', reference: input.reference,
      customerUid, dueDate: input.dueDate, paymentState: 'unpaid', subtotalMinor: 101, taxMinor: 10,
      totalMinor: 111, balanceDueMinor: 111,
    });
  }
});


test('rate-limit rejection is bounded and reports only a safe retry hint', async () => {
  const transport = new SandboxMyobTransport(settings, async () => 'fixture-access', async () =>
    new Response('irrelevant provider detail', { status: 429, headers: { 'Retry-After': '20' } }));
  assert.deepEqual(await transport.createCustomer('solarcell', 'CUST-FIXTURE', 'fixture-operation', card), {
    kind: 'rejected', code: 'RATE_LIMITED', retryAfterSeconds: 20,
  });
});

test('requestTokens rejects 3xx redirects and opaqueredirect fail-closed without reading body', async () => {
  for (const status of [301, 302, 307, 308]) {
    let bodyRead = false;
    const response = {
      status,
      type: 'default',
      ok: false,
      headers: new Headers({ Location: 'https://evil.test/redirect' }),
      json: async () => { bodyRead = true; return {}; },
    } as unknown as Response;
    await assert.rejects(
      () => requestTokens(settings, { code: 'fixture-code' }, async () => response, Date.now()),
      (error: unknown) =>
        error instanceof MyobError &&
        error.code === 'PROVIDER_UNAVAILABLE' &&
        error.failureKind === 'upstream_redirect' &&
        error.upstreamStatus === status,
    );
    assert.equal(bodyRead, false);
  }
  const opaque = {
    status: 0,
    type: 'opaqueredirect',
    ok: false,
    headers: new Headers(),
    json: async () => { throw new Error('must not read body'); },
  } as unknown as Response;
  await assert.rejects(
    () => requestTokens(settings, { code: 'fixture-code' }, async () => opaque, Date.now()),
    (error: unknown) =>
      error instanceof MyobError &&
      error.code === 'PROVIDER_UNAVAILABLE' &&
      error.failureKind === 'upstream_redirect' &&
      error.upstreamStatus === undefined,
  );
});

test('SandboxMyobTransport fails closed on GET redirects and returns uncertain on POST/PUT redirects', async () => {
  for (const makeResponse of [
    () => new Response(null, { status: 302, headers: { Location: 'https://evil.test/redirect' } }),
    () => ({ status: 0, type: 'opaqueredirect', ok: false, headers: new Headers() } as unknown as Response),
  ]) {
    const transport = new SandboxMyobTransport(settings, async () => 'fixture-access', async () => makeResponse());
    await assert.rejects(
      () => transport.verifyCustomerAccess('solarcell'),
      (error: unknown) =>
        error instanceof MyobError &&
        error.code === 'PROVIDER_UNAVAILABLE' &&
        error.failureKind === 'upstream_redirect',
    );
    const lookup = await transport.lookupCustomer('solarcell', { reference: 'CB0123456789ABC' });
    assert.equal(lookup.kind, 'rejected');
    assert.deepEqual(await transport.createCustomer('solarcell', 'CUST-FIXTURE', 'op-2', card), {
      kind: 'uncertain', code: 'RECONCILIATION_REQUIRED',
    });
  }
});

test('callback diagnostics classify all 5 failure_kinds in dev without leaking secrets or error messages', async t => {
  const diagnostics: string[] = [];
  const originalInfo = console.info;
  console.info = (...values: unknown[]) => { diagnostics.push(values.map(String).join(' ')); };
  t.after(() => { console.info = originalInfo; });
  const db = createLocalD1Database() as LocalD1Database;
  t.after(() => db.getSqliteHandle().close());
  await runLocalMigrations(db, { disposableTest: true });
  await installG01TestAuthFixtures(db);
  const firebase = await createFirebaseFixture();
  const account = G01_TEST_AUTH.ownerAdmin;
  const auth = {
    authenticateRequest: async () => ({
      userId: account.userId, email: account.email, displayName: account.name,
      providerId: 'firebase', providerSubjectId: account.uid,
    }),
  } as unknown as AuthenticationService;
  const bearer = await firebase.token(account.uid, account.email);

  const scenarios: Array<{
    name: string;
    fetcher: typeof fetch;
    expectedKind: string;
    expectedException?: string;
    expectedStatus: number;
  }> = [
    {
      name: 'fetch_rejected',
      fetcher: async () => { throw new TypeError('secret-message-must-not-leak'); },
      expectedKind: 'fetch_rejected',
      expectedException: 'TypeError',
      expectedStatus: 503,
    },
    {
      name: 'upstream_redirect',
      fetcher: async () => new Response('secret-body', { status: 302, headers: { Location: 'https://evil.test/secret' } }),
      expectedKind: 'upstream_redirect',
      expectedStatus: 503,
    },
    {
      name: 'upstream_http_error',
      fetcher: async () => new Response('secret-body', { status: 503 }),
      expectedKind: 'upstream_http_error',
      expectedStatus: 503,
    },
    {
      name: 'response_validation_failed',
      fetcher: async () => Response.json({ access_token: 'tok-secret', refresh_token: 'ref-secret', expires_in: 0 }),
      expectedKind: 'response_validation_failed',
      expectedStatus: 503,
    },
  ];

  for (const scenario of scenarios) {
    diagnostics.length = 0;
    await db.prepare('DELETE FROM myob_oauth_sessions').run();
    const env = {
      DB: db, ENVIRONMENT: 'development', MYOB_ACCOUNTING_MODE: 'sandbox' as const, MYOB_SANDBOX_WORKSPACE: 'solarcell',
      MYOB_SANDBOX_COMPANY_GUID: companyGuid, MYOB_CLIENT_ID: 'fixture-client', MYOB_CLIENT_SECRET: 'fixture-secret',
      MYOB_CALLBACK_URI: settings.redirectUri, MYOB_TOKEN_ENCRYPTION_KEY: 'ab'.repeat(32),
    };
    const factory = (e: unknown, w: string) => createWorkspaceMyobConnection(e as never, w, scenario.fetcher);
    const authRes = await handleMyobSandbox(new Request('http://localhost/api/v1/workspaces/solarcell/myob/authorize', {
      method: 'POST', headers: { Authorization: `Bearer ${bearer}` },
    }), env, 'solarcell', 'authorize', 'req_00000000-0000-4000-8000-000000000010', undefined, auth, factory);
    const { authorization_url } = await authRes.json() as { authorization_url: string };
    const stateVal = new URL(authorization_url).searchParams.get('state')!;
    const cb = new URL(settings.redirectUri);
    cb.search = new URLSearchParams({ code: 'fixture-code', state: stateVal, businessId: companyGuid, businessName: 'MYOB Shared Sandbox 04' }).toString();
    const res = await handleMyobSandbox(new Request('http://localhost/api/v1/workspaces/solarcell/myob/callback', {
      method: 'POST', headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ callback_url: cb.href }),
    }), env, 'solarcell', 'callback', 'req_00000000-0000-4000-8000-000000000011', undefined, auth, factory);
    assert.equal(res.status, scenario.expectedStatus, scenario.name);
    const records = diagnostics.map(line => JSON.parse(line) as Record<string, unknown>);
    const failed = records.find(r => r.stage === 'token_exchange' && r.outcome === 'FAILED');
    assert.equal(failed?.failure_kind, scenario.expectedKind, scenario.name);
    if (scenario.expectedException) {
      assert.equal(failed?.exception_name, scenario.expectedException, scenario.name);
    }
    const text = diagnostics.join('\n');
    assert.doesNotMatch(text, /secret-message-must-not-leak|secret-body|tok-secret|ref-secret|evil\.test|fixture-code/i);
  }

  // local_exception via throwing authn
  diagnostics.length = 0;
  const throwingAuth = {
    authenticateRequest: async () => { throw new RangeError('local-secret-must-not-leak'); },
  } as unknown as AuthenticationService;
  const env = {
    DB: db, ENVIRONMENT: 'development', MYOB_ACCOUNTING_MODE: 'sandbox' as const, MYOB_SANDBOX_WORKSPACE: 'solarcell',
    MYOB_SANDBOX_COMPANY_GUID: companyGuid, MYOB_CLIENT_ID: 'fixture-client', MYOB_CLIENT_SECRET: 'fixture-secret',
    MYOB_CALLBACK_URI: settings.redirectUri, MYOB_TOKEN_ENCRYPTION_KEY: 'ab'.repeat(32),
  };
  await assert.rejects(() => handleMyobSandbox(new Request('http://localhost/api/v1/workspaces/solarcell/myob/callback', {
    method: 'POST', headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ callback_url: settings.redirectUri }),
  }), env, 'solarcell', 'callback', 'req_00000000-0000-4000-8000-000000000012', undefined, throwingAuth));
  const localRecords = diagnostics.map(line => JSON.parse(line) as Record<string, unknown>);
  const localFailed = localRecords.find(r => r.stage === 'request_authentication' && r.outcome === 'FAILED');
  assert.equal(localFailed?.failure_kind, 'local_exception');
  assert.equal(localFailed?.exception_name, 'RangeError');
  assert.doesNotMatch(diagnostics.join('\n'), /local-secret-must-not-leak/);
});

test('static guard: backend/, src/, and contracts/ contain zero occurrences of redirect: error', async () => {
  const { readdirSync, readFileSync, statSync } = await import('node:fs');
  const { join } = await import('node:path');
  const matches: string[] = [];
  function walk(dir: string) {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(entry)) {
        const content = readFileSync(full, 'utf8');
        if (/redirect\s*:\s*['"]error['"]/.test(content)) matches.push(full);
      }
    }
  }
  for (const root of ['backend', 'src', 'contracts']) walk(root);
  assert.deepEqual(matches, []);
});

test('requestTokens enforces required scopes, permits only openid/offline_access extras, and rejects unexpected/missing/absent/malformed scopes', async () => {
  const tokenOk = (scope: unknown) => async () => Response.json({
    access_token: 'fixture-access', refresh_token: 'fixture-refresh', expires_in: 1200,
    ...(scope === undefined ? {} : { scope }),
  });

  // 1. Exact required scopes
  let diag1: unknown;
  await requestTokens(settings, { code: 'fixture-code' }, tokenOk('sme-company-file sme-contacts-customer'), Date.now(), undefined, d => { diag1 = d; });
  assert.deepEqual(diag1, {
    outcome: 'scope_accepted', requiredPresent: ['sme-company-file', 'sme-contacts-customer'], recognizedExtra: [], unexpectedCount: 0,
  });

  // 2. Required scopes + openid + offline_access (reordered / extra whitespace)
  let diag2: unknown;
  await requestTokens(settings, { code: 'fixture-code' }, tokenOk('  offline_access   sme-contacts-customer  openid   sme-company-file '), Date.now(), undefined, d => { diag2 = d; });
  assert.deepEqual(diag2, {
    outcome: 'scope_accepted', requiredPresent: ['sme-company-file', 'sme-contacts-customer'], recognizedExtra: ['openid', 'offline_access'], unexpectedCount: 0,
  });

  // 3. enableSalesScope: true + sme-sales (+ openid/offline_access)
  await requestTokens({ ...settings, enableSalesScope: true }, { code: 'fixture-code' },
    tokenOk('sme-company-file sme-contacts-customer sme-sales openid offline_access'), Date.now());

  // 4. sme-sales when enableSalesScope: false -> rejected (scope_extra)
  await assert.rejects(
    () => requestTokens(settings, { code: 'fixture-code' }, tokenOk('sme-company-file sme-contacts-customer sme-sales'), Date.now()),
    (err: unknown) => err instanceof MyobError && err.code === 'AUTHORIZATION_REQUIRED' &&
      err.failureKind === 'response_validation_failed' && err.scopeDiagnostic?.outcome === 'scope_extra' &&
      err.scopeDiagnostic?.unexpectedCount === 1,
  );

  // 5. Unexpected extra scope -> rejected (scope_extra)
  await assert.rejects(
    () => requestTokens(settings, { code: 'fixture-code' }, tokenOk('sme-company-file sme-contacts-customer sme-payroll'), Date.now()),
    (err: unknown) => err instanceof MyobError && err.code === 'AUTHORIZATION_REQUIRED' &&
      err.failureKind === 'response_validation_failed' && err.scopeDiagnostic?.outcome === 'scope_extra' &&
      err.scopeDiagnostic?.unexpectedCount === 1,
  );

  // 6. Missing required scope -> rejected (scope_missing)
  await assert.rejects(
    () => requestTokens(settings, { code: 'fixture-code' }, tokenOk('sme-contacts-customer openid'), Date.now()),
    (err: unknown) => err instanceof MyobError && err.code === 'AUTHORIZATION_REQUIRED' &&
      err.failureKind === 'response_validation_failed' && err.scopeDiagnostic?.outcome === 'scope_missing',
  );

  // 7. Absent scope on initial exchange -> rejected (scope_absent)
  await assert.rejects(
    () => requestTokens(settings, { code: 'fixture-code' }, tokenOk(undefined), Date.now()),
    (err: unknown) => err instanceof MyobError && err.code === 'AUTHORIZATION_REQUIRED' &&
      err.failureKind === 'response_validation_failed' && err.scopeDiagnostic?.outcome === 'scope_absent',
  );

  // 8. Malformed scope on initial exchange -> rejected (scope_invalid)
  for (const bad of ['', '   ', 123, ['sme-company-file'], 'sme-company-file bad$scope']) {
    await assert.rejects(
      () => requestTokens(settings, { code: 'fixture-code' }, tokenOk(bad), Date.now()),
      (err: unknown) => err instanceof MyobError && err.code === 'AUTHORIZATION_REQUIRED' &&
        err.failureKind === 'response_validation_failed' && err.scopeDiagnostic?.outcome === 'scope_invalid',
    );
  }

  // 9. Refresh token with scope: undefined -> succeeds
  await requestTokens(settings, { refreshToken: 'fixture-refresh' }, tokenOk(undefined), Date.now());

  // 10. Refresh token with valid/invalid scopes
  await requestTokens(settings, { refreshToken: 'fixture-refresh' }, tokenOk('sme-company-file sme-contacts-customer openid offline_access'), Date.now());
  for (const badRefresh of ['sme-contacts-customer', 'sme-company-file sme-contacts-customer sme-payroll', 'sme-company-file sme-contacts-customer sme-sales', '']) {
    await assert.rejects(
      () => requestTokens(settings, { refreshToken: 'fixture-refresh' }, tokenOk(badRefresh), Date.now()),
      (err: unknown) => err instanceof MyobError && err.code === 'AUTHORIZATION_REQUIRED' && err.failureKind === 'response_validation_failed',
    );
  }
});

test('callback diagnostics emit allowlisted scope_* outcomes without leaking unexpected scope names or secrets', async t => {
  const diagnostics: string[] = [];
  const originalInfo = console.info;
  console.info = (...values: unknown[]) => { diagnostics.push(values.map(String).join(' ')); };
  t.after(() => { console.info = originalInfo; });
  const db = createLocalD1Database() as LocalD1Database;
  t.after(() => db.getSqliteHandle().close());
  await runLocalMigrations(db, { disposableTest: true });
  await installG01TestAuthFixtures(db);
  const firebase = await createFirebaseFixture();
  const account = G01_TEST_AUTH.ownerAdmin;
  const auth = {
    authenticateRequest: async () => ({
      userId: account.userId, email: account.email, displayName: account.name,
      providerId: 'firebase', providerSubjectId: account.uid,
    }),
  } as unknown as AuthenticationService;
  const bearer = await firebase.token(account.uid, account.email);
  const env = {
    DB: db, ENVIRONMENT: 'development', MYOB_ACCOUNTING_MODE: 'sandbox' as const, MYOB_SANDBOX_WORKSPACE: 'solarcell',
    MYOB_SANDBOX_COMPANY_GUID: companyGuid, MYOB_CLIENT_ID: 'fixture-client', MYOB_CLIENT_SECRET: 'fixture-secret',
    MYOB_CALLBACK_URI: settings.redirectUri, MYOB_TOKEN_ENCRYPTION_KEY: 'ab'.repeat(32),
  };

  const cases: Array<{ scope: unknown; expectedOutcome: string; expectedStatus: number }> = [
    { scope: undefined, expectedOutcome: 'scope_absent', expectedStatus: 403 },
    { scope: '   ', expectedOutcome: 'scope_invalid', expectedStatus: 403 },
    { scope: 'sme-contacts-customer openid', expectedOutcome: 'scope_missing', expectedStatus: 403 },
    { scope: 'sme-company-file sme-contacts-customer secret-extra-scope', expectedOutcome: 'scope_extra', expectedStatus: 403 },
    { scope: 'sme-company-file sme-contacts-customer openid offline_access', expectedOutcome: 'scope_accepted', expectedStatus: 200 },
  ];

  for (const c of cases) {
    diagnostics.length = 0;
    await db.prepare('DELETE FROM myob_oauth_sessions').run();
    const fetcher: typeof fetch = async (url) => {
      if (String(url).includes('/oauth2/v1/authorize')) {
        return Response.json({
          access_token: 'tok-secret', refresh_token: 'ref-secret', expires_in: 1200,
          ...(c.scope === undefined ? {} : { scope: c.scope }),
        });
      }
      return Response.json({ Items: [{ UID: customerUid }] });
    };
    const factory = (e: unknown, w: string) => createWorkspaceMyobConnection(e as never, w, fetcher);
    const authRes = await handleMyobSandbox(new Request('http://localhost/api/v1/workspaces/solarcell/myob/authorize', {
      method: 'POST', headers: { Authorization: `Bearer ${bearer}` },
    }), env, 'solarcell', 'authorize', 'req_00000000-0000-4000-8000-000000000020', undefined, auth, factory);
    const { authorization_url } = await authRes.json() as { authorization_url: string };
    const stateVal = new URL(authorization_url).searchParams.get('state')!;
    const cb = new URL(settings.redirectUri);
    cb.search = new URLSearchParams({ code: 'fixture-code', state: stateVal, businessId: companyGuid, businessName: 'MYOB Shared Sandbox 04' }).toString();
    const res = await handleMyobSandbox(new Request('http://localhost/api/v1/workspaces/solarcell/myob/callback', {
      method: 'POST', headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ callback_url: cb.href }),
    }), env, 'solarcell', 'callback', 'req_00000000-0000-4000-8000-000000000021', undefined, auth, factory);
    assert.equal(res.status, c.expectedStatus);
    const records = diagnostics.map(line => JSON.parse(line) as Record<string, unknown>);
    const exchangeRecord = records.find(r => r.stage === 'token_exchange' && (r.outcome === 'FAILED' || r.outcome === 'SUCCEEDED'));
    assert.equal(exchangeRecord?.scope_outcome, c.expectedOutcome);
    assert.doesNotMatch(diagnostics.join('\n'), /secret-extra-scope|tok-secret|ref-secret|fixture-code|fixture-secret/i);
  }
});
