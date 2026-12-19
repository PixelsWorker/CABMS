/** Disposable Workerd entry for user-management integration tests only. */
import { createWorker } from '../../backend/index.ts';
import { createAuthenticationService } from '../../backend/workers/auth.ts';
import type { Env } from '../../backend/types.ts';

export default {
  fetch(request: Request, env: Env & { TEST_PUBLIC_JWKS: string }): Promise<Response> {
    const jwks = env.TEST_PUBLIC_JWKS;
    const transport: typeof fetch = async input => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com') {
        return Response.json(JSON.parse(jwks), { headers: { 'Cache-Control': 'max-age=0' } });
      }
      throw new Error('Unexpected synthetic Firebase request');
    };
    return createWorker(createAuthenticationService(transport)).fetch(request, env);
  },
};
