// Disposable restart harness. The application Worker has no dispatch route.
import { dispatchDueCommunications } from '../../backend/modules/communications/operations.ts';
import type { Env } from '../../backend/types.ts';

type TestEnv = Env & { TEST_SECRET: string; TEST_OBSERVER: string };
export default {
  async fetch(request: Request, env: TestEnv): Promise<Response> {
    if (env.ENVIRONMENT !== 'test' || !env.TEST_SECRET || request.headers.get('X-Test-Secret') !== env.TEST_SECRET) {
      return new Response('Forbidden', { status: 403 });
    }
    const url = new URL(request.url);
    if (url.pathname === '/health') return new Response('ready');
    if (url.pathname === '/state') {
      return Response.json(await env.DB.prepare(`SELECT o.state,a.claim_token,d.id AS delivery_id,d.status AS receipt
        FROM communication_operations o LEFT JOIN communication_attempts a
          ON a.workspace_id=o.workspace_id AND a.operation_id=o.operation_id
        LEFT JOIN email_deliveries d ON d.workspace_id=a.workspace_id AND d.id=a.delivery_id
        WHERE o.workspace_id='solarcell' AND o.operation_id='restart-communication'`).all());
    }
    if (url.pathname !== '/tick' || request.method !== 'POST') return new Response('Not found', { status: 404 });
    const now = Number(url.searchParams.get('time'));
    const pause = url.searchParams.get('pause');
    const observe = async (boundary: string, operation: string) => {
      await fetch(new URL('/' + boundary, env.TEST_OBSERVER), {
        method: 'POST', body: operation, headers: { 'X-Test-Pause': String(boundary === pause) },
      });
    };
    await dispatchDueCommunications(env, {
      now: () => now, consent: () => 'GRANTED', outcome: () => 'SENT',
      afterClaim: id => observe('claimed', id),
      afterDelivery: id => observe('accepted', id),
    });
    return new Response('done');
  },
};

