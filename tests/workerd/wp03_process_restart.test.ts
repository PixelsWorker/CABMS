import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { loadVerifiedMigrations } from '../../backend/db/migrate.ts';
import { renderG01TestAuthSql, G01_TEST_AUTH } from '../support/g01SyntheticFixtures.ts';

const scenarios = [
  ...(['before_delivery','before_dispatch','during_dispatch','after_acceptance','after_delivery'] as const).map(boundary=>({boundary,mode:'send' as const})),
  {boundary:'before_delivery' as const,mode:'resend' as const},
  {boundary:'during_dispatch' as const,mode:'resend' as const},
];
for (const {boundary,mode} of scenarios) test(`actual Worker restart preserves ${mode} claim at ${boundary}`, { timeout: 120000 }, async () => {
  const dir=mkdtempSync(join(tmpdir(),'cabms-wp03-process-'));
  const secret=randomUUID(); let providerCalls=0; let providerBody='';
  let reached!:()=>void; const providerEntered=new Promise<void>(r=>{reached=r});
  const provider=createServer((req,res)=>{
    let body=''; req.setEncoding('utf8'); req.on('data',chunk=>{body+=chunk});
    req.on('end',()=>{
      const path=req.url || '';
      if(path==='/send') { providerCalls++; providerBody=body; if(boundary==='during_dispatch'){reached();return} res.writeHead(200);res.end('{}');return; }
      if(path===`/${boundary}`){reached();return}
      res.writeHead(404);res.end();
    });
  });
  provider.listen(0,'127.0.0.1'); await once(provider,'listening');
  const providerPort=(provider.address() as {port:number}).port;
  const portProbe=createServer(); portProbe.listen(0,'127.0.0.1'); await once(portProbe,'listening');
  const port=(portProbe.address() as {port:number}).port; await new Promise<void>(r=>portProbe.close(()=>r()));
  const config=join(dir,'wrangler.json'); const persist=join(dir,'state');
  writeFileSync(config,JSON.stringify({name:`wp03-${randomUUID()}`,main:resolve('tests/support/wp03RestartWorker.ts'),compatibility_date:'2026-10-28',compatibility_flags:['nodejs_compat'],
    d1_databases:[{binding:'DB',database_name:'wp03-disposable',database_id:'wp03-process-test'}],vars:{ENVIRONMENT:'test',TEST_SECRET:secret,TEST_BOUNDARY:boundary,TEST_PROVIDER:`http://127.0.0.1:${providerPort}`}}));
  const seed=join(dir,'seed.sql');
  const sql=loadVerifiedMigrations().map(m=>m.bytes.toString('utf8')).join('\n')+'\n'+renderG01TestAuthSql()+`
    INSERT INTO compliance_operations VALUES('wp03-create','solarcell','${G01_TEST_AUTH.officeStaff.userId}','CREATE','JOB-WP03',0,'${'a'.repeat(64)}');
    INSERT INTO compliance_jobs(id,workspace_id,job_type_id,policy_id,title,operation_id,customer_name,site_address) VALUES('JOB-WP03','solarcell','jt-solar-service','pol-solar-service-v1','Fixture','wp03-create','Fixture','Fixture');
    INSERT INTO document_templates(id,workspace_id,code,name,template_type,status,current_revision_id,created_at,updated_at) VALUES('wp03-template','solarcell','WP03','Fixture','QUOTE_TERMS','ACTIVE',NULL,'2026','2026');
    INSERT INTO template_revisions(id,template_id,version,status,content,created_at,updated_at,approved_at) VALUES('wp03-revision','wp03-template','v1','PUBLISHED','Fixture terms','2026','2026','2026');
    UPDATE document_templates SET current_revision_id='wp03-revision' WHERE id='wp03-template';
    UPDATE workspace_provider_configs SET smtp_transport_mode='http_relay' WHERE workspace_id='solarcell';`;
  writeFileSync(seed,sql);
  const require=createRequire(import.meta.url); const cli=join(dirname(require.resolve('wrangler/package.json')),'bin','wrangler.js');
  execFileSync(process.execPath,[cli,'d1','execute','wp03-disposable','--local','--persist-to',persist,'--config',config,'--file',seed],{cwd:process.cwd(),timeout:60000,stdio:'pipe'});
  let worker:ChildProcess|undefined; let diagnostics='';
  const base=`http://127.0.0.1:${port}`;
  const call=(path:string,method='GET',body?:unknown,admin=false)=>fetch(base+path,{method,headers:{'X-Test-Secret':secret,...(admin?{'X-Test-Admin':secret}:{}),...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
  const start=async()=>{
    worker=spawn(process.execPath,[cli,'dev','--local','--persist-to',persist,'--config',config,'--port',String(port),'--ip','127.0.0.1'],{cwd:process.cwd(),windowsHide:true,detached:process.platform!=='win32',stdio:['ignore','pipe','pipe']});
    worker.stdout?.on('data',b=>{diagnostics+=String(b)}); worker.stderr?.on('data',b=>{diagnostics+=String(b)});
    for(let i=0;i<100;i++){if(worker.exitCode!==null)throw new Error(`Worker exited: ${diagnostics}`);try{if((await call('/health')).ok)return}catch{} await new Promise(r=>setTimeout(r,200));}
    throw new Error(`Worker did not start: ${diagnostics}`);
  };
  const stop=async()=>{
    if(!worker?.pid || worker.exitCode!==null)return;
    if(process.platform==='win32') execFileSync('taskkill',['/PID',String(worker.pid),'/T','/F'],{stdio:'ignore'});
    else process.kill(-worker.pid,'SIGKILL');
    if(worker.exitCode===null) await once(worker,'exit').catch(()=>undefined);
  };
  try {
    await start(); const firstPid=worker!.pid;
    const created=await (await call('/quotes','POST',{job_id:'JOB-WP03',title:'Restart',line_items:[{description:'Fixture',quantity:1,unit_price:10}]})).json() as {quotation:{id:string}};
    const id=created.quotation.id; const payload={recipient_email:'fixture@example.invalid',operation_id:'restart-operation'};
    let originalToken:string|undefined;
    if(mode==='resend') {
      const initial=await (await call(`/quotes/${id}/send`,'POST',{operation_id:'initial-operation'})).json() as {acceptance_token:string};
      originalToken=initial.acceptance_token; assert.ok(originalToken);
    }
    const pending=call(`/quotes/${id}/${mode}`,'POST',payload).catch(()=>undefined);
    await Promise.race([providerEntered,new Promise((_,reject)=>setTimeout(()=>reject(new Error('Provider was not reached')),20000))]);
    const token=providerBody.match(/qtok_[a-z0-9]+/)?.[0];
    if(boundary==='during_dispatch'||boundary==='after_acceptance'||boundary==='after_delivery') assert.ok(token);
    await stop(); await pending; await start(); assert.notEqual(worker!.pid,firstPid);
    const replay=await call(`/quotes/${id}/${mode}`,'POST',payload); assert.equal(replay.status,409);
    const state=await (await call('/state')).json() as {operations:Array<{operation_id:string;phase:string;request_id:string}>;deliveries:Array<{status:string;request_id:string;body_text:string}>;quotes:Array<{id:string;acceptance_status:string}>;events:Array<{event_type:string}>;reconciliations:Array<{operation_id:string;outcome:string;evidence_reference:string}>};
    const operation=state.operations.find(o=>o.operation_id==='restart-operation'); assert.ok(operation);
    assert.equal(providerCalls,boundary==='before_delivery'||boundary==='before_dispatch'?0:1); assert.equal(operation.phase,boundary==='before_delivery'?'CLAIMED':'DISPATCHING');
    if(boundary==='before_delivery') assert.equal(state.deliveries.length,0);
    else { assert.equal(state.deliveries[0].status,boundary==='after_delivery'?'SENT':'QUEUED'); assert.equal(state.deliveries[0].request_id,operation.request_id); if(token) assert.equal(state.deliveries[0].body_text.includes(token),false); }
    assert.equal(state.quotes.find(q=>q.id===id)?.acceptance_status,'SENT'); assert.ok(state.events.some(e=>e.event_type==='EMAIL_DISPATCH_CLAIM'));
    if(token) assert.equal((await call(`/public/${token}`)).status,200);
    if(originalToken) assert.equal((await call(`/public/${originalToken}`)).status,200);
    if(boundary==='before_delivery') {
      assert.equal((await call(`/quotes/${id}/reconcile-dispatch`,'POST',{operation_id:'restart-operation',outcome:'FAILED',evidence_reference:'verified-unstarted'},true)).status,200);
      const recovered=await (await call('/state')).json() as typeof state;
      assert.equal(recovered.operations.find(o=>o.operation_id==='restart-operation')?.phase,'FAILED');
      assert.equal(recovered.events.some(e=>e.event_type==='EMAIL_DISPATCH_CLAIM'),false);
      assert.equal(providerCalls,0, 'recovery does not send automatically');
    }
    if(boundary==='after_delivery') {
      assert.equal((await call(`/quotes/${id}/reconcile-dispatch`,'POST',{},true)).status,200);
      const resolved=await (await call('/state')).json() as typeof state;
      assert.equal(resolved.operations[0].phase,'SENT');
      assert.ok(resolved.events.some(e=>e.event_type==='EMAIL_DISPATCHED'));
      assert.equal(resolved.reconciliations[0].operation_id,'restart-operation');
      assert.equal(resolved.reconciliations[0].outcome,'SENT');
      assert.ok(resolved.reconciliations[0].evidence_reference.startsWith('delivery:'));
      assert.equal(resolved.events.some(e=>e.event_type==='EMAIL_DISPATCH_CLAIM'),false);
      assert.equal(providerCalls,1);
      assert.equal((await call(`/public/${token}`)).status,200);
    }
  } finally { await stop(); provider.closeAllConnections(); await new Promise<void>(r=>provider.close(()=>r())); }
});
