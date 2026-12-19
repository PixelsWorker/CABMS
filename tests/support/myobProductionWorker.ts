import { G01_TEST_AUTH } from './g01SyntheticFixtures.ts';
import type { Env } from '../../backend/types.ts';
import { createAuthenticationService } from '../../backend/workers/auth.ts';
import { createWorker } from '../../backend/index.ts';
import { createProductionMyobReadTransport, validateProductionOAuthConfig, type ProductionMyobEnvironment } from '../../backend/modules/accounting/myob/production.ts';

type FixtureEnv = Env & ProductionMyobEnvironment & { TEST_PUBLIC_JWKS: string; TEST_SECRET: string };

let exchanges = 0;
let refreshes = 0;
let probes = 0;
let missingApiKeys = 0;
let scenario = 'ok';
const origFetch = globalThis.fetch.bind(globalThis);

function makeFakeFetch(jwksJson: string): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.href === 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com') {
      return Response.json(JSON.parse(jwksJson), { headers: { 'Cache-Control': 'max-age=0' } });
    }
    if (url.href === 'https://secure.myob.com/oauth2/v1/authorize') {
      const body = new URLSearchParams(String(init?.body ?? ''));
      if (scenario === 'token_redirect') {
        return new Response(null, { status: 302, headers: { Location: 'https://evil.example/' } });
      }
      if (body.get('grant_type') === 'refresh_token') {
        refreshes++;
        await new Promise(resolve => setTimeout(resolve, 40));
        if (scenario === 'refresh_rejected') return new Response(null, { status: 401 });
        if (scenario === 'refresh_transient') return new Response(null, { status: 503 });
        return Response.json({
          access_token: `prod-access-rotated-${refreshes}`,
          refresh_token: `prod-refresh-rotated-${refreshes}`,
          expires_in: 3600,
          scope: 'sme-company-file sme-contacts-customer sme-general-ledger offline_access',
        });
      }
      exchanges++;
      await new Promise(resolve => setTimeout(resolve, 30));
      if (scenario === 'company_discovery') {
        return Response.json({ access_token: 'discovery-access-only', refresh_token: 'discovery-no-store', expires_in: 3600, scope: 'sme-company-file' });
      }
      if (scenario === 'absent_scopes') {
        return Response.json({ access_token: 'prod-access-1', refresh_token: 'prod-refresh-1', expires_in: 3600 });
      }
      if (scenario === 'invalid_tokens') {
        return Response.json({ access_token: '', refresh_token: 'prod-refresh-1', expires_in: -5, scope: 'sme-company-file' });
      }
      if (scenario === 'forbidden_scope') {
        return Response.json({ access_token: 'prod-access-1', refresh_token: 'prod-refresh-1', expires_in: 3600, scope: 'sme-company-file sme-sales' });
      }
      return Response.json({
        access_token: `prod-access-${exchanges}`,
        refresh_token: `prod-refresh-${exchanges}`,
        expires_in: 3600,
        scope: 'sme-company-file sme-contacts-customer sme-general-ledger offline_access',
      });
    }
    if (url.origin === 'https://api.myob.com') {
      probes++;
      if (new Headers(init?.headers).get('x-myobapi-key') !== 'prod-client-id') missingApiKeys++;
      if (scenario === 'probe_redirect') {
        return new Response(null, { status: 302, headers: { Location: 'https://evil.example/' } });
      }
      if (url.pathname.endsWith('/Company')) {
        if (scenario === 'wrong_probe_company') {
          return Response.json({ CompanyName: 'Wrong Company Pty Ltd' });
        }
        return Response.json({ CompanyName: 'Verified Client Pty Ltd' });
      }
      if (url.pathname.endsWith('/GeneralLedger/Account')) {
        return Response.json({ Items: [
          { UID: 'aaaaaaaa-1111-4111-8111-111111111111', Name: 'Sales', DisplayID: '4-1000', Classification: 'Income', IsActive: true },
          { UID: 'bbbbbbbb-2222-4222-8222-222222222222', Name: 'Office Expense', DisplayID: '6-1000', Classification: 'Expense', IsActive: true },
          { UID: 'cccccccc-3333-4333-8333-333333333333', Name: 'Inactive Sales', DisplayID: '4-2000', Classification: 'Income', IsActive: false },
        ] });
      }
      if (url.pathname.endsWith('/GeneralLedger/TaxCode')) {
        return Response.json({ Items: [{ UID: 'dddddddd-4444-4444-8444-444444444444', Code: 'GST', Description: 'Goods and Services Tax', Type: 'GST_VAT', Rate: 10,
          TaxCollectedAccount: { Name: 'Private ledger details' } }] });
      }
      if (url.pathname.includes('/Contact/Customer')) {
        if (scenario === 'customer_probe_fail') return new Response(null, { status: 403 });
        if (url.pathname.toLowerCase().endsWith('/44444444-5555-4666-8777-888888888888')) {
          return Response.json({ UID: '44444444-5555-4666-8777-888888888888', CompanyName: 'Private Customer Name', Email: 'private@example.test' });
        }
        return Response.json({ Items: [{ UID: 'cust-1', CompanyName: 'Test Customer' }] });
      }
    }
    return origFetch(input, init);
  }) as typeof fetch;
}

export default {
  async fetch(request: Request, env: FixtureEnv): Promise<Response> {
    if (env.ENVIRONMENT !== 'test' || !env.TEST_SECRET || request.headers.get('X-Fixture-Secret') !== env.TEST_SECRET) {
      return new Response('Forbidden', { status: 403 });
    }
    const url = new URL(request.url);
    if (url.pathname === '/test/stats') {
      return Response.json({ exchanges, refreshes, probes, missingApiKeys, scenario });
    }
    if (url.pathname === '/test/scenario' && request.method === 'POST') {
      const body = await request.json() as { scenario: string };
      scenario = body.scenario;
      return Response.json({ scenario });
    }
    const prevFetch = globalThis.fetch;
    globalThis.fetch = makeFakeFetch(env.TEST_PUBLIC_JWKS);
    try {
      if (url.pathname === '/test/read-race' && request.method === 'POST') {
        const config = validateProductionOAuthConfig(env)!;
        const transport = createProductionMyobReadTransport(env.DB, config, 'solarcell', G01_TEST_AUTH.superAdmin.userId);
        const [r1, r2] = await Promise.all([
          transport.fetchWithAutoRefresh('/Contact/Customer?$top=1'),
          transport.fetchWithAutoRefresh('/Contact/Customer?$top=1'),
        ]);
        return Response.json({ s1: r1.status, s2: r2.status, refreshes });
      }
      const authentication = createAuthenticationService(async input => {
        if (String(input) !== 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com') {
          throw new Error('Unexpected auth mock destination');
        }
        return Response.json(JSON.parse(env.TEST_PUBLIC_JWKS), { headers: { 'Cache-Control': 'max-age=0' } });
      });
      const worker = createWorker(authentication, Date.now);
      return await worker.fetch(request, env);
    } finally {
      globalThis.fetch = prevFetch;
    }
  },
};
