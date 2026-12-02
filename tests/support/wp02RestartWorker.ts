// Disposable process test entry. Authentication and customer route are production code;
// only Firebase JWKS transport and the MYOB gateway are synthetic.
import { createAuthenticationService } from '../../backend/workers/auth.ts';
import { handleCustomers } from '../../backend/workers/routes/customers.ts';
import { SandboxMyobGateway } from '../../src/services/myobGateway.ts';
import type { Env } from '../../backend/types.ts';

type TestEnv=Env & {TEST_SECRET:string;TEST_JWKS:string;TEST_PROVIDER:string};
export default {
  async fetch(request:Request,env:TestEnv):Promise<Response> {
    if(env.ENVIRONMENT!=='test' || !env.TEST_SECRET || request.headers.get('X-Test-Secret')!==env.TEST_SECRET) return new Response('Forbidden',{status:403});
    const path=new URL(request.url).pathname; if(path==='/health')return new Response('ready');
    const match=/^\/api\/v1\/workspaces\/([^/]+)\/customers(?:\/([^/]+)(?:\/(retry-sync|investigations))?)?$/.exec(path);
    if(!match)return new Response('Not found',{status:404});
    const authentication=createAuthenticationService(async (input)=>{
      const url=typeof input==='string'?input:input instanceof URL?input.href:input.url;
      if(url==='https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com') return Response.json(JSON.parse(env.TEST_JWKS));
      throw new Error('Unexpected identity transport');
    });
    const gateway=new SandboxMyobGateway(); const retry=gateway.retryCustomerSync.bind(gateway);
    gateway.retryCustomerSync=async (...args)=>{
      await fetch(`${env.TEST_PROVIDER}/retry`,{method:'POST'});
      return retry(...args);
    };
    return handleCustomers(request,env,match[1],match[2],match[3],crypto.randomUUID(),authentication,gateway);
  },
};
