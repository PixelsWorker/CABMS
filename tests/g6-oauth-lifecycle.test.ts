import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createLocalD1Database } from '../backend/db/d1.ts';
import { disconnectIntegrationConnection, getIntegrationConnectionStatus, listIntegrationConnections, prepareIntegrationReconnect } from '../backend/modules/integrations/connectionManager.ts';
import { decryptCredential, encryptCredential } from '../backend/modules/integrations/credentialVault.ts';
import { handleIntegrations, type OAuthAdapter } from '../backend/workers/routes/integrations.ts';
import { createWorker } from '../backend/index.ts';
import { createGoogleOAuthAdapters, createProductionIntegrationRuntime } from '../backend/modules/integrations/googleOAuthAdapters.ts';

const migration=readFileSync(fileURLToPath(new URL('../migrations/0053_provider_secret_envelopes.sql',import.meta.url)),'utf8');

describe('G6 local OAuth lifecycle state',()=>{
  it('builds separate fail-closed Google adapters from explicit settings without provider requests',async()=>{
    let transportCalls=0;
    const adapters=createGoogleOAuthAdapters({ENVIRONMENT:'test',GOOGLE_OAUTH_CLIENT_ID:'synthetic-client',GOOGLE_OAUTH_CLIENT_SECRET:'synthetic-secret',
      GOOGLE_OAUTH_REDIRECT_URI_ALLOWLIST:'https://cabms.invalid/calendar/callback,https://cabms.invalid/gmail/callback',
      GOOGLE_CALENDAR_OAUTH_REDIRECT_URI:'https://cabms.invalid/calendar/callback',GOOGLE_GMAIL_OAUTH_REDIRECT_URI:'https://cabms.invalid/gmail/callback',
      GOOGLE_CALENDAR_OAUTH_SCOPE:'https://www.googleapis.com/auth/calendar.events.owned'} as any,async()=>{transportCalls++;throw new Error('transport must not run during URL generation');});
    assert.deepEqual(Object.keys(adapters).sort(),['gmail','google_calendar']);
    assert.deepEqual(adapters.google_calendar?.requiredScopes,['openid','https://www.googleapis.com/auth/calendar.events.owned']);
    assert.deepEqual(adapters.gmail?.requiredScopes,['openid','https://www.googleapis.com/auth/gmail.send']);
    const url=new URL(await adapters.gmail!.authorizationUrl({state:'synthetic-state',codeChallenge:'synthetic-challenge',redirectUri:'https://cabms.invalid/gmail/callback',scopes:adapters.gmail!.requiredScopes}));
    assert.equal(url.origin,'https://accounts.google.com');
    assert.equal(url.searchParams.get('redirect_uri'),'https://cabms.invalid/gmail/callback');
    assert.equal(url.searchParams.get('scope'),'openid https://www.googleapis.com/auth/gmail.send');
    assert.equal(transportCalls,0);
    const runtime=createProductionIntegrationRuntime({ENVIRONMENT:'test',GOOGLE_OAUTH_CLIENT_ID:'synthetic-client',GOOGLE_OAUTH_CLIENT_SECRET:'synthetic-secret'} as any);
    assert.equal(runtime.activeKeyId,undefined,'adapter wiring does not invent or resolve a vault key');
    assert.deepEqual(runtime.oauthAdapters,{} ,'unset callback configuration keeps providers unavailable');
  });

  it('reports only non-secret status and gates disconnect/reconnect on current authority',async()=>{
    const db=createLocalD1Database();
    await db.exec(`CREATE TABLE workspaces(id TEXT PRIMARY KEY); CREATE TABLE users(id TEXT PRIMARY KEY,disabled INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE workspace_memberships(workspace_id TEXT,user_id TEXT,role TEXT,membership_status TEXT);
      CREATE TABLE user_identity_mappings(user_id TEXT,provider_id TEXT,provider_subject_id TEXT,firebase_project_id TEXT);
      CREATE TABLE g01_environment_identity(singleton INTEGER,firebase_project_id TEXT);
      CREATE TABLE privileged_identity_approvals(user_id TEXT,workspace_id TEXT,role TEXT,provider_id TEXT,provider_subject_id TEXT,revoked_at TEXT);
      CREATE TABLE g01_protected_firebase_admins(user_id TEXT,provider_id TEXT,provider_subject_id TEXT,generation INTEGER,operation_id TEXT,firebase_project_id TEXT);
      CREATE TABLE g01_protected_admin_pair_completions(generation INTEGER,operation_id TEXT,firebase_project_id TEXT);`);
    await db.exec(migration);
    await db.exec(`INSERT INTO users(id) VALUES('admin'); INSERT INTO workspaces VALUES('workspace-a'),('workspace-b');
      INSERT INTO g01_environment_identity VALUES(1,'project'); INSERT INTO user_identity_mappings VALUES('admin','firebase','subject','project');
      INSERT INTO workspace_memberships VALUES('workspace-a','admin','super_admin','ACTIVE'),('workspace-b','admin','super_admin','ACTIVE');
      INSERT INTO privileged_identity_approvals VALUES('admin','workspace-a','super_admin','firebase','subject',NULL),('admin','workspace-b','super_admin','firebase','subject',NULL);
      INSERT INTO g01_protected_firebase_admins VALUES('admin','firebase','subject',1,'op','project'); INSERT INTO g01_protected_admin_pair_completions VALUES(1,'op','project');
      INSERT INTO integration_connections(connection_id,provider,state,revision,created_at_ms,updated_at_ms,authorized_workspace_id,authorized_by_user_id,updated_by_user_id)
        VALUES('cal','google_calendar','ACTIVE',2,1,1,'workspace-a','admin','admin'),('mail','gmail','ACTIVE',2,1,1,'workspace-a','admin','admin');`);
    assert.equal((await getIntegrationConnectionStatus(db,'cal','workspace-b')),null,'connection details require the connection-owning workspace');
    const status=await getIntegrationConnectionStatus(db,'cal','workspace-a');
    assert.equal(status?.provider,'google_calendar'); assert.equal(status?.state,'ACTIVE');
    assert.equal(Object.hasOwn(status??{},'provider_account_id'),false);
    assert.equal(await disconnectIntegrationConnection(db,{connectionId:'cal',workspaceId:'workspace-a',actorUserId:'admin',actorSubjectId:'subject',nowMs:10}),true);
    assert.equal((await getIntegrationConnectionStatus(db,'cal','workspace-a'))?.state,'DISCONNECTED');
    assert.equal(await prepareIntegrationReconnect(db,{connectionId:'cal',workspaceId:'workspace-a',actorUserId:'admin',actorSubjectId:'subject',nowMs:11,requestId:'reconnect-test'}),true);
    assert.equal((await getIntegrationConnectionStatus(db,'cal','workspace-a'))?.state,'REAUTH_REQUIRED');
    const stateEvents=await db.prepare(`SELECT from_state,to_state FROM integration_connection_state_events WHERE connection_id='cal' ORDER BY occurred_at_ms,event_id`).all<{from_state:string;to_state:string}>();
    assert.deepEqual(stateEvents.results.map(event=>[event.from_state,event.to_state]),[['ACTIVE','DISCONNECTED'],['DISCONNECTED','REAUTH_REQUIRED']]);
    assert.equal((await getIntegrationConnectionStatus(db,'mail','workspace-a'))?.state,'ACTIVE','provider state is isolated per connection');
    // Simulate worker death immediately after the durable claim: there is no
    // UNCERTAIN event, and the provider's remote outcome is unknowable.
    await db.prepare(`INSERT INTO integration_provider_operation_claims(connection_id,operation_id,operation_type,workspace_id,actor_user_id,actor_subject_id,connection_revision,claimed_at_ms)
      VALUES('mail','crashed-exchange','OAUTH_EXCHANGE','workspace-a','admin','subject',2,20)`).run();
    assert.equal((await db.prepare(`SELECT COUNT(*) AS count FROM integration_provider_operation_events WHERE operation_id='crashed-exchange' AND event_type='UNCERTAIN'`).first<{count:number}>())?.count,0);
    const auth={authenticateRequest:async()=>({userId:'admin',providerSubjectId:'subject'})};
    const statusResponse=await handleIntegrations(new Request('https://local.invalid/status'),{DB:db,ENVIRONMENT:'test'} as any,
      'workspace-a',['connections','mail','status'],'req-status',auth as any,{});
    const statusBody=await statusResponse.json() as Record<string,unknown>;
    assert.deepEqual([statusBody.provider_operation_status,statusBody.provider_operation_id,statusBody.provider_operation_claimed_at_ms],['IN_FLIGHT_OR_UNCERTAIN','crashed-exchange',20]);
    assert.equal(Object.hasOwn(statusBody,'provider_account_id'),false);
    const listed=await listIntegrationConnections(db,{workspaceId:'workspace-a',actorUserId:'admin',actorSubjectId:'subject'});
    const observed=listed.find(item=>item.connection_id==='mail');
    assert.equal(observed?.provider_operation_status,'IN_FLIGHT_OR_UNCERTAIN');
    assert.deepEqual([observed?.provider_operation_id,observed?.provider_operation_claimed_at_ms],['crashed-exchange',20]);
    const recover=(acknowledged:boolean,operationId=observed!.provider_operation_id,claimedAtMs=observed!.provider_operation_claimed_at_ms)=>handleIntegrations(new Request('https://local.invalid/recover',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({provider_may_still_be_processing:acknowledged,operation_id:operationId,claimed_at_ms:claimedAtMs})}),
      {DB:db,ENVIRONMENT:'test'} as any,'workspace-a',['connections','mail','recover'],'req-recovery',auth as any,{});
    assert.equal((await recover(false)).status,422,'missing risk acknowledgement is rejected');
    await db.exec(`UPDATE workspace_memberships SET membership_status='REVOKED' WHERE workspace_id='workspace-a' AND user_id='admin'`);
    assert.equal((await recover(true)).status,403,'revoked authority cannot retire the claim');
    assert.equal((await db.prepare(`SELECT COUNT(*) AS count FROM integration_provider_operation_claims WHERE operation_id='crashed-exchange'`).first<{count:number}>())?.count,1);
    await db.exec(`UPDATE workspace_memberships SET membership_status='ACTIVE' WHERE workspace_id='workspace-a' AND user_id='admin'`);
    const recovered=await recover(true);assert.equal(recovered.status,200);
    const recoveryBody=await recovered.json() as {connection_id:string;recovery_acknowledgement:{event_id:string;operation_id:string;claimed_at_ms:number;outcome:string};provider_may_still_be_processing:boolean;state?:string;provider_operation_status?:string};
    assert.equal(recoveryBody.connection_id,'mail');
    assert.match(recoveryBody.recovery_acknowledgement.event_id,/^[0-9a-f-]{36}$/i);
    assert.deepEqual([recoveryBody.recovery_acknowledgement.operation_id,recoveryBody.recovery_acknowledgement.claimed_at_ms,recoveryBody.recovery_acknowledgement.outcome],['crashed-exchange',20,'ACKNOWLEDGED']);
    assert.equal(recoveryBody.provider_may_still_be_processing,true);
    assert.equal(Object.hasOwn(recoveryBody,'state'),false,'acknowledgement is historical, not a current connection snapshot');
    assert.equal(Object.hasOwn(recoveryBody,'provider_operation_status'),false,'current operation status must be reloaded separately');
    assert.equal((await db.prepare(`SELECT COUNT(*) AS count FROM integration_provider_operation_claims WHERE operation_id='crashed-exchange'`).first<{count:number}>())?.count,0);
    assert.equal((await db.prepare(`SELECT COUNT(*) AS count FROM integration_provider_operation_events WHERE operation_id='crashed-exchange' AND event_type='RECOVERY_ACKNOWLEDGED' AND actor_user_id='admin'`).first<{count:number}>())?.count,1);
    assert.equal((await getIntegrationConnectionStatus(db,'mail','workspace-a'))?.state,'REAUTH_REQUIRED');
    // A delayed acknowledgement for A cannot retire a later claim B.
    await db.prepare(`INSERT INTO integration_provider_operation_claims(connection_id,operation_id,operation_type,workspace_id,actor_user_id,actor_subject_id,connection_revision,claimed_at_ms)
      VALUES('mail','operation-B','OAUTH_EXCHANGE','workspace-a','admin','subject',3,30)`).run();
    assert.equal((await recover(true)).status,409,'stale generation A cannot acknowledge current generation B');
    assert.equal((await db.prepare(`SELECT operation_id,claimed_at_ms FROM integration_provider_operation_claims WHERE connection_id='mail'`).first<{operation_id:string;claimed_at_ms:number}>())?.operation_id,'operation-B');
    assert.equal((await db.prepare(`SELECT COUNT(*) AS count FROM integration_provider_operation_events WHERE operation_id='operation-B' AND event_type='RECOVERY_ACKNOWLEDGED'`).first<{count:number}>())?.count,0);
    assert.equal((await db.prepare(`SELECT COUNT(*) AS count FROM integration_provider_operation_events WHERE operation_id='crashed-exchange' AND event_type='RECOVERY_ACKNOWLEDGED'`).first<{count:number}>())?.count,1);
    await db.prepare(`INSERT INTO integration_connections(connection_id,provider,state,revision,created_at_ms,updated_at_ms,authorized_workspace_id,authorized_by_user_id,updated_by_user_id)
      VALUES('guarded','gmail','REAUTH_REQUIRED',2,1,1,'workspace-a','admin','admin')`).run();
    await db.prepare(`INSERT INTO integration_provider_operation_claims(connection_id,operation_id,operation_type,workspace_id,actor_user_id,actor_subject_id,connection_revision,claimed_at_ms)
      VALUES('guarded','uncertain-A','OAUTH_EXCHANGE','workspace-a','admin','subject',2,40)`).run();
    await db.prepare(`INSERT INTO integration_provider_operation_events(event_id,connection_id,operation_id,operation_type,event_type,workspace_id,actor_user_id,occurred_at_ms)
      VALUES('uncertain-event','guarded','uncertain-A','OAUTH_EXCHANGE','UNCERTAIN','workspace-a','admin',41)`).run();
    await db.prepare(`INSERT INTO integration_oauth_sessions(session_id,workspace_id,connection_id,provider,actor_user_id,state_digest,config_digest,simulated,pkce_verifier_envelope,expires_at_ms,created_at_ms,connection_revision)
      VALUES('new-session','workspace-a','guarded','gmail','admin','state-digest','config',0,'opaque-envelope',900,50,2)`).run();
    await assert.rejects(db.prepare(`UPDATE integration_oauth_sessions SET claimed_at_ms=51 WHERE session_id='new-session'`).run(),/UNIQUE constraint failed/);
    assert.equal((await db.prepare(`SELECT operation_id FROM integration_provider_operation_claims WHERE connection_id='guarded'`).first<{operation_id:string}>())?.operation_id,'uncertain-A','a later session cannot implicitly remove uncertain claim A');
    assert.match(migration,/integration_oauth_session_claim_operation[\s\S]*?BEGIN\s+INSERT INTO integration_provider_operation_claims/,'new OAuth sessions must not silently delete uncertain claims');
    assert.doesNotMatch(migration,/DELETE FROM integration_provider_operation_claims WHERE connection_id=NEW\.connection_id AND EXISTS\s*\([\s\S]*?event_type='UNCERTAIN'/,'uncertain claim cleanup requires explicit acknowledgement');
    // Exercise the callback boundary with a synthetic adapter that fails
    // ambiguously after its durable claim. It must not create credentials or
    // permit retry until an exact-generation recovery acknowledgement.
    await db.prepare(`INSERT INTO integration_connections(connection_id,provider,state,revision,created_at_ms,updated_at_ms,authorized_workspace_id,authorized_by_user_id,updated_by_user_id)
      VALUES('ambiguous-callback','gmail','REAUTH_REQUIRED',1,1,1,'workspace-a','admin','admin')`).run();
    const oauthKey=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
    const callbackState='synthetic-state-for-timeout';
    const stateDigest=Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(callbackState))).toString('base64url');
    const pkceEnvelope=await encryptCredential('synthetic-verifier',oauthKey,'test-key',{environment:'test',provider:'gmail',connectionId:'ambiguous-callback:ambiguous-session',purpose:'oauth-pkce',version:1});
    await db.prepare(`INSERT INTO integration_oauth_sessions(session_id,workspace_id,connection_id,provider,actor_user_id,state_digest,config_digest,simulated,pkce_verifier_envelope,expires_at_ms,created_at_ms,connection_revision)
      VALUES('ambiguous-session','workspace-a','ambiguous-callback','gmail','admin',?,'timeout-adapter',0,?,?,?,1)`)
      .bind(stateDigest,pkceEnvelope,Date.now()+60_000,Date.now()).run();
    let exchangeCalls=0;
    const timeoutAdapter:OAuthAdapter={provider:'gmail',redirectUri:'https://local.invalid/callback',requiredScopes:['scope-one'],configDigest:'timeout-adapter',simulated:false,
      authorizationUrl:async()=>{throw new Error('unused');},exchange:async()=>{exchangeCalls++;throw new Error('synthetic ambiguous timeout');}};
    const workerEnv={DB:db,ENVIRONMENT:'test'} as any;
    const worker=createWorker(auth as any,Date.now,undefined,undefined,undefined,
      {activeKeyId:'test-key',resolveKey:async()=>oauthKey,oauthAdapters:{gmail:timeoutAdapter}});
    const callback=()=>worker.fetch(new Request('https://local.invalid/api/v1/workspaces/workspace-a/integrations/oauth/gmail/callback',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({state:callbackState,code:'synthetic-one-use-code'})}),workerEnv);
    const unconfigured=createWorker(auth as any);
    const unavailable=await unconfigured.fetch(new Request('https://local.invalid/api/v1/workspaces/workspace-a/integrations/oauth/gmail/callback',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({state:callbackState,code:'synthetic-one-use-code'})}),workerEnv);
    assert.equal(unavailable.status,503,'router defaults to fail-closed when no vault and adapter runtime is configured');
    const timeoutResponse=await callback();
    assert.equal(timeoutResponse.status,502);
    assert.equal((await callback()).status,403,'claimed callback state/code cannot be replayed');
    assert.equal(exchangeCalls,1,'a replay never calls the provider again');
    assert.equal((await getIntegrationConnectionStatus(db,'ambiguous-callback','workspace-a'))?.state,'REAUTH_REQUIRED');
    assert.equal((await db.prepare(`SELECT COUNT(*) AS count FROM integration_provider_operation_events WHERE connection_id='ambiguous-callback' AND event_type='UNCERTAIN'`).first<{count:number}>())?.count,1);
    assert.equal((await db.prepare(`SELECT COUNT(*) AS count FROM integration_credentials WHERE connection_id='ambiguous-callback' AND purpose='oauth-token'`).first<{count:number}>())?.count,0);
    const ambiguousClaim=await db.prepare(`SELECT operation_id,claimed_at_ms FROM integration_provider_operation_claims WHERE connection_id='ambiguous-callback'`).first<{operation_id:string;claimed_at_ms:number}>();
    assert.ok(ambiguousClaim);
    const recoveredCallback=await handleIntegrations(new Request('https://local.invalid/recover',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({provider_may_still_be_processing:true,operation_id:ambiguousClaim!.operation_id,claimed_at_ms:ambiguousClaim!.claimed_at_ms})}),
      {DB:db,ENVIRONMENT:'test'} as any,'workspace-a',['connections','ambiguous-callback','recover'],'req-ambiguous-recovery',auth as any,{});
    assert.equal(recoveredCallback.status,200);
    assert.equal((await db.prepare(`SELECT COUNT(*) AS count FROM integration_provider_operation_claims WHERE connection_id='ambiguous-callback'`).first<{count:number}>())?.count,0);
    assert.equal((await db.prepare(`SELECT COUNT(*) AS count FROM integration_provider_operation_events WHERE connection_id='ambiguous-callback' AND event_type='RECOVERY_ACKNOWLEDGED'`).first<{count:number}>())?.count,1);
    assert.equal((await getIntegrationConnectionStatus(db,'ambiguous-callback','workspace-a'))?.state,'REAUTH_REQUIRED');
    await db.exec(`UPDATE workspace_memberships SET membership_status='REVOKED' WHERE workspace_id='workspace-a' AND user_id='admin';`);
    assert.equal(await disconnectIntegrationConnection(db,{connectionId:'mail',workspaceId:'workspace-a',actorUserId:'admin',actorSubjectId:'subject',nowMs:12}),false);
  });

  it('retires the old refresh token envelope before reconnect becomes eligible',async()=>{
    const db=createLocalD1Database();
    await db.exec(`CREATE TABLE workspaces(id TEXT PRIMARY KEY); CREATE TABLE users(id TEXT PRIMARY KEY,disabled INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE workspace_memberships(workspace_id TEXT,user_id TEXT,role TEXT,membership_status TEXT);
      CREATE TABLE user_identity_mappings(user_id TEXT,provider_id TEXT,provider_subject_id TEXT,firebase_project_id TEXT);
      CREATE TABLE g01_environment_identity(singleton INTEGER,firebase_project_id TEXT);
      CREATE TABLE privileged_identity_approvals(user_id TEXT,workspace_id TEXT,role TEXT,provider_id TEXT,provider_subject_id TEXT,revoked_at TEXT);
      CREATE TABLE g01_protected_firebase_admins(user_id TEXT,provider_id TEXT,provider_subject_id TEXT,generation INTEGER,operation_id TEXT,firebase_project_id TEXT);
      CREATE TABLE g01_protected_admin_pair_completions(generation INTEGER,operation_id TEXT,firebase_project_id TEXT);`);
    await db.exec(migration);
    await db.exec(`INSERT INTO users(id) VALUES('admin'); INSERT INTO workspaces VALUES('workspace-a');
      INSERT INTO g01_environment_identity VALUES(1,'project'); INSERT INTO user_identity_mappings VALUES('admin','firebase','subject','project');
      INSERT INTO workspace_memberships VALUES('workspace-a','admin','super_admin','ACTIVE');
      INSERT INTO privileged_identity_approvals VALUES('admin','workspace-a','super_admin','firebase','subject',NULL);
      INSERT INTO g01_protected_firebase_admins VALUES('admin','firebase','subject',1,'op','project'); INSERT INTO g01_protected_admin_pair_completions VALUES(1,'op','project');
      INSERT INTO integration_connections(connection_id,provider,state,revision,created_at_ms,updated_at_ms,authorized_workspace_id,authorized_by_user_id,updated_by_user_id)
        VALUES('reconn','gmail','ACTIVE',1,1,1,'workspace-a','admin','admin');`);
    const key=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
    const old=await encryptCredential(JSON.stringify({refresh_token:'synthetic-old'}),key,'test-key',{environment:'test',provider:'gmail',connectionId:'reconn',purpose:'oauth-token',version:1});
    await db.prepare(`INSERT INTO integration_credentials(connection_id,purpose,revision,key_id,envelope,request_id,created_at_ms,updated_at_ms,updated_by_user_id) VALUES('reconn','oauth-token',1,'test-key',?,'seed',1,1,'admin')`).bind(old).run();
    assert.equal(await disconnectIntegrationConnection(db,{connectionId:'reconn',workspaceId:'workspace-a',actorUserId:'admin',actorSubjectId:'subject',nowMs:2}),true);
    const retired=await encryptCredential(JSON.stringify({retired:true}),key,'test-key',{environment:'test',provider:'gmail',connectionId:'reconn',purpose:'oauth-token',version:1});
    assert.equal(await prepareIntegrationReconnect(db,{connectionId:'reconn',workspaceId:'workspace-a',actorUserId:'admin',actorSubjectId:'subject',nowMs:3,keyId:'test-key',retiredEnvelope:retired,requestId:'reconnect-rotate'}),true);
    const stored=await db.prepare(`SELECT envelope,revision FROM integration_credentials WHERE connection_id='reconn' AND purpose='oauth-token'`).first<{envelope:string;revision:number}>();
    assert.equal(stored?.revision,2);
    assert.deepEqual(JSON.parse(await decryptCredential(stored!.envelope,key,'test-key',{environment:'test',provider:'gmail',connectionId:'reconn',purpose:'oauth-token',version:1})),{retired:true});
    assert.equal((await getIntegrationConnectionStatus(db,'reconn','workspace-a'))?.state,'REAUTH_REQUIRED');
    assert.equal(await prepareIntegrationReconnect(db,{connectionId:'reconn',workspaceId:'workspace-a',actorUserId:'admin',actorSubjectId:'subject',nowMs:4,keyId:'test-key',retiredEnvelope:retired,requestId:'reconnect-repeat'}),false,
      'failed reconnect must not rotate credential history or create another state transition');
  });

  it('refreshes only through the injected adapter, rotates by CAS, and rejects revocation or ambiguous outcomes',async()=>{
    const db=createLocalD1Database();
    await db.exec(`CREATE TABLE workspaces(id TEXT PRIMARY KEY); CREATE TABLE users(id TEXT PRIMARY KEY,disabled INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE workspace_memberships(workspace_id TEXT,user_id TEXT,role TEXT,membership_status TEXT);
      CREATE TABLE user_identity_mappings(user_id TEXT,provider_id TEXT,provider_subject_id TEXT,firebase_project_id TEXT);
      CREATE TABLE g01_environment_identity(singleton INTEGER,firebase_project_id TEXT);
      CREATE TABLE privileged_identity_approvals(user_id TEXT,workspace_id TEXT,role TEXT,provider_id TEXT,provider_subject_id TEXT,revoked_at TEXT);
      CREATE TABLE g01_protected_firebase_admins(user_id TEXT,provider_id TEXT,provider_subject_id TEXT,generation INTEGER,operation_id TEXT,firebase_project_id TEXT);
      CREATE TABLE g01_protected_admin_pair_completions(generation INTEGER,operation_id TEXT,firebase_project_id TEXT);`);
    await db.exec(migration);
    await db.exec(`INSERT INTO users(id) VALUES('admin'); INSERT INTO workspaces VALUES('workspace-a');
      INSERT INTO g01_environment_identity VALUES(1,'project'); INSERT INTO user_identity_mappings VALUES('admin','firebase','subject','project');
      INSERT INTO workspace_memberships VALUES('workspace-a','admin','super_admin','ACTIVE');
      INSERT INTO privileged_identity_approvals VALUES('admin','workspace-a','super_admin','firebase','subject',NULL);
      INSERT INTO g01_protected_firebase_admins VALUES('admin','firebase','subject',1,'op','project'); INSERT INTO g01_protected_admin_pair_completions VALUES(1,'op','project');
      INSERT INTO integration_connections(connection_id,provider,provider_account_id,state,revision,created_at_ms,updated_at_ms,authorized_workspace_id,authorized_by_user_id,updated_by_user_id)
        VALUES('refresh','gmail','synthetic-account','ACTIVE',1,1,1,'workspace-a','admin','admin');`);
    const key=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
    const original=await encryptCredential(JSON.stringify({refresh_token:'synthetic-refresh-0',access_token:'old',scopes:['scope-one'],provider_account_id:'synthetic-account'}),key,'test-key',{environment:'test',provider:'gmail',connectionId:'refresh',purpose:'oauth-token',version:1});
    await db.prepare(`INSERT INTO integration_credentials(connection_id,purpose,revision,key_id,envelope,request_id,created_at_ms,updated_at_ms,updated_by_user_id) VALUES('refresh','oauth-token',1,'test-key',?,'seed',1,1,'admin')`).bind(original).run();
    const auth={authenticateRequest:async()=>({userId:'admin',providerSubjectId:'subject'})};
    let mode:'ok'|'revoke'|'ambiguous'|'race'='ok'; let providerCalls=0;
    const adapter:OAuthAdapter={provider:'gmail',redirectUri:'https://local.invalid/callback',requiredScopes:['scope-one'],configDigest:'local-test',simulated:false,
      authorizationUrl:async()=>{throw new Error('not used');},exchange:async()=>{throw new Error('not used');},
      refresh:async()=>{providerCalls++;if(mode==='ambiguous')throw new Error('synthetic timeout');if(mode==='revoke')await db.exec(`UPDATE workspace_memberships SET membership_status='REVOKED' WHERE workspace_id='workspace-a' AND user_id='admin'`);
        if(mode==='race')await db.exec(`UPDATE integration_credentials SET revision=revision+1,request_id='concurrent-refresh' WHERE connection_id='refresh' AND purpose='oauth-token'`);
        return {accessToken:'synthetic-access-1',refreshToken:'synthetic-refresh-1',scopes:['scope-one'],providerAccountId:'synthetic-account'};}};
    const runtime={activeKeyId:'test-key',resolveKey:async()=>key,oauthAdapters:{gmail:adapter}};
    const run=()=>handleIntegrations(new Request('https://local.invalid/api',{method:'POST'}),{DB:db,ENVIRONMENT:'test'} as any,'workspace-a',['connections','refresh','refresh'],'req-refresh',auth as any,runtime);
    const ok=await run();assert.equal(ok.status,200);
    let saved=await db.prepare(`SELECT envelope,revision FROM integration_credentials WHERE connection_id='refresh'`).first<{envelope:string;revision:number}>();
    assert.equal(saved?.revision,2);assert.deepEqual(JSON.parse(await decryptCredential(saved!.envelope,key,'test-key',{environment:'test',provider:'gmail',connectionId:'refresh',purpose:'oauth-token',version:1})),
      {access_token:'synthetic-access-1',refresh_token:'synthetic-refresh-1',scopes:['scope-one'],provider_account_id:'synthetic-account'});
    const baselineEvents=(await db.prepare(`SELECT COUNT(*) AS count FROM integration_provider_operation_events WHERE connection_id='refresh'`).first<{count:number}>())!.count;
    const originalPrepare=db.prepare.bind(db);
    for(const race of ['revoked','revision','identity'] as const){
      let injected=false;
      (db as any).prepare=(sql:string)=>{
        const statement=originalPrepare(sql);
        if(!sql.includes('INSERT INTO integration_provider_operation_claims'))return statement;
        return {bind:(...values:unknown[])=>{const bound=statement.bind(...values);return {run:async()=>{
          if(!injected){injected=true;if(race==='revoked')await db.exec(`UPDATE workspace_memberships SET membership_status='REVOKED' WHERE workspace_id='workspace-a' AND user_id='admin'`);
            else if(race==='revision')await db.exec(`UPDATE integration_connections SET revision=revision+1 WHERE connection_id='refresh'`);
            else await db.exec(`UPDATE user_identity_mappings SET provider_subject_id='replaced-subject' WHERE user_id='admin' AND provider_id='firebase'`);}
          return bound.run();}};}};
      };
      const rejected=await run();
      (db as any).prepare=originalPrepare;
      assert.equal(rejected.status,409,`${race} between read and claim rejects`);
      assert.equal(providerCalls,1,'rejected claim never invokes provider');
      assert.equal((await db.prepare(`SELECT COUNT(*) AS count FROM integration_provider_operation_claims WHERE connection_id='refresh'`).first<{count:number}>())?.count,0,'failed claim leaves no durable lock');
      assert.equal((await db.prepare(`SELECT COUNT(*) AS count FROM integration_provider_operation_events WHERE connection_id='refresh'`).first<{count:number}>())?.count,baselineEvents,'failed claim leaves no audit row');
      if(race==='revoked')await db.exec(`UPDATE workspace_memberships SET membership_status='ACTIVE' WHERE workspace_id='workspace-a' AND user_id='admin'`);
      if(race==='identity')await db.exec(`UPDATE user_identity_mappings SET provider_subject_id='subject' WHERE user_id='admin' AND provider_id='firebase'`);
    }
    await db.exec(`UPDATE integration_connections SET revision=revision+1,updated_at_ms=2 WHERE connection_id='refresh'`);
    const callsBeforeConcurrent=providerCalls;
    const concurrent=await Promise.all([run(),run()]);
    assert.deepEqual(concurrent.map(response=>response.status).sort(),[200,409]);
    assert.equal(providerCalls,callsBeforeConcurrent+1,'only the connection lease winner may call the provider');
    mode='ambiguous';const failed=await run();assert.equal(failed.status,502);
    assert.equal((await getIntegrationConnectionStatus(db,'refresh','workspace-a'))?.state,'REAUTH_REQUIRED','ambiguous provider outcome must fail closed');
    const callsBeforeBlockedRetry=providerCalls; assert.notEqual((await run()).status,200); assert.equal(providerCalls,callsBeforeBlockedRetry,'a second caller cannot reuse a possibly rotated refresh token');
    const afterFailure=await db.prepare(`SELECT revision FROM integration_credentials WHERE connection_id='refresh'`).first<{revision:number}>();assert.equal(afterFailure?.revision,3);
    mode='race';const callsBeforeRace=providerCalls;const raced=await run();assert.equal(raced.status,409);
    assert.equal(providerCalls,callsBeforeRace,'a connection left in reauth-required cannot call refresh again');
    const afterRace=await db.prepare(`SELECT revision FROM integration_credentials WHERE connection_id='refresh'`).first<{revision:number}>();assert.equal(afterRace?.revision,3);
  });

  it('discards a refresh response that arrives after recovery retired its claim',async()=>{
    const db=createLocalD1Database();
    await db.exec(`CREATE TABLE workspaces(id TEXT PRIMARY KEY); CREATE TABLE users(id TEXT PRIMARY KEY,disabled INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE workspace_memberships(workspace_id TEXT,user_id TEXT,role TEXT,membership_status TEXT);
      CREATE TABLE user_identity_mappings(user_id TEXT,provider_id TEXT,provider_subject_id TEXT,firebase_project_id TEXT);
      CREATE TABLE g01_environment_identity(singleton INTEGER,firebase_project_id TEXT);
      CREATE TABLE privileged_identity_approvals(user_id TEXT,workspace_id TEXT,role TEXT,provider_id TEXT,provider_subject_id TEXT,revoked_at TEXT);
      CREATE TABLE g01_protected_firebase_admins(user_id TEXT,provider_id TEXT,provider_subject_id TEXT,generation INTEGER,operation_id TEXT,firebase_project_id TEXT);
      CREATE TABLE g01_protected_admin_pair_completions(generation INTEGER,operation_id TEXT,firebase_project_id TEXT);`);
    await db.exec(migration);
    await db.exec(`INSERT INTO users(id) VALUES('admin'); INSERT INTO workspaces VALUES('workspace-a');
      INSERT INTO g01_environment_identity VALUES(1,'project'); INSERT INTO user_identity_mappings VALUES('admin','firebase','subject','project');
      INSERT INTO workspace_memberships VALUES('workspace-a','admin','super_admin','ACTIVE');
      INSERT INTO privileged_identity_approvals VALUES('admin','workspace-a','super_admin','firebase','subject',NULL);
      INSERT INTO g01_protected_firebase_admins VALUES('admin','firebase','subject',1,'op','project'); INSERT INTO g01_protected_admin_pair_completions VALUES(1,'op','project');
      INSERT INTO integration_connections(connection_id,provider,provider_account_id,state,revision,created_at_ms,updated_at_ms,authorized_workspace_id,authorized_by_user_id,updated_by_user_id)
        VALUES('late-refresh','gmail','synthetic-account','ACTIVE',1,1,1,'workspace-a','admin','admin');`);
    const key=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
    const original=await encryptCredential(JSON.stringify({refresh_token:'synthetic-refresh-before',access_token:'synthetic-access-before',scopes:['scope-one'],provider_account_id:'synthetic-account'}),key,'test-key',{environment:'test',provider:'gmail',connectionId:'late-refresh',purpose:'oauth-token',version:1});
    await db.prepare(`INSERT INTO integration_credentials(connection_id,purpose,revision,key_id,envelope,request_id,created_at_ms,updated_at_ms,updated_by_user_id) VALUES('late-refresh','oauth-token',1,'test-key',?,'seed',1,1,'admin')`).bind(original).run();
    let providerStarted!:()=>void; const started=new Promise<void>(resolve=>{providerStarted=resolve;});
    let releaseProvider!:()=>void; const released=new Promise<void>(resolve=>{releaseProvider=resolve;});
    const adapter:OAuthAdapter={provider:'gmail',redirectUri:'https://local.invalid/callback',requiredScopes:['scope-one'],configDigest:'local-test',simulated:false,
      authorizationUrl:async()=>{throw new Error('not used');},exchange:async()=>{throw new Error('not used');},
      refresh:async()=>{providerStarted();await released;return {accessToken:'synthetic-access-late',refreshToken:'synthetic-refresh-late',scopes:['scope-one'],providerAccountId:'synthetic-account'};}};
    const auth={authenticateRequest:async()=>({userId:'admin',providerSubjectId:'subject'})};
    const runtime={activeKeyId:'test-key',resolveKey:async()=>key,oauthAdapters:{gmail:adapter}};
    const refresh=handleIntegrations(new Request('https://local.invalid/api',{method:'POST'}),{DB:db,ENVIRONMENT:'test'} as any,'workspace-a',['connections','late-refresh','refresh'],'req-late-refresh',auth as any,runtime);
    await started;
    const claim=await db.prepare(`SELECT operation_id,claimed_at_ms FROM integration_provider_operation_claims WHERE connection_id='late-refresh'`).first<{operation_id:string;claimed_at_ms:number}>();
    assert.ok(claim);
    const recover=await handleIntegrations(new Request('https://local.invalid/recover',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({provider_may_still_be_processing:true,operation_id:claim!.operation_id,claimed_at_ms:claim!.claimed_at_ms})}),
      {DB:db,ENVIRONMENT:'test'} as any,'workspace-a',['connections','late-refresh','recover'],'req-late-recovery',auth as any,{});
    assert.equal(recover.status,200,'admin recovery retires claim A while provider call remains pending');
    await db.prepare(`INSERT INTO integration_provider_operation_claims(connection_id,operation_id,operation_type,workspace_id,actor_user_id,actor_subject_id,connection_revision,claimed_at_ms) VALUES('late-refresh','operation-B','OAUTH_EXCHANGE','workspace-a','admin','subject',3,300)`).run();
    releaseProvider();
    const response=await refresh;
    assert.equal(response.status,409,'late A response is not reported as success');
    const stored=await db.prepare(`SELECT envelope,revision FROM integration_credentials WHERE connection_id='late-refresh' AND purpose='oauth-token'`).first<{envelope:string;revision:number}>();
    assert.equal(stored?.revision,1,'late response cannot rotate the credential');
    assert.deepEqual(JSON.parse(await decryptCredential(stored!.envelope,key,'test-key',{environment:'test',provider:'gmail',connectionId:'late-refresh',purpose:'oauth-token',version:1})),
      {refresh_token:'synthetic-refresh-before',access_token:'synthetic-access-before',scopes:['scope-one'],provider_account_id:'synthetic-account'});
    assert.equal((await getIntegrationConnectionStatus(db,'late-refresh','workspace-a'))?.state,'REAUTH_REQUIRED','late response cannot reactivate connection');
    assert.equal((await db.prepare(`SELECT operation_id FROM integration_provider_operation_claims WHERE connection_id='late-refresh'`).first<{operation_id:string}>())?.operation_id,'operation-B','late A completion cannot delete or overwrite claim B');
  });
});
