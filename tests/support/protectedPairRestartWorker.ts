// Disposable Worker entry used only by the protected-admin persistent-D1 test.
export default {
  async fetch(request:Request,env:{DB:D1Database;TEST_SECRET:string}):Promise<Response>{
    if(request.headers.get('X-Test-Secret')!==env.TEST_SECRET) return new Response('Forbidden',{status:403});
    if(new URL(request.url).pathname==='/health') return new Response('ready');
    if(new URL(request.url).pathname!=='/state') return new Response('Not found',{status:404});
    const operations=await env.DB.prepare('SELECT operation_id,audit_reference,target_database_id,firebase_project_id FROM g01_protected_admin_pair_operations').all();
    const completions=await env.DB.prepare('SELECT operation_id,owner_authorization_reference,target_database_id,firebase_project_id FROM g01_protected_admin_pair_completions').all();
    const admins=await env.DB.prepare('SELECT slot,user_id,provider_subject_id,firebase_project_id FROM g01_protected_firebase_admins ORDER BY slot').all();
    return Response.json({operations:operations.results,completions:completions.results,admins:admins.results});
  },
};

interface D1Database {
  prepare(query:string):{all<T=unknown>():Promise<{results:T[]}>};
}
