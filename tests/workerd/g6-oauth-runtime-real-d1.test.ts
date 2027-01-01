import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { loadVerifiedMigrations } from '../../backend/db/migrate.ts';
import { createGoogleOAuthAdapters } from '../../backend/modules/integrations/googleOAuthAdapters.ts';
import { disconnectIntegrationConnection, prepareIntegrationReconnect } from '../../backend/modules/integrations/connectionManager.ts';
import { decryptCredential } from '../../backend/modules/integrations/credentialVault.ts';
import { handleIntegrations } from '../../backend/workers/routes/integrations.ts';
import { G01_TEST_AUTH, installG01TestAuthFixtures } from '../support/g01SyntheticFixtures.ts';
const { createTestHarness } = createRequire(import.meta.url)('wrangler');

test('real D1 local OAuth start, callback and refresh through synthetic Google transport and generated key', {timeout:120_000}, async t => {
 const dir=mkdtempSync(join(tmpdir(),'cabms-g6-oauth-real-d1-')); t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const migrationsDir=join(dir,'migrations'); mkdirSync(migrationsDir); for(const m of loadVerifiedMigrations()) writeFileSync(join(migrationsDir,m.name),m.bytes);
 const fixture=await import('../support/firebaseTokens.ts').then(m=>m.createFirebaseFixture()); const name=`g6-oauth-${randomUUID()}`; const config=join(dir,'wrangler.json');
 writeFileSync(config,JSON.stringify({name,main:resolve('tests/support/worker.ts'),compatibility_date:'2026-10-28',compatibility_flags:['nodejs_compat'],d1_databases:[{binding:'DB',database_name:'g6-oauth-disposable',database_id:randomUUID(),migrations_dir:migrationsDir}],vars:{ENVIRONMENT:'test',TEST_PUBLIC_JWKS:JSON.stringify(fixture.jwks()),TEST_RUN_ID:randomUUID(),TEST_SETUP_SECRET:randomUUID()}}));
 const harness=createTestHarness({workers:[{configPath:config}]});
 try { await harness.listen(); const worker=harness.getWorker(name); await worker.applyD1Migrations('DB'); const db=(await worker.getEnv()).DB; await installG01TestAuthFixtures(db);
 const admin=G01_TEST_AUTH.superAdmin, auth={authenticateRequest:async()=>({userId:admin.userId,providerSubjectId:admin.uid})} as any;
 const env={DB:db,ENVIRONMENT:'test'} as any; const key=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
 const scopes='openid https://www.googleapis.com/auth/gmail.send'; let calls=0; let omitRefresh=false;
 const transport:typeof fetch=async input=>{calls++;const url=String(input);if(url==='https://oauth2.googleapis.com/token')return Response.json({access_token:`synthetic-access-${calls}`,...(omitRefresh?{}:{refresh_token:`synthetic-refresh-${calls}`}),scope:scopes});if(url==='https://openidconnect.googleapis.com/v1/userinfo')return Response.json({sub:'synthetic-subject'});throw new Error('unexpected transport');};
 const adapters=createGoogleOAuthAdapters({ENVIRONMENT:'test',GOOGLE_OAUTH_CLIENT_ID:'synthetic-client',GOOGLE_OAUTH_CLIENT_SECRET:'synthetic-secret',GOOGLE_OAUTH_REDIRECT_URI_ALLOWLIST:'https://cabms.invalid/callback',GOOGLE_GMAIL_OAUTH_REDIRECT_URI:'https://cabms.invalid/callback'} as any,transport);
 const runtime={activeKeyId:'test-key',resolveKey:async (id:string)=>id==='test-key'?key:null,oauthAdapters:adapters};
 await db.prepare(`INSERT INTO integration_connections(connection_id,provider,state,revision,created_at_ms,updated_at_ms,authorized_workspace_id,authorized_by_user_id,updated_by_user_id) VALUES('mail-local','gmail','REAUTH_REQUIRED',1,1,1,'solarcell',?,?)`).bind(admin.userId,admin.userId).run();
 const req=(op:string[],body?:unknown,rt:any=runtime)=>handleIntegrations(new Request('https://local.invalid/',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body??{})}),env,'solarcell',op,'req',auth,rt);
 assert.equal((await req(['oauth','gmail','start'],{connection_id:'mail-local'},{oauthAdapters:adapters})).status,503); assert.equal(calls,0,'missing key must fail closed before any provider operation');
 const start=await req(['oauth','gmail','start'],{connection_id:'mail-local'}); assert.equal(start.status,201,await start.clone().text()); const url=new URL((await start.json() as {authorization_url:string}).authorization_url); const state=url.searchParams.get('state'); assert.ok(state); assert.equal(calls,0);
 const callback=await req(['oauth','gmail','callback'],{state,code:'synthetic-code'}); assert.equal(callback.status,200,await callback.clone().text()); assert.equal(calls,2); const replay=await req(['oauth','gmail','callback'],{state,code:'synthetic-code'}); assert.equal(replay.status,403); assert.equal(calls,2,'replayed callback must not reach provider transport');
 const saved=await db.prepare("SELECT envelope,key_id,revision FROM integration_credentials WHERE connection_id='mail-local' AND purpose='oauth-token'").first() as {envelope:string;key_id:string;revision:number}; assert.equal(saved.key_id,'test-key'); assert.ok(!saved.envelope.includes('synthetic-refresh')); const plain=JSON.parse(await decryptCredential(saved.envelope,key,'test-key',{environment:'test',provider:'gmail',connectionId:'mail-local',purpose:'oauth-token',version:1})); assert.equal(plain.refresh_token,'synthetic-refresh-1');
 const refresh=await req(['connections','mail-local','refresh']); assert.equal(refresh.status,200,await refresh.clone().text()); assert.equal(calls,4); const rotated=await db.prepare("SELECT revision FROM integration_credentials WHERE connection_id='mail-local' AND purpose='oauth-token'").first() as {revision:number}; assert.equal(rotated.revision,saved.revision+1);
 const claim=await db.prepare("SELECT count(*) AS n FROM integration_provider_operation_claims WHERE connection_id='mail-local'").first() as {n:number}; assert.equal(claim.n,0,'successful refresh releases claim');
 omitRefresh=true; const second=await req(['connections','mail-local','refresh']); assert.equal(second.status,200,await second.clone().text());
 const final=await db.prepare("SELECT envelope,revision FROM integration_credentials WHERE connection_id='mail-local' AND purpose='oauth-token'").first() as {envelope:string;revision:number};
 const finalToken=JSON.parse(await decryptCredential(final.envelope,key,'test-key',{environment:'test',provider:'gmail',connectionId:'mail-local',purpose:'oauth-token',version:1}));
 assert.equal(finalToken.refresh_token,'synthetic-refresh-3','missing replacement refresh token retains current credential'); assert.equal(final.revision,rotated.revision+1);
 const adminInput={connectionId:'mail-local',workspaceId:'solarcell',actorUserId:admin.userId,actorSubjectId:admin.uid,nowMs:Date.now()};
 assert.equal(await disconnectIntegrationConnection(db,adminInput),true,'disconnect must report success on trigger-audited D1');
 assert.equal(await prepareIntegrationReconnect(db,{...adminInput,keyId:'retired',retiredEnvelope:'retired-envelope',requestId:'synthetic-retire'}),true,'reconnect retirement must report success');
 const retired=await db.prepare("SELECT state,provider_account_id FROM integration_connections WHERE connection_id='mail-local'").first() as {state:string;provider_account_id:string|null}; assert.equal(retired.state,'REAUTH_REQUIRED'); assert.equal(retired.provider_account_id,null);
 const retiredCred=await db.prepare("SELECT envelope FROM integration_credentials WHERE connection_id='mail-local'").first() as {envelope:string}; assert.equal(retiredCred.envelope,'retired-envelope');
 const reconnectStart=await req(['oauth','gmail','start'],{connection_id:'mail-local'}); assert.equal(reconnectStart.status,201,await reconnectStart.clone().text());
 const reconnectState=new URL((await reconnectStart.json() as {authorization_url:string}).authorization_url).searchParams.get('state'); omitRefresh=false;
 const reconnectCallback=await req(['oauth','gmail','callback'],{state:reconnectState,code:'fresh-consent'}); assert.equal(reconnectCallback.status,200,await reconnectCallback.clone().text());
 const beforeFailedRefresh=await db.prepare("SELECT envelope,revision FROM integration_credentials WHERE connection_id='mail-local' AND purpose='oauth-token'").first() as {envelope:string;revision:number};
 let injectRefresh=true; let injectedBatchError=''; const refreshFaultDb={prepare:db.prepare.bind(db),batch:async(stmts:any[])=>{ if(injectRefresh && stmts.length===3) {injectRefresh=false; try { return await db.batch([stmts[0],db.prepare("UPDATE integration_connections SET provider_account_id='different-subject' WHERE connection_id='mail-local'"),db.prepare("SELECT CASE WHEN EXISTS(SELECT 1 FROM integration_connections WHERE connection_id='mail-local' AND provider_account_id='different-subject') THEN 1 ELSE json_extract('injection-not-applied','$') END AS injection_applied"),stmts[1],stmts[2]]); } catch(error) {injectedBatchError=String(error); throw error;} } return db.batch(stmts); }};
 const failedRefresh=await handleIntegrations(new Request('https://local.invalid/',{method:'POST'}),{...env,DB:refreshFaultDb} as any,'solarcell',['connections','mail-local','refresh'],'refresh-fault',auth,runtime);
 assert.equal(injectRefresh,false,'fault-injection batch was executed'); assert.match(injectedBatchError,/CHECK constraint failed.*event_type/i,'the in-batch mutation verification must pass before the completion sentinel rejects activation'); assert.equal(failedRefresh.status,409,await failedRefresh.clone().text()); assert.equal((await failedRefresh.json() as {code:string}).code,'OAUTH_REFRESH_CONFLICT');
 const afterFailedRefresh=await db.prepare("SELECT envelope,revision FROM integration_credentials WHERE connection_id='mail-local' AND purpose='oauth-token'").first() as {envelope:string;revision:number}; assert.deepEqual(afterFailedRefresh,beforeFailedRefresh,'failed activation must roll back credential rotation');
 const refreshAccount=await db.prepare("SELECT provider_account_id FROM integration_connections WHERE connection_id='mail-local'").first() as {provider_account_id:string}; assert.equal(refreshAccount.provider_account_id,'synthetic-subject','injected mutation rolled back');

 await db.prepare(`INSERT INTO integration_connections(connection_id,provider,state,revision,created_at_ms,updated_at_ms,authorized_workspace_id,authorized_by_user_id,updated_by_user_id) VALUES('mail-no-refresh','gmail','REAUTH_REQUIRED',1,1,1,'solarcell',?,?)`).bind(admin.userId,admin.userId).run();
 omitRefresh=true; const absentStart=await req(['oauth','gmail','start'],{connection_id:'mail-no-refresh'}); assert.equal(absentStart.status,201);
 const absentState=new URL((await absentStart.json() as {authorization_url:string}).authorization_url).searchParams.get('state');
 const absentCallback=await req(['oauth','gmail','callback'],{state:absentState,code:'no-refresh'}); assert.equal(absentCallback.status,403); assert.equal((await absentCallback.json() as {code:string}).code,'OAUTH_REFRESH_TOKEN_REQUIRED');
 const absentConnection=await db.prepare("SELECT state FROM integration_connections WHERE connection_id='mail-no-refresh'").first() as {state:string}; assert.equal(absentConnection.state,'REAUTH_REQUIRED');
 assert.equal(await db.prepare("SELECT envelope FROM integration_credentials WHERE connection_id='mail-no-refresh'").first(),null,'no credential persisted without refresh token');
 await db.prepare(`INSERT INTO integration_connections(connection_id,provider,state,revision,created_at_ms,updated_at_ms,authorized_workspace_id,authorized_by_user_id,updated_by_user_id) VALUES('mail-atomic','gmail','REAUTH_REQUIRED',1,1,1,'solarcell',?,?)`).bind(admin.userId,admin.userId).run();
 omitRefresh=false; const atomicStart=await req(['oauth','gmail','start'],{connection_id:'mail-atomic'}); assert.equal(atomicStart.status,201);
 const atomicState=new URL((await atomicStart.json() as {authorization_url:string}).authorization_url).searchParams.get('state');
 const injectedDb={prepare:db.prepare.bind(db),batch:(stmts:any[])=>db.batch(stmts.length===3?[stmts[0],stmts[1],db.prepare("UPDATE integration_connections SET revision=revision+1 WHERE connection_id='mail-atomic'"),stmts[2]]:stmts)};
 const atomicResponse=await handleIntegrations(new Request('https://local.invalid/',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({state:atomicState,code:'atomic-test'})}),{...env,DB:injectedDb} as any,'solarcell',['oauth','gmail','callback'],'atomic-req',auth,runtime);
 assert.equal(atomicResponse.status,409,await atomicResponse.clone().text()); assert.equal((await atomicResponse.json() as {code:string}).code,'OAUTH_COMPLETION_UNCERTAIN');
 assert.equal(await db.prepare("SELECT envelope FROM integration_credentials WHERE connection_id='mail-atomic'").first(),null,'failed finishing assertion rolls back credential write');
 const atomicConnection=await db.prepare("SELECT provider_account_id,state FROM integration_connections WHERE connection_id='mail-atomic'").first() as {provider_account_id:string|null;state:string}; assert.equal(atomicConnection.provider_account_id,null); assert.notEqual(atomicConnection.state,'ACTIVE');




 } finally {await harness.close();}
});
