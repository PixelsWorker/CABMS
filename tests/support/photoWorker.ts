import worker from './worker.ts';

function withIdentityReadInterleave(env: Parameters<typeof worker.fetch>[1]) {
  const originalDb = env.DB as any;
  let changed = false;
  const wrapStatement = (statement: any, shouldChange: boolean): any => new Proxy(statement, {
    get(target, property) {
      if (property === 'bind') return (...values: unknown[]) => wrapStatement(target.bind(...values), shouldChange);
      if (property === 'first' && shouldChange) return async (...values: unknown[]) => {
        const result = await target.first(...values);
        if (!changed) {
          changed = true;
          await originalDb.prepare("UPDATE users SET display_name=? WHERE id=?")
            .bind('R03 identity changed after first resolution', 'test_g01_usr_technician').run();
        }
        return result;
      };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const DB = new Proxy(originalDb, {
    get(target, property) {
      if (property === 'prepare') return (sql: string) => wrapStatement(target.prepare(sql), /\bAS\s+(?:tech_name|technician_name)\b/i.test(sql));
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { ...env, DB };
}

export default {
  async fetch(request:Request,env:Parameters<typeof worker.fetch>[1]) {
    // Exercise the asset fallback locally, even without a built frontend.
    env={...env,ASSETS:{fetch:async()=>new Response('fixture asset fallback')}};
    const bucket=env.PRIVATE_EVIDENCE;
    if(env.ENVIRONMENT==='test' && request.headers.get('X-Test-Storage-Failure')==='put' && bucket){
      return worker.fetch(request,{...env,PRIVATE_EVIDENCE:{
        get:key=>bucket.get(key),delete:key=>bucket.delete(key),put:async()=>{throw Error('fixture storage unavailable');}
      }});
    }
    if(env.ENVIRONMENT==='test' && request.headers.get('X-Test-Identity-Interleave')==='after-first-name-read'){
      env=withIdentityReadInterleave(env);
    }
    const response=await worker.fetch(request,env);
    if(env.ENVIRONMENT==='test' && request.headers.get('X-Test-Response-Loss')==='after-commit' && response.ok){
      return new Response(null,{status:504});
    }
    return response;
  }
};
