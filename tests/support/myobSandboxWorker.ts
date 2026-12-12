import { createAuthenticationService } from '../../backend/workers/auth.ts';
import { createWorker } from '../../backend/index.ts';
import { createWorkspaceMyobConnection, type MyobSandboxEnvironment } from '../../backend/modules/accounting/myob/routes.ts';

const company = '11111111-1111-4111-8111-111111111111';
const uid = '22222222-2222-4222-8222-222222222222';
type FixtureEnv = MyobSandboxEnvironment & { TEST_PUBLIC_JWKS: string; TEST_SECRET: string };
let persistedCard: Record<string, unknown> | null = null;
let writes = 0;
let exchanges = 0;
let refreshes = 0;

const provider: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.href === 'https://secure.myob.com/oauth2/v1/authorize') {
    const body = new URLSearchParams(String(init?.body ?? ''));
    if (body.get('grant_type') === 'refresh_token') {
      refreshes++;
      await new Promise(resolve => setTimeout(resolve, 50));
      return Response.json({ access_token: 'access-rotated', refresh_token: 'refresh-rotated', expires_in: 3600 });
    }
    exchanges++;
    return Response.json({
      access_token: 'access-fixture', refresh_token: 'refresh-fixture', expires_in: 30,
      scope: 'sme-company-file sme-contacts-customer',
    });
  }
  const base = `/accountright/${company}/Contact/Customer`;
  if (url.origin !== 'https://api.myob.com' || (url.pathname !== base && url.pathname !== base + '/' + uid)) {
    throw new Error('Unexpected sandbox mock destination');
  }
  if (init?.method === 'POST') {
    writes++;
    const card: Record<string, unknown> = { ...JSON.parse(String(init.body)), UID: uid, RowVersion: 'v1' };
    persistedCard = card;
    if (card.CompanyName === 'CABMS QA Collision') return Response.json(card, { status: 201 });
    // The write succeeded upstream but the caller lost its response.
    return new Response(null, { status: 503 });
  }
  if (init?.method === 'PUT') {
    writes++;
    const body = JSON.parse(String(init.body));
    if (body.RowVersion !== persistedCard?.RowVersion) return new Response(null, { status: 409 });
    persistedCard = { ...body, UID: uid, RowVersion: 'v2' };
    return new Response(null, { status: 204 });
  }
  if (url.pathname === base + '/' + uid && persistedCard) return Response.json(persistedCard);
  return Response.json({ Items: persistedCard ? [persistedCard] : [] });
};

export default {
  async fetch(request: Request, env: FixtureEnv): Promise<Response> {
    if (env.ENVIRONMENT !== 'test' || !env.TEST_SECRET || request.headers.get('X-Fixture-Secret') !== env.TEST_SECRET) {
      return new Response('Forbidden', { status: 403 });
    }
    const authentication = createAuthenticationService(async input => {
      if (String(input) !== 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com') {
        throw new Error('Unexpected auth mock destination');
      }
      return Response.json(JSON.parse(env.TEST_PUBLIC_JWKS), { headers: { 'Cache-Control': 'max-age=0' } });
    });
    if (new URL(request.url).pathname === '/test/stats') return Response.json({ writes, exchanges, refreshes });
    const worker = createWorker(authentication, Date.now,
      (e, workspace) => createWorkspaceMyobConnection(e, workspace, provider));
    return worker.fetch(request, env);
  },
};
