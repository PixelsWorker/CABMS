// Disposable Workerd process test entry; never used by the deployed Worker.
import { handleQuotations, handlePublicQuotationToken } from '../../backend/workers/routes/quotations.ts';
import { productionAuthenticationService } from '../../backend/workers/auth.ts';
import { G01_TEST_AUTH } from './g01SyntheticFixtures.ts';
import { sendEmail, type EmailEnv } from '../../backend/services/emailService.ts';
import type { Env } from '../../backend/types.ts';

type TestEnv = Env & { TEST_SECRET: string; TEST_PROVIDER: string; TEST_BOUNDARY: string };
export default {
  async fetch(request: Request, env: TestEnv): Promise<Response> {
    if (env.ENVIRONMENT !== 'test' || !env.TEST_SECRET || !env.TEST_PROVIDER || request.headers.get('X-Test-Secret') !== env.TEST_SECRET) return new Response('Forbidden', { status: 403 });
    const path = new URL(request.url).pathname;
    if (path === '/health') return new Response('ready');
    if (path === '/state') {
      const operations = await env.DB.prepare('SELECT operation_id,phase,request_id,delivery_id FROM quotation_dispatch_operations').all();
      const deliveries = await env.DB.prepare('SELECT id,status,request_id,body_text FROM email_deliveries').all();
      const quotes = await env.DB.prepare('SELECT id,acceptance_status FROM quotations').all();
      const events = await env.DB.prepare('SELECT event_type,request_id FROM quotation_events').all();
      const reconciliations = await env.DB.prepare('SELECT operation_id,outcome,evidence_reference FROM quotation_dispatch_reconciliations').all();
      return Response.json({operations:operations.results,deliveries:deliveries.results,quotes:quotes.results,events:events.results,reconciliations:reconciliations.results});
    }
    const publicMatch = /^\/public\/([^/]+)$/.exec(path);
    if (publicMatch) return handlePublicQuotationToken(request, env, publicMatch[1], undefined, crypto.randomUUID());
    const match = /^\/quotes(?:\/([^/]+)(?:\/(send|resend|reconcile-dispatch))?)?$/.exec(path);
    if (!match) return new Response('Not found', { status: 404 });
    const actor = request.headers.get('X-Test-Admin') === env.TEST_SECRET ? G01_TEST_AUTH.ownerAdmin : G01_TEST_AUTH.officeStaff;
    const auth = { ...productionAuthenticationService, authenticateRequest: async () => ({ userId: actor.userId, email: actor.email, displayName: actor.name, providerId: 'firebase', providerSubjectId: actor.uid }) };
    return handleQuotations(request, env, 'solarcell', match[1], match[2], crypto.randomUUID(), auth, {
      fencedDispatcher: true,
      emailDispatcher: async input => {
        if (env.TEST_BOUNDARY === 'before_delivery') await fetch(`${env.TEST_PROVIDER}/before_delivery`, {method:'POST'});
        const emailEnv: EmailEnv = { DB:env.DB, EMAIL_RELAY_URL:'https://synthetic.invalid/send', EMAIL_RELAY_API_KEY:'synthetic-test-only',
          EMAIL_FETCH_OVERRIDE: async (_url,init) => {
            if (env.TEST_BOUNDARY === 'before_dispatch') await fetch(`${env.TEST_PROVIDER}/before_dispatch`, {method:'POST'});
            const response=await fetch(`${env.TEST_PROVIDER}/send`,{method:'POST',body:init?.body});
            if (env.TEST_BOUNDARY === 'after_acceptance') await fetch(`${env.TEST_PROVIDER}/after_acceptance`, {method:'POST'});
            return response;
          } };
        const result=await sendEmail(env.DB,emailEnv,{workspaceId:input.workspaceId,category:'QUOTE',toEmail:input.to,subject:input.subject,bodyText:input.textBody,requestId:input.requestId,beforeProviderDispatch:input.beginDispatch});
        if (env.TEST_BOUNDARY === 'after_delivery') await fetch(`${env.TEST_PROVIDER}/after_delivery`, {method:'POST'});
        return { deliveryId:result.delivery.id,status:result.delivery.status,transport:result.transport_mode };
      },
    });
  },
};
