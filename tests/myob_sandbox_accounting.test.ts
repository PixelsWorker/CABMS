import assert from 'node:assert/strict';
import test from 'node:test';
import { parseMyobCallback, createMyobAuthorizationUrl, MyobTokenVault } from '../backend/modules/accounting/myob/security.ts';
import { SandboxMyobTransport } from '../backend/modules/accounting/myob/transport.ts';

const companyGuid = '11111111-1111-4111-8111-111111111111';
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
  assert.throws(() => parseMyobCallback(settings, url));
  url.searchParams.set('businessId', companyGuid);
  url.searchParams.append('businessId', companyGuid);
  assert.throws(() => parseMyobCallback(settings, url));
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
  assert.equal(requests[0].init?.redirect, 'error');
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
  assert.equal(requests[0].init?.redirect, 'error');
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
