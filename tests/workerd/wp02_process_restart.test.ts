import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn,execFileSync,type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync,writeFileSync } from 'node:fs';
import { join,resolve,dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { loadVerifiedMigrations } from '../../backend/db/migrate.ts';
import { renderG01TestAuthSql,G01_TEST_AUTH } from '../support/g01SyntheticFixtures.ts';
import { createFirebaseFixture } from '../support/firebaseTokens.ts';

test('customer pending claim and authorized investigation survive an actual Worker restart',{timeout:120000},async()=>{
  const dir=mkdtempSync(join(tmpdir(),'cabms-wp02-process-')); const secret=randomUUID();
  let calls=0; let entered!:()=>void; const started=new Promise<void>(r=>{entered=r});
  const provider=createServer((req,res)=>{req.resume();req.on('end',()=>{calls++;entered(); /* Hold the synthetic request until termination. */});});
  provider.listen(0,'127.0.0.1');await once(provider,'listening');const providerPort=(provider.address() as {port:number}).port;
  const probe=createServer();probe.listen(0,'127.0.0.1');await once(probe,'listening');const port=(probe.address() as {port:number}).port;await new Promise<void>(r=>probe.close(()=>r()));
  const fixture=await createFirebaseFixture(); const staff=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email); const admin=await fixture.token(G01_TEST_AUTH.ownerAdmin.uid,G01_TEST_AUTH.ownerAdmin.email);
  const config=join(dir,'wrangler.json'),persist=join(dir,'state'),seed=join(dir,'seed.sql');
  writeFileSync(config,JSON.stringify({name:`wp02-process-${randomUUID()}`,main:resolve('tests/support/wp02RestartWorker.ts'),compatibility_date:'2026-10-28',compatibility_flags:['nodejs_compat'],
    d1_databases:[{binding:'DB',database_name:'wp02-disposable',database_id:'wp02-process-test'}],
    vars:{ENVIRONMENT:'test',FIREBASE_PROJECT_ID:'cabms-test',TEST_SECRET:secret,TEST_JWKS:JSON.stringify(fixture.jwks()),TEST_PROVIDER:`http://127.0.0.1:${providerPort}`}}));
  writeFileSync(seed,loadVerifiedMigrations().map(m=>m.bytes.toString('utf8')).join('\n')+'\n'+renderG01TestAuthSql());
  const require=createRequire(import.meta.url),cli=join(dirname(require.resolve('wrangler/package.json')),'bin','wrangler.js');
  execFileSync(process.execPath,[cli,'d1','execute','wp02-disposable','--local','--persist-to',persist,'--config',config,'--file',seed],{cwd:process.cwd(),timeout:60000,stdio:'pipe'});
  let worker:ChildProcess|undefined,diagnostics=''; const base=`http://127.0.0.1:${port}`;
  const call=(path:string,token:string,method='GET',body?:unknown,headers:Record<string,string>={})=>fetch(base+path,{method,headers:{'X-Test-Secret':secret,Authorization:`Bearer ${token}`,...(body?{'Content-Type':'application/json'}:{}),...headers},...(body?{body:JSON.stringify(body)}:{})});
  const start=async()=>{
    worker=spawn(process.execPath,[cli,'dev','--local','--persist-to',persist,'--config',config,'--port',String(port),'--ip','127.0.0.1'],{cwd:process.cwd(),windowsHide:true,stdio:['ignore','pipe','pipe']});
    worker.stdout?.on('data',b=>{diagnostics+=String(b)});worker.stderr?.on('data',b=>{diagnostics+=String(b)});
    for(let i=0;i<100;i++){if(worker.exitCode!==null)throw new Error(`Worker exited: ${diagnostics}`);try{if((await call('/health',staff)).ok)return}catch{}await new Promise(r=>setTimeout(r,200));}
    throw new Error(`Worker did not start: ${diagnostics}`);
  };
  const stop=async()=>{if(!worker?.pid || worker.exitCode!==null)return;if(process.platform==='win32')execFileSync('taskkill',['/PID',String(worker.pid),'/T','/F'],{stdio:'ignore'});else worker.kill('SIGKILL');if(worker.exitCode===null)await once(worker,'exit').catch(()=>undefined)};
  try {
    await start();const pid=worker!.pid;const collection='/api/v1/workspaces/solarcell/customers';
    const created=await call(collection,staff,'POST',{name:'Process fixture',email:'process-fixture@example.invalid',brand_affiliations:['solarcell'],simulated_outcome:'FAILURE'});
    assert.equal(created.status,201);const id=((await created.json()) as {customer:{id:string}}).customer.id;
    const path=`${collection}/${id}`;const pending=call(`${path}/retry-sync`,staff,'POST',{simulated_outcome:'SUCCESS'},{'Idempotency-Key':'process-retry'}).catch(()=>undefined);
    await Promise.race([started,new Promise((_,reject)=>setTimeout(()=>reject(new Error('Synthetic gateway was not reached')),20000))]);
    await stop();await pending;await start();assert.notEqual(worker!.pid,pid);
    const detail=await call(path,staff);assert.equal(detail.status,200);assert.equal(((await detail.json()) as {customer:{sync_status:string}}).customer.sync_status,'PENDING');
    assert.equal((await call(`${path}/retry-sync`,staff,'POST',{simulated_outcome:'SUCCESS'},{'Idempotency-Key':'process-retry'})).status,409);assert.equal(calls,1);
    assert.equal((await call(`${path}/investigations`,staff)).status,403);
    const inspection=await call(`${path}/investigations`,admin);assert.equal(inspection.status,200);
    const data=await inspection.json() as {operations:Array<{id:string;operation:string;outcome:string}>};
    const retryLog=data.operations.find(op=>op.operation==='RETRY_SYNC');assert.ok(retryLog);assert.equal(retryLog.outcome,'UNCERTAIN');
    assert.equal((await call(`${path}/investigations`,admin,'POST',{sync_log_id:retryLog.id,evidence_reference:'CASE-PROCESS-1'})).status,201);
    const history=await (await call(`${path}/investigations`,admin)).json() as {investigations:Array<{outcome:string;evidence_reference:string}>};
    assert.ok(history.investigations.some(row=>row.outcome==='UNRESOLVED'&&row.evidence_reference==='CASE-PROCESS-1'));
    assert.equal(((await (await call(path,staff)).json()) as {customer:{sync_status:string}}).customer.sync_status,'PENDING');
    assert.equal((await call(`${path}/retry-sync`,staff,'POST',{simulated_outcome:'SUCCESS'})).status,409);assert.equal(calls,1);
  } finally {await stop();provider.closeAllConnections();await new Promise<void>(r=>provider.close(()=>r()));}
});
