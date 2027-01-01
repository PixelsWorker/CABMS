import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createLocalD1Database } from '../backend/db/d1.ts';
import { decryptCredential, encryptCredential } from '../backend/modules/integrations/credentialVault.ts';
import { handleIntegrations } from '../backend/workers/routes/integrations.ts';
import { listIntegrationConnections, listIntegrationMappings, saveIntegrationMapping } from '../backend/modules/integrations/connectionManager.ts';

const migration = readFileSync(fileURLToPath(new URL('../migrations/0053_provider_secret_envelopes.sql', import.meta.url)), 'utf8');

describe('shared integration persistence contract', () => {
  it('uses real SQL assertion to abort OAuth completion without its credential', async () => {
    const db=createLocalD1Database();
    await db.exec(`CREATE TABLE workspaces(id TEXT PRIMARY KEY); CREATE TABLE users(id TEXT PRIMARY KEY,disabled INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE workspace_memberships(workspace_id TEXT,user_id TEXT,role TEXT,membership_status TEXT);
      CREATE TABLE user_identity_mappings(user_id TEXT,provider_id TEXT,provider_subject_id TEXT,firebase_project_id TEXT);
      CREATE TABLE g01_environment_identity(singleton INTEGER,firebase_project_id TEXT);
      CREATE TABLE privileged_identity_approvals(user_id TEXT,workspace_id TEXT,role TEXT,provider_id TEXT,provider_subject_id TEXT,revoked_at TEXT);
      CREATE TABLE g01_protected_firebase_admins(user_id TEXT,provider_id TEXT,provider_subject_id TEXT,generation INTEGER,operation_id TEXT,firebase_project_id TEXT);
      CREATE TABLE g01_protected_admin_pair_completions(generation INTEGER,operation_id TEXT,firebase_project_id TEXT);`);
    await db.exec(migration);
    await db.exec(`INSERT INTO users(id) VALUES ('admin'); INSERT INTO workspaces VALUES ('business-a');
      INSERT INTO user_identity_mappings VALUES ('admin','firebase','subject','project');
      INSERT INTO integration_connections(connection_id,provider,state,revision,created_at_ms,updated_at_ms,authorized_workspace_id,authorized_by_user_id,updated_by_user_id)
      VALUES ('assert-conn','gmail','REAUTH_REQUIRED',1,1,1,'business-a','admin','admin');
      INSERT INTO integration_oauth_sessions(session_id,workspace_id,connection_id,provider,actor_user_id,state_digest,config_digest,simulated,pkce_verifier_envelope,expires_at_ms,claimed_at_ms,created_at_ms)
      VALUES ('assert-session','business-a','assert-conn','gmail','admin','digest','cfg',0,'opaque',900,200,100);`);
    await assert.rejects(db.exec(`UPDATE integration_oauth_sessions SET finished_at_ms=300 WHERE session_id='assert-session';`),/INTEGRATION_OAUTH_FINISH_WITHOUT_CREDENTIAL/);
    assert.equal((await db.prepare(`SELECT finished_at_ms FROM integration_oauth_sessions WHERE session_id='assert-session'`).first<{finished_at_ms:number|null}>())?.finished_at_ms,null);
    await db.exec(`UPDATE integration_connections SET state='ACTIVE',revision=revision+1 WHERE connection_id='assert-conn';
      INSERT INTO integration_credentials(connection_id,purpose,revision,key_id,envelope,request_id,created_at_ms,updated_at_ms,updated_by_user_id)
      VALUES ('assert-conn','oauth-token',1,'k','cipher','assert-session',201,201,'admin');
      UPDATE integration_oauth_sessions SET finished_at_ms=300 WHERE session_id='assert-session';`);
    assert.equal((await db.prepare(`SELECT finished_at_ms FROM integration_oauth_sessions WHERE session_id='assert-session'`).first<{finished_at_ms:number|null}>())?.finished_at_ms,300);
  });
  it('allows only provider-matching mappings', async () => {
    const db = createLocalD1Database();
    await db.exec(`CREATE TABLE workspaces(id TEXT PRIMARY KEY); CREATE TABLE users(id TEXT PRIMARY KEY);`);
    await db.exec(migration);
    await db.exec(`INSERT INTO users VALUES ('admin'); INSERT INTO workspaces VALUES ('business-a'),('business-b');
      INSERT INTO integration_connections(connection_id,provider,provider_account_id,display_label,state,revision,created_at_ms,updated_at_ms,authorized_workspace_id,authorized_by_user_id,updated_by_user_id)
      VALUES ('conn-1','google_calendar','account-1','Operations calendar','ACTIVE',1,1,1,'business-a','admin','admin');
      INSERT INTO integration_workspace_mappings(workspace_id,provider,mapping_kind,provider_resource_id,display_label,connection_id,enabled,version,updated_by_user_id,updated_at_ms)
      VALUES ('business-a','google_calendar','calendar_target','cal-a','A calendar','conn-1',1,1,'admin',1);
      UPDATE integration_workspace_mappings SET provider_resource_id='cal-b',display_label='Second target',version=2,updated_at_ms=2 WHERE workspace_id='business-a';`);
    const rows = await db.prepare('SELECT workspace_id,connection_id FROM integration_workspace_mappings ORDER BY workspace_id').all<{workspace_id:string;connection_id:string}>();
    assert.deepEqual(rows.results.map(row => ({...row})), [{workspace_id:'business-a',connection_id:'conn-1'}]);
    // DB storage permits the second workspace mapping; application writes must
    // prove current authority in both the mapping and connection-owner scopes.
    const mapped = await db.prepare('SELECT COUNT(*) AS count FROM integration_workspace_mappings').first<{count:number}>();
    assert.equal(mapped?.count,1);
  });

  it('rejects arbitrary mapping kinds/providers and cross-provider connections', async () => {
    const db = createLocalD1Database();
    await db.exec(`CREATE TABLE workspaces(id TEXT PRIMARY KEY); CREATE TABLE users(id TEXT PRIMARY KEY);`);
    await db.exec(migration);
    await db.exec(`INSERT INTO users(id) VALUES ('admin'); INSERT INTO workspaces VALUES ('business-a');
      INSERT INTO integration_connections(connection_id,provider,state,revision,created_at_ms,updated_at_ms,authorized_workspace_id,authorized_by_user_id,updated_by_user_id)
      VALUES ('gmail-1','gmail','ACTIVE',1,1,1,'business-a','admin','admin');`);
    await assert.rejects(db.exec(`INSERT INTO integration_workspace_mappings(workspace_id,provider,mapping_kind,provider_resource_id,connection_id,enabled,version,updated_by_user_id,updated_at_ms)
      VALUES ('business-a','gmail','calendar_target','x','gmail-1',1,1,'admin',1);`));
    await assert.rejects(db.exec(`INSERT INTO integration_workspace_mappings(workspace_id,provider,mapping_kind,provider_resource_id,connection_id,enabled,version,updated_by_user_id,updated_at_ms)
      VALUES ('business-a','gmail','sender_identity','x','missing',1,1,'admin',1);`));
  });

  it('encrypts credentials with provider and connection-bound authenticated context', async () => {
    const key=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
    const context={environment:'test' as const,provider:'gmail' as const,connectionId:'conn-test:oauth-session-a',purpose:'oauth-pkce' as const,version:1 as const};
    const secret='synthetic credential value';
    const envelope=await encryptCredential(secret,key,'test-key',context);
    assert.equal(envelope.includes(secret),false);
    assert.equal(await decryptCredential(envelope,key,'test-key',context),secret);
    await assert.rejects(decryptCredential(envelope,key,'test-key',{...context,connectionId:'conn-test:oauth-session-b'}));
  });

  it('makes OAuth claim one-way and keeps stub exchanges unverified', async () => {
    const db=createLocalD1Database();
    await db.exec(`CREATE TABLE workspaces(id TEXT PRIMARY KEY); CREATE TABLE users(id TEXT PRIMARY KEY,disabled INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE workspace_memberships(workspace_id TEXT,user_id TEXT,role TEXT,membership_status TEXT);
      CREATE TABLE user_identity_mappings(user_id TEXT,provider_id TEXT,provider_subject_id TEXT,firebase_project_id TEXT);
      CREATE TABLE g01_environment_identity(singleton INTEGER,firebase_project_id TEXT);
      CREATE TABLE privileged_identity_approvals(user_id TEXT,workspace_id TEXT,role TEXT,provider_id TEXT,provider_subject_id TEXT,revoked_at TEXT);
      CREATE TABLE g01_protected_firebase_admins(user_id TEXT,provider_id TEXT,provider_subject_id TEXT,generation INTEGER,operation_id TEXT,firebase_project_id TEXT);
      CREATE TABLE g01_protected_admin_pair_completions(generation INTEGER,operation_id TEXT,firebase_project_id TEXT);`);
    await db.exec(migration);
    await db.exec(`INSERT INTO users(id) VALUES ('admin'); INSERT INTO workspaces VALUES ('business-a');
      INSERT INTO user_identity_mappings VALUES ('admin','firebase','subject','project');
      INSERT INTO integration_connections(connection_id,provider,state,revision,created_at_ms,updated_at_ms,authorized_workspace_id,authorized_by_user_id,updated_by_user_id)
      VALUES ('real-flow','gmail','REAUTH_REQUIRED',1,1,1,'business-a','admin','admin'),('stub-flow','gmail','REAUTH_REQUIRED',1,1,1,'business-a','admin','admin');
      INSERT INTO integration_oauth_sessions(session_id,workspace_id,connection_id,provider,actor_user_id,state_digest,config_digest,simulated,pkce_verifier_envelope,expires_at_ms,created_at_ms)
      VALUES ('s-real','business-a','real-flow','gmail','admin','digest-real','config',1,'encrypted-verifier',900,100),
             ('s-stub','business-a','stub-flow','gmail','admin','digest-stub','config',1,'encrypted-verifier',900,100);
      UPDATE integration_oauth_sessions SET claimed_at_ms=200 WHERE session_id='s-real';
      UPDATE integration_oauth_sessions SET claimed_at_ms=200 WHERE session_id='s-stub';
      INSERT INTO integration_credentials(connection_id,purpose,revision,key_id,envelope,request_id,created_at_ms,updated_at_ms,updated_by_user_id)
      VALUES ('real-flow','oauth-token',1,'k1','opaque-ciphertext','s-real',201,201,'admin'),
             ('stub-flow','oauth-token',1,'k1','opaque-ciphertext','s-stub',201,201,'admin');`);
    const rows=await db.prepare(`SELECT c.connection_id,c.state,s.claimed_at_ms,s.finished_at_ms FROM integration_connections c
      JOIN integration_oauth_sessions s ON s.connection_id=c.connection_id ORDER BY c.connection_id`).all<Record<string,unknown>>();
    assert.deepEqual(rows.results.map(row=>({...row})),[
      {connection_id:'real-flow',state:'REAUTH_REQUIRED',claimed_at_ms:200,finished_at_ms:null},
      {connection_id:'stub-flow',state:'REAUTH_REQUIRED',claimed_at_ms:200,finished_at_ms:null},
    ]);
    await assert.rejects(db.exec(`UPDATE integration_oauth_sessions SET claimed_at_ms=NULL WHERE session_id='s-real';`));
    await assert.rejects(db.exec(`UPDATE integration_oauth_sessions SET connection_revision=connection_revision+1 WHERE session_id='s-real';`),/INTEGRATION_OAUTH_SESSION_IMMUTABLE/);
    await db.exec(`UPDATE integration_oauth_sessions SET finished_at_ms=300 WHERE session_id='s-real';`);
    await assert.rejects(db.exec(`UPDATE integration_oauth_sessions SET finished_at_ms=NULL WHERE session_id='s-real';`));
  });

  it('rolls back a D1 batch when a guarded link has zero rows after credential CAS', async () => {
    const db=createLocalD1Database();
    await db.exec(`CREATE TABLE workspaces(id TEXT PRIMARY KEY); CREATE TABLE users(id TEXT PRIMARY KEY,disabled INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE workspace_memberships(workspace_id TEXT,user_id TEXT,role TEXT,membership_status TEXT);
      CREATE TABLE user_identity_mappings(user_id TEXT,provider_id TEXT,provider_subject_id TEXT,firebase_project_id TEXT);
      CREATE TABLE g01_environment_identity(singleton INTEGER,firebase_project_id TEXT);
      CREATE TABLE privileged_identity_approvals(user_id TEXT,workspace_id TEXT,role TEXT,provider_id TEXT,provider_subject_id TEXT,revoked_at TEXT);
      CREATE TABLE g01_protected_firebase_admins(user_id TEXT,provider_id TEXT,provider_subject_id TEXT,generation INTEGER,operation_id TEXT,firebase_project_id TEXT);
      CREATE TABLE g01_protected_admin_pair_completions(generation INTEGER,operation_id TEXT,firebase_project_id TEXT);`);
    await db.exec(migration);
    await db.exec(`INSERT INTO users(id) VALUES ('admin'); INSERT INTO workspaces VALUES ('business-a');
      INSERT INTO integration_connections(connection_id,provider,state,revision,created_at_ms,updated_at_ms,authorized_workspace_id,authorized_by_user_id,updated_by_user_id)
      VALUES ('rollback-conn','gmail','REAUTH_REQUIRED',1,1,1,'business-a','admin','admin');
      INSERT INTO integration_oauth_sessions(session_id,workspace_id,connection_id,provider,actor_user_id,state_digest,config_digest,simulated,pkce_verifier_envelope,expires_at_ms,claimed_at_ms,created_at_ms)
      VALUES ('rollback-session','business-a','rollback-conn','gmail','admin','digest','cfg',0,'opaque',900,200,100);`);
    const results=await db.batch([
      db.prepare(`INSERT INTO integration_credentials(connection_id,purpose,revision,key_id,envelope,request_id,created_at_ms,updated_at_ms,updated_by_user_id)
        VALUES ('rollback-conn','oauth-token',1,'k','cipher','rollback-session',201,201,'admin')`),
      db.prepare(`UPDATE integration_connections SET state='ACTIVE' WHERE connection_id='rollback-conn' AND provider_account_id='wrong-account'`),
      db.prepare(`UPDATE integration_oauth_sessions SET finished_at_ms=300 WHERE session_id='rollback-session'`),
    ]).catch(error=>error);
    assert.ok(results instanceof Error, 'final SQL assertion should abort the batch');
    assert.equal((await db.prepare(`SELECT COUNT(*) AS count FROM integration_credentials WHERE connection_id='rollback-conn'`).first<{count:number}>())?.count,0);
    assert.equal((await db.prepare(`SELECT state FROM integration_connections WHERE connection_id='rollback-conn'`).first<{state:string}>())?.state,'REAUTH_REQUIRED');
    assert.equal((await db.prepare(`SELECT finished_at_ms FROM integration_oauth_sessions WHERE session_id='rollback-session'`).first<{finished_at_ms:number|null}>())?.finished_at_ms,null);
  });

  it('fails closed at the Worker route boundary without injected OAuth adapters and key material', async () => {
    let adapterCalled=false;
    const db={prepare:()=>({bind:()=>({first:async()=>({role:'super_admin'})})})};
    const auth={authenticateRequest:async()=>({userId:'admin',providerSubjectId:'subject'})};
    const adapter={provider:'gmail',redirectUri:'https://cabms.example/callback',requiredScopes:['scope'],configDigest:'cfg',simulated:true,
      authorizationUrl:async()=>{adapterCalled=true;return 'https://accounts.google.com/o/oauth2/v2/auth';},exchange:async()=>{adapterCalled=true;throw new Error('unreachable');}};
    const response=await handleIntegrations(new Request('https://cabms.example/api',{method:'POST'}),{DB:db} as any,'workspace',['oauth','gmail','start'],'req_test',auth as any,{oauthAdapters:{gmail:adapter as any}});
    assert.equal(response.status,503);
    assert.equal(adapterCalled,false);
  });

  it('fails closed on missing or invalid environment before OAuth provider or database operations', async () => {
    let providerCalls=0; let databaseCalls=0;
    const db={prepare:()=>{databaseCalls++;return {bind:()=>({first:async()=>({role:'super_admin'})})};}};
    const auth={authenticateRequest:async()=>({userId:'admin',providerSubjectId:'subject'})};
    const adapter={provider:'gmail',redirectUri:'https://cabms.example/callback',requiredScopes:['scope'],configDigest:'cfg',simulated:true,
      authorizationUrl:async()=>{providerCalls++;return 'https://accounts.google.com/o/oauth2/v2/auth';},exchange:async()=>{providerCalls++;throw new Error('unreachable');}};
    for (const environment of [undefined,'invalid-env']) {
      for (const operation of [['oauth','gmail','start'],['oauth','gmail','callback']]) {
        const response=await handleIntegrations(new Request('https://cabms.example/api',{method:'POST'}),{DB:db,ENVIRONMENT:environment} as any,
          'workspace',operation,'req_bad_environment',auth as any,{resolveKey:async()=>{throw new Error('key should not be resolved');},activeKeyId:'test-key',oauthAdapters:{gmail:adapter as any}});
        assert.equal(response.status,503);
      }
    }
    assert.equal(providerCalls,0);
    assert.equal(databaseCalls,4, 'only workspace-membership checks should reach the database');
  });

  it('runs injected simulated OAuth once without replacing credentials or claiming a connection', async () => {
    const db=createLocalD1Database();
    await db.exec(`CREATE TABLE workspaces(id TEXT PRIMARY KEY); CREATE TABLE users(id TEXT PRIMARY KEY,disabled INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE workspace_memberships(workspace_id TEXT,user_id TEXT,role TEXT,membership_status TEXT);
      CREATE TABLE user_identity_mappings(user_id TEXT,provider_id TEXT,provider_subject_id TEXT,firebase_project_id TEXT);
      CREATE TABLE g01_environment_identity(singleton INTEGER,firebase_project_id TEXT);
      CREATE TABLE privileged_identity_approvals(user_id TEXT,workspace_id TEXT,role TEXT,provider_id TEXT,provider_subject_id TEXT,revoked_at TEXT);
      CREATE TABLE g01_protected_firebase_admins(user_id TEXT,provider_id TEXT,provider_subject_id TEXT,generation INTEGER,operation_id TEXT,firebase_project_id TEXT);
      CREATE TABLE g01_protected_admin_pair_completions(generation INTEGER,operation_id TEXT,firebase_project_id TEXT);`);
    await db.exec(migration);
    await db.exec(`INSERT INTO users(id) VALUES ('admin'); INSERT INTO workspaces VALUES ('business-a');
      INSERT INTO g01_environment_identity VALUES (1,'project');
      INSERT INTO user_identity_mappings VALUES ('admin','firebase','subject','project');
      INSERT INTO workspace_memberships VALUES ('business-a','admin','super_admin','ACTIVE');
      INSERT INTO privileged_identity_approvals VALUES ('admin','business-a','super_admin','firebase','subject',NULL);
      INSERT INTO g01_protected_firebase_admins VALUES ('admin','firebase','subject',1,'op','project');
      INSERT INTO g01_protected_admin_pair_completions VALUES (1,'op','project');
      INSERT INTO integration_connections(connection_id,provider,state,revision,created_at_ms,updated_at_ms,authorized_workspace_id,authorized_by_user_id,updated_by_user_id)
      VALUES ('oauth-conn','gmail','REAUTH_REQUIRED',1,1,1,'business-a','admin','admin');
      INSERT INTO integration_credentials(connection_id,purpose,revision,key_id,envelope,request_id,created_at_ms,updated_at_ms,updated_by_user_id)
      VALUES ('oauth-conn','oauth-token',1,'old','original-envelope','seed',1,1,'admin');`);
    const key=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
    let exchanges=0;
    const adapter={provider:'gmail' as const,redirectUri:'https://cabms.example/callback',requiredScopes:['openid','email'],configDigest:'cfg',simulated:true,
      authorizationUrl:async({state,codeChallenge,redirectUri,scopes}:{state:string;codeChallenge:string;redirectUri:string;scopes:readonly string[]})=>{
        const url=new URL('https://accounts.google.com/o/oauth2/v2/auth');
        url.searchParams.set('response_type','code');url.searchParams.set('state',state);url.searchParams.set('redirect_uri',redirectUri);
        url.searchParams.set('code_challenge',codeChallenge);url.searchParams.set('code_challenge_method','S256');url.searchParams.set('scope',scopes.join(' '));
        return url.toString();
      },
      exchange:async()=>{exchanges++;return {accessToken:'fake-access',refreshToken:'fake-refresh',scopes:['openid','email'],providerAccountId:'acct-1'};}};
    const auth={authenticateRequest:async()=>({userId:'admin',providerSubjectId:'subject'})};
    const runtime={resolveKey:async()=>key,activeKeyId:'test-key',oauthAdapters:{gmail:adapter}};
    const start=await handleIntegrations(new Request('https://cabms.example/api',{method:'POST',body:JSON.stringify({connection_id:'oauth-conn'})}),
      {DB:db,ENVIRONMENT:'test'} as any,'business-a',['oauth','gmail','start'],'req-start',auth as any,runtime);
    assert.equal(start.status,201);
    const started=await start.json() as {authorization_url:string};
    const state=new URL(started.authorization_url).searchParams.get('state');
    assert.ok(state);
    // The active encryption key may rotate between start and callback; PKCE
    // decryption must use the key ID authenticated in the stored envelope.
    const callbackRuntime={...runtime,activeKeyId:'rotated-key'};
    const callback=()=>handleIntegrations(new Request('https://cabms.example/api',{method:'POST',body:JSON.stringify({state,code:'fake-code'})}),
      {DB:db,ENVIRONMENT:'test'} as any,'business-a',['oauth','gmail','callback'],'req-callback',auth as any,callbackRuntime);
    const completed=await callback();
    assert.equal(completed.status,200);
    assert.deepEqual(await completed.json(),{connection_id:'oauth-conn',state:'REAUTH_REQUIRED',verification:'SIMULATED_NOT_CONNECTED',simulated:true});
    assert.equal((await callback()).status,403);
    assert.equal(exchanges,1);
    const stored=await db.prepare(`SELECT c.state,cr.revision,cr.envelope FROM integration_connections c JOIN integration_credentials cr ON cr.connection_id=c.connection_id
      WHERE c.connection_id='oauth-conn'`).first<{state:string;revision:number;envelope:string}>();
    assert.equal(stored?.state,'REAUTH_REQUIRED');
    assert.equal(stored?.revision,1);
    assert.equal(stored?.envelope,'original-envelope');
    const manualTokenWrite=await handleIntegrations(new Request('https://cabms.example/api',{method:'PUT',headers:{'If-Match':'"1"'},body:JSON.stringify({credential:'synthetic-manual-envelope'})}),
      {DB:db,ENVIRONMENT:'test'} as any,'business-a',['connections','oauth-conn','credentials','oauth-token'],'req-manual-token',auth as any,runtime);
    assert.equal(manualTokenWrite.status,403);

    await db.prepare(`INSERT INTO integration_connections(connection_id,provider,provider_account_id,state,revision,created_at_ms,updated_at_ms,authorized_workspace_id,authorized_by_user_id,updated_by_user_id)
      VALUES ('already-active','gmail','acct-1','ACTIVE',1,1,1,'business-a','admin','admin')`).run();
    const activeStart=await handleIntegrations(new Request('https://cabms.example/api',{method:'POST',body:JSON.stringify({connection_id:'already-active'})}),
      {DB:db,ENVIRONMENT:'test'} as any,'business-a',['oauth','gmail','start'],'req-active-start',auth as any,runtime);
    const activeState=new URL((await activeStart.json() as {authorization_url:string}).authorization_url).searchParams.get('state')!;
    const callsBeforeDisconnect=exchanges;
    await db.prepare(`UPDATE integration_connections SET state='DISCONNECTED',revision=revision+1,updated_at_ms=2,updated_by_user_id='admin' WHERE connection_id='already-active'`).run();
    const staleCallback=await handleIntegrations(new Request('https://cabms.example/api',{method:'POST',body:JSON.stringify({state:activeState,code:'fake-code'})}),
      {DB:db,ENVIRONMENT:'test'} as any,'business-a',['oauth','gmail','callback'],'req-stale-callback',auth as any,runtime);
    assert.equal(staleCallback.status,403,'session created before disconnect cannot complete afterward');
    assert.equal(exchanges,callsBeforeDisconnect,'stale callback must not reach the adapter');
    await db.prepare(`UPDATE integration_connections SET state='ACTIVE',revision=revision+1,updated_at_ms=3,updated_by_user_id='admin' WHERE connection_id='already-active'`).run();
    const freshActiveStart=await handleIntegrations(new Request('https://cabms.example/api',{method:'POST',body:JSON.stringify({connection_id:'already-active'})}),
      {DB:db,ENVIRONMENT:'test'} as any,'business-a',['oauth','gmail','start'],'req-active-start-fresh',auth as any,runtime);
    const freshActiveState=new URL((await freshActiveStart.json() as {authorization_url:string}).authorization_url).searchParams.get('state')!;
    const simulatedActive=await handleIntegrations(new Request('https://cabms.example/api',{method:'POST',body:JSON.stringify({state:freshActiveState,code:'fake-code'})}),
      {DB:db,ENVIRONMENT:'test'} as any,'business-a',['oauth','gmail','callback'],'req-active-callback',auth as any,runtime);
    assert.deepEqual(await simulatedActive.json(),{connection_id:'already-active',state:'ACTIVE',verification:'SIMULATED_NOT_CONNECTED',simulated:true});

    const realAdapter={...adapter,simulated:false};
    const realRuntime={...runtime,oauthAdapters:{gmail:realAdapter}};
    const secondStart=await handleIntegrations(new Request('https://cabms.example/api',{method:'POST',body:JSON.stringify({connection_id:'oauth-conn'})}),
      {DB:db,ENVIRONMENT:'test'} as any,'business-a',['oauth','gmail','start'],'req-start-2',auth as any,realRuntime);
    const secondState=new URL((await secondStart.json() as {authorization_url:string}).authorization_url).searchParams.get('state');
    await db.prepare(`UPDATE integration_connections SET provider_account_id='different-account' WHERE connection_id='oauth-conn'`).run();
    const mismatched=await handleIntegrations(new Request('https://cabms.example/api',{method:'POST',body:JSON.stringify({state:secondState,code:'fake-code'})}),
      {DB:db,ENVIRONMENT:'test'} as any,'business-a',['oauth','gmail','callback'],'req-callback-2',auth as any,realRuntime);
    assert.equal(mismatched.status,403);
    assert.equal((await db.prepare(`SELECT envelope FROM integration_credentials WHERE connection_id='oauth-conn'`).first<{envelope:string}>())?.envelope,'original-envelope');
  });

  it('rotates OAuth credential envelopes to the active synthetic key after callback', async () => {
    const db=createLocalD1Database();
    await db.exec(`CREATE TABLE workspaces(id TEXT PRIMARY KEY); CREATE TABLE users(id TEXT PRIMARY KEY,disabled INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE workspace_memberships(workspace_id TEXT,user_id TEXT,role TEXT,membership_status TEXT);
      CREATE TABLE user_identity_mappings(user_id TEXT,provider_id TEXT,provider_subject_id TEXT,firebase_project_id TEXT);
      CREATE TABLE g01_environment_identity(singleton INTEGER,firebase_project_id TEXT);
      CREATE TABLE privileged_identity_approvals(user_id TEXT,workspace_id TEXT,role TEXT,provider_id TEXT,provider_subject_id TEXT,revoked_at TEXT);
      CREATE TABLE g01_protected_firebase_admins(user_id TEXT,provider_id TEXT,provider_subject_id TEXT,generation INTEGER,operation_id TEXT,firebase_project_id TEXT);
      CREATE TABLE g01_protected_admin_pair_completions(generation INTEGER,operation_id TEXT,firebase_project_id TEXT);`);
    await db.exec(migration);
    await db.exec(`INSERT INTO users(id) VALUES ('admin'); INSERT INTO workspaces VALUES ('business-a');
      INSERT INTO g01_environment_identity VALUES (1,'project');
      INSERT INTO user_identity_mappings VALUES ('admin','firebase','subject','project');
      INSERT INTO workspace_memberships VALUES ('business-a','admin','super_admin','ACTIVE');
      INSERT INTO privileged_identity_approvals VALUES ('admin','business-a','super_admin','firebase','subject',NULL);
      INSERT INTO g01_protected_firebase_admins VALUES ('admin','firebase','subject',1,'op','project');
      INSERT INTO g01_protected_admin_pair_completions VALUES (1,'op','project');
      INSERT INTO integration_connections(connection_id,provider,state,revision,created_at_ms,updated_at_ms,authorized_workspace_id,authorized_by_user_id,updated_by_user_id)
      VALUES ('rotate-conn','gmail','REAUTH_REQUIRED',1,1,1,'business-a','admin','admin');`);
    const oldKey=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
    const newKey=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
    const keys=new Map([['old-key',oldKey],['new-key',newKey]]);
    const adapter={provider:'gmail' as const,redirectUri:'https://cabms.example/callback',requiredScopes:['openid'],configDigest:'cfg',simulated:false,
      authorizationUrl:async({state,codeChallenge,redirectUri,scopes}:{state:string;codeChallenge:string;redirectUri:string;scopes:readonly string[]})=>{
        const url=new URL('https://accounts.google.com/o/oauth2/v2/auth'); url.searchParams.set('response_type','code'); url.searchParams.set('state',state);
        url.searchParams.set('redirect_uri',redirectUri); url.searchParams.set('code_challenge',codeChallenge); url.searchParams.set('code_challenge_method','S256'); url.searchParams.set('scope',scopes.join(' ')); return url.toString();
      },exchange:async()=>({accessToken:'synthetic-access-token',refreshToken:'synthetic-refresh-token',scopes:['openid'],providerAccountId:'synthetic-account'})};
    const auth={authenticateRequest:async()=>({userId:'admin',providerSubjectId:'subject'})};
    const base={resolveKey:async(id:string)=>keys.get(id)??null,oauthAdapters:{gmail:adapter}};
    const start=await handleIntegrations(new Request('https://cabms.example/api',{method:'POST',body:JSON.stringify({connection_id:'rotate-conn'})}),
      {DB:db,ENVIRONMENT:'test'} as any,'business-a',['oauth','gmail','start'],'req-rotate-start',auth as any,{...base,activeKeyId:'old-key'});
    assert.equal(start.status,201);
    const state=new URL((await start.json() as {authorization_url:string}).authorization_url).searchParams.get('state')!;
    const callback=await handleIntegrations(new Request('https://cabms.example/api',{method:'POST',body:JSON.stringify({state,code:'synthetic-code'})}),
      {DB:db,ENVIRONMENT:'test'} as any,'business-a',['oauth','gmail','callback'],'req-rotate-callback',auth as any,{...base,activeKeyId:'new-key'});
    assert.equal(callback.status,200);
    const stored=await db.prepare(`SELECT key_id,envelope FROM integration_credentials WHERE connection_id='rotate-conn' AND purpose='oauth-token'`).first<{key_id:string;envelope:string}>();
    assert.equal(stored?.key_id,'new-key');
    const context={environment:'test' as const,provider:'gmail' as const,connectionId:'rotate-conn',purpose:'oauth-token' as const,version:1 as const};
    const plaintext=await decryptCredential(stored!.envelope,newKey,'new-key',context);
    assert.deepEqual(JSON.parse(plaintext),{access_token:'synthetic-access-token',refresh_token:'synthetic-refresh-token',scopes:['openid'],provider_account_id:'synthetic-account'});
    await assert.rejects(decryptCredential(stored!.envelope,oldKey,'old-key',context));

    // Deterministically hold callback exchange after its durable claim, then
    // race refresh. Exactly one provider operation may begin for this connection.
    let releaseExchange!:()=>void; let exchangeEntered!:()=>void;
    const entered=new Promise<void>(resolve=>{exchangeEntered=resolve;});
    const gate=new Promise<void>(resolve=>{releaseExchange=resolve;});
    let exchangeCalls=0; let refreshCalls=0;
    const overlappingAdapter={...adapter,exchange:async()=>{exchangeCalls++;exchangeEntered();await gate;return {accessToken:'synthetic-access-2',refreshToken:'synthetic-refresh-2',scopes:['openid'],providerAccountId:'synthetic-account'};},
      refresh:async()=>{refreshCalls++;return {accessToken:'synthetic-refresh-access',refreshToken:'synthetic-refresh-next',scopes:['openid'],providerAccountId:'synthetic-account'};}};
    const secondStart=await handleIntegrations(new Request('https://cabms.example/api',{method:'POST',body:JSON.stringify({connection_id:'rotate-conn'})}),
      {DB:db,ENVIRONMENT:'test'} as any,'business-a',['oauth','gmail','start'],'req-overlap-start',auth as any,{...base,activeKeyId:'new-key',oauthAdapters:{gmail:overlappingAdapter}});
    const secondState=new URL((await secondStart.json() as {authorization_url:string}).authorization_url).searchParams.get('state')!;
    const callbackPending=handleIntegrations(new Request('https://cabms.example/api',{method:'POST',body:JSON.stringify({state:secondState,code:'synthetic-code'})}),
      {DB:db,ENVIRONMENT:'test'} as any,'business-a',['oauth','gmail','callback'],'req-overlap-callback',auth as any,{...base,activeKeyId:'new-key',oauthAdapters:{gmail:overlappingAdapter}});
    await entered;
    const duringStatus=await handleIntegrations(new Request('https://cabms.example/api'),{DB:db,ENVIRONMENT:'test'} as any,'business-a',
      ['connections','rotate-conn','status'],'req-overlap-status',auth as any,{...base,activeKeyId:'new-key'});
    assert.equal((await duringStatus.json() as {provider_operation_status:string}).provider_operation_status,'IN_FLIGHT_OR_UNCERTAIN',
      'a stranded claim cannot present as an unqualified healthy status');
    const overlappingStart=await handleIntegrations(new Request('https://cabms.example/api',{method:'POST',body:JSON.stringify({connection_id:'rotate-conn'})}),
      {DB:db,ENVIRONMENT:'test'} as any,'business-a',['oauth','gmail','start'],'req-overlap-start-during-call',auth as any,{...base,activeKeyId:'new-key',oauthAdapters:{gmail:overlappingAdapter}});
    const overlappingState=new URL((await overlappingStart.json() as {authorization_url:string}).authorization_url).searchParams.get('state')!;
    const concurrentCallback=await handleIntegrations(new Request('https://cabms.example/api',{method:'POST',body:JSON.stringify({state:overlappingState,code:'second-synthetic-code'})}),
      {DB:db,ENVIRONMENT:'test'} as any,'business-a',['oauth','gmail','callback'],'req-overlap-second-callback',auth as any,{...base,activeKeyId:'new-key',oauthAdapters:{gmail:overlappingAdapter}});
    assert.equal(concurrentCallback.status,403,'fresh consent created before uncertainty cannot steal an in-flight claim');
    const refreshResponse=await handleIntegrations(new Request('https://cabms.example/api',{method:'POST'}),
      {DB:db,ENVIRONMENT:'test'} as any,'business-a',['connections','rotate-conn','refresh'],'req-overlap-refresh',auth as any,{...base,activeKeyId:'new-key',oauthAdapters:{gmail:overlappingAdapter}});
    assert.equal(refreshResponse.status,409);
    assert.equal(refreshCalls,0,'losing refresh must not call provider');
    releaseExchange();
    assert.equal((await callbackPending).status,200);
    assert.equal(exchangeCalls+refreshCalls,1,'overlap must make at most one provider call');
    assert.deepEqual((await db.prepare(`SELECT event_type FROM integration_provider_operation_events WHERE connection_id='rotate-conn' ORDER BY rowid`).all<{event_type:string}>()).results.map(row=>row.event_type),['CLAIMED','SUCCEEDED','CLAIMED','SUCCEEDED']);

    await db.prepare(`INSERT INTO integration_connections(connection_id,provider,state,revision,created_at_ms,updated_at_ms,authorized_workspace_id,authorized_by_user_id,updated_by_user_id)
      VALUES ('no-refresh','gmail','REAUTH_REQUIRED',1,1,1,'business-a','admin','admin'),('wrong-provider','gmail','REAUTH_REQUIRED',1,1,1,'business-a','admin','admin')`).run();
    const wrongProviderEnvelope=await encryptCredential(JSON.stringify({refresh_token:'synthetic-old-refresh'}),oldKey,'old-key',
      {environment:'test',provider:'google_calendar',connectionId:'wrong-provider',purpose:'oauth-token',version:1});
    await db.prepare(`INSERT INTO integration_credentials(connection_id,purpose,revision,key_id,envelope,request_id,created_at_ms,updated_at_ms,updated_by_user_id)
      VALUES ('wrong-provider','oauth-token',1,'old-key',?,'seed',1,1,'admin')`).bind(wrongProviderEnvelope).run();
    const noRefreshAdapter={...adapter,exchange:async()=>({accessToken:'synthetic-access-token',scopes:['openid'],providerAccountId:'synthetic-no-refresh'})};
    const noRefreshRuntime={...base,activeKeyId:'new-key',oauthAdapters:{gmail:noRefreshAdapter}};
    const noRefreshStart=await handleIntegrations(new Request('https://cabms.example/api',{method:'POST',body:JSON.stringify({connection_id:'no-refresh'})}),
      {DB:db,ENVIRONMENT:'test'} as any,'business-a',['oauth','gmail','start'],'req-no-refresh-start',auth as any,noRefreshRuntime);
    const noRefreshState=new URL((await noRefreshStart.json() as {authorization_url:string}).authorization_url).searchParams.get('state')!;
    const noRefresh=await handleIntegrations(new Request('https://cabms.example/api',{method:'POST',body:JSON.stringify({state:noRefreshState,code:'synthetic-code'})}),
      {DB:db,ENVIRONMENT:'test'} as any,'business-a',['oauth','gmail','callback'],'req-no-refresh-callback',auth as any,noRefreshRuntime);
    assert.equal(noRefresh.status,403);
    assert.equal((await db.prepare(`SELECT COUNT(*) AS count FROM integration_credentials WHERE connection_id='no-refresh'`).first<{count:number}>())?.count,0);
    const wrongStart=await handleIntegrations(new Request('https://cabms.example/api',{method:'POST',body:JSON.stringify({connection_id:'wrong-provider'})}),
      {DB:db,ENVIRONMENT:'test'} as any,'business-a',['oauth','gmail','start'],'req-wrong-provider-start',auth as any,noRefreshRuntime);
    const wrongState=new URL((await wrongStart.json() as {authorization_url:string}).authorization_url).searchParams.get('state')!;
    const wrongProvider=await handleIntegrations(new Request('https://cabms.example/api',{method:'POST',body:JSON.stringify({state:wrongState,code:'synthetic-code'})}),
      {DB:db,ENVIRONMENT:'test'} as any,'business-a',['oauth','gmail','callback'],'req-wrong-provider-callback',auth as any,noRefreshRuntime);
    assert.equal(wrongProvider.status,403);
    let rejectedAdapterCalls=0;
    const rejectedAdapter={...noRefreshAdapter,exchange:async()=>{rejectedAdapterCalls++;throw new Error('synthetic user denied consent');}};
    const rejectedStart=await handleIntegrations(new Request('https://cabms.example/api',{method:'POST',body:JSON.stringify({connection_id:'no-refresh'})}),
      {DB:db,ENVIRONMENT:'test'} as any,'business-a',['oauth','gmail','start'],'req-rejected-start',auth as any,{...noRefreshRuntime,oauthAdapters:{gmail:rejectedAdapter}});
    const rejectedState=new URL((await rejectedStart.json() as {authorization_url:string}).authorization_url).searchParams.get('state')!;
    const rejected=await handleIntegrations(new Request('https://cabms.example/api',{method:'POST',body:JSON.stringify({state:rejectedState,code:'synthetic-denied'})}),
      {DB:db,ENVIRONMENT:'test'} as any,'business-a',['oauth','gmail','callback'],'req-rejected-callback',auth as any,{...noRefreshRuntime,oauthAdapters:{gmail:rejectedAdapter}});
    assert.equal(rejected.status,403,'a later callback is denied while the prior uncertain provider claim remains fenced');
    assert.equal(rejectedAdapterCalls,0,'the fenced callback must not make another provider call');
    assert.equal((await db.prepare(`SELECT COUNT(*) AS count FROM integration_credentials WHERE connection_id='no-refresh'`).first<{count:number}>())?.count,0,
      'the denied callback must not create or replace credentials');
    assert.ok(await db.prepare(`SELECT operation_id FROM integration_provider_operation_claims WHERE connection_id='no-refresh'`).first(),
      'the earlier uncertain provider claim remains durable');

    const unavailable=await handleIntegrations(new Request('https://cabms.example/api',{method:'POST',body:JSON.stringify({connection_id:'rotate-conn'})}),
      {DB:db,ENVIRONMENT:'test'} as any,'business-a',['oauth','gmail','start'],'req-rotate-no-key',auth as any,{...base,activeKeyId:'missing-key'});
    assert.equal(unavailable.status,503);
  });

  it('binds callback behavior to the stored session mode and rejects expiry before completion', async () => {
    const db=createLocalD1Database();
    await db.exec(`CREATE TABLE workspaces(id TEXT PRIMARY KEY); CREATE TABLE users(id TEXT PRIMARY KEY,disabled INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE workspace_memberships(workspace_id TEXT,user_id TEXT,role TEXT,membership_status TEXT);
      CREATE TABLE user_identity_mappings(user_id TEXT,provider_id TEXT,provider_subject_id TEXT,firebase_project_id TEXT);
      CREATE TABLE g01_environment_identity(singleton INTEGER,firebase_project_id TEXT);
      CREATE TABLE privileged_identity_approvals(user_id TEXT,workspace_id TEXT,role TEXT,provider_id TEXT,provider_subject_id TEXT,revoked_at TEXT);
      CREATE TABLE g01_protected_firebase_admins(user_id TEXT,provider_id TEXT,provider_subject_id TEXT,generation INTEGER,operation_id TEXT,firebase_project_id TEXT);
      CREATE TABLE g01_protected_admin_pair_completions(generation INTEGER,operation_id TEXT,firebase_project_id TEXT);`);
    await db.exec(migration);
    await db.exec(`INSERT INTO users(id) VALUES ('admin'); INSERT INTO workspaces VALUES ('business-a');
      INSERT INTO g01_environment_identity VALUES (1,'project');
      INSERT INTO user_identity_mappings VALUES ('admin','firebase','subject','project');
      INSERT INTO workspace_memberships VALUES ('business-a','admin','super_admin','ACTIVE');
      INSERT INTO privileged_identity_approvals VALUES ('admin','business-a','super_admin','firebase','subject',NULL);
      INSERT INTO g01_protected_firebase_admins VALUES ('admin','firebase','subject',1,'op','project');
      INSERT INTO g01_protected_admin_pair_completions VALUES (1,'op','project');
      INSERT INTO integration_connections(connection_id,provider,state,revision,created_at_ms,updated_at_ms,authorized_workspace_id,authorized_by_user_id,updated_by_user_id)
      VALUES ('oauth-conn','gmail','REAUTH_REQUIRED',1,1,1,'business-a','admin','admin');`);
    const key=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
    const adapter={provider:'gmail' as const,redirectUri:'https://cabms.example/callback',requiredScopes:['openid'],configDigest:'cfg',simulated:true,
      authorizationUrl:async({state,codeChallenge,redirectUri,scopes}:{state:string;codeChallenge:string;redirectUri:string;scopes:readonly string[]})=>{
        const url=new URL('https://accounts.google.com/o/oauth2/v2/auth'); url.searchParams.set('response_type','code'); url.searchParams.set('state',state);
        url.searchParams.set('redirect_uri',redirectUri); url.searchParams.set('code_challenge',codeChallenge); url.searchParams.set('code_challenge_method','S256'); url.searchParams.set('scope',scopes.join(' ')); return url.toString();
      }, exchange:async()=>({accessToken:'fake',scopes:['openid'],providerAccountId:'acct'})};
    const auth={authenticateRequest:async()=>({userId:'admin',providerSubjectId:'subject'})};
    const runtime={resolveKey:async()=>key,activeKeyId:'test-key',oauthAdapters:{gmail:adapter}};
    const start=await handleIntegrations(new Request('https://cabms.example/api',{method:'POST',body:JSON.stringify({connection_id:'oauth-conn'})}),
      {DB:db,ENVIRONMENT:'test'} as any,'business-a',['oauth','gmail','start'],'req-start',auth as any,runtime);
    const url=new URL((await start.json() as {authorization_url:string}).authorization_url); const state=url.searchParams.get('state')!;
    const realAdapter={...adapter,simulated:false};
    const result=await handleIntegrations(new Request('https://cabms.example/api',{method:'POST',body:JSON.stringify({state,code:'code'})}),
      {DB:db,ENVIRONMENT:'test'} as any,'business-a',['oauth','gmail','callback'],'req-cb',auth as any,{...runtime,oauthAdapters:{gmail:realAdapter}});
    assert.equal(result.status,403);
    assert.equal((await db.prepare(`SELECT COUNT(*) AS count FROM integration_credentials`).first<{count:number}>())?.count,0);
    const expiredState='synthetic-expired-state';
    const digestBytes=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(expiredState)));
    const stateDigest=btoa(String.fromCharCode(...digestBytes)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
    await db.prepare(`INSERT INTO integration_oauth_sessions(session_id,workspace_id,connection_id,provider,actor_user_id,state_digest,config_digest,simulated,pkce_verifier_envelope,expires_at_ms,created_at_ms)
      VALUES ('expired-session','business-a','oauth-conn','gmail','admin',?,'cfg',1,'unneeded',1,0)`).bind(stateDigest).run();
    const expired=await handleIntegrations(new Request('https://cabms.example/api',{method:'POST',body:JSON.stringify({state:expiredState,code:'code'})}),
      {DB:db,ENVIRONMENT:'test'} as any,'business-a',['oauth','gmail','callback'],'req-expired-callback',auth as any,runtime);
    assert.equal(expired.status,403);
  });

  it('enforces mapping create version zero, dual-workspace authority, and stale CAS', async () => {
    const db=createLocalD1Database();
    await db.exec(`CREATE TABLE workspaces(id TEXT PRIMARY KEY); CREATE TABLE users(id TEXT PRIMARY KEY,disabled INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE workspace_memberships(workspace_id TEXT,user_id TEXT,role TEXT,membership_status TEXT);
      CREATE TABLE user_identity_mappings(user_id TEXT,provider_id TEXT,provider_subject_id TEXT,firebase_project_id TEXT);
      CREATE TABLE g01_environment_identity(singleton INTEGER,firebase_project_id TEXT);
      CREATE TABLE privileged_identity_approvals(user_id TEXT,workspace_id TEXT,role TEXT,provider_id TEXT,provider_subject_id TEXT,revoked_at TEXT);
      CREATE TABLE g01_protected_firebase_admins(user_id TEXT,provider_id TEXT,provider_subject_id TEXT,generation INTEGER,operation_id TEXT,firebase_project_id TEXT);
      CREATE TABLE g01_protected_admin_pair_completions(generation INTEGER,operation_id TEXT,firebase_project_id TEXT);`);
    await db.exec(migration);
    await db.exec(`INSERT INTO users(id) VALUES ('admin'); INSERT INTO workspaces VALUES ('business-a'),('business-b'),('business-c'),('business-d');
      INSERT INTO g01_environment_identity VALUES (1,'project');
      INSERT INTO user_identity_mappings VALUES ('admin','firebase','subject','project');
      INSERT INTO workspace_memberships VALUES ('business-a','admin','super_admin','ACTIVE'),('business-b','admin','super_admin','ACTIVE'),('business-c','admin','super_admin','ACTIVE'),('business-d','admin','super_admin','ACTIVE');
      INSERT INTO privileged_identity_approvals VALUES ('admin','business-a','super_admin','firebase','subject',NULL),('admin','business-b','super_admin','firebase','subject',NULL),('admin','business-c','super_admin','firebase','subject',NULL),('admin','business-d','super_admin','firebase','subject',NULL);
      INSERT INTO g01_protected_firebase_admins VALUES ('admin','firebase','subject',1,'op','project');
      INSERT INTO g01_protected_admin_pair_completions VALUES (1,'op','project');
      INSERT INTO integration_connections(connection_id,provider,state,revision,created_at_ms,updated_at_ms,authorized_workspace_id,authorized_by_user_id,updated_by_user_id)
      VALUES ('conn','google_calendar','REAUTH_REQUIRED',1,1,1,'business-a','admin','admin');`);
    const base={actorUserId:'admin',actorSubjectId:'subject',provider:'google_calendar' as const,kind:'calendar_target' as const,
      resourceId:'calendar-a',label:'A',connectionId:'conn',enabled:true,nowMs:10};
    assert.equal(await saveIntegrationMapping(db,{...base,workspaceId:'business-a',expectedVersion:4}),false);
    assert.equal(await saveIntegrationMapping(db,{...base,workspaceId:'business-a',expectedVersion:0}),true);
    assert.equal(await saveIntegrationMapping(db,{...base,workspaceId:'business-a',expectedVersion:0}),false);
    assert.equal(await saveIntegrationMapping(db,{...base,workspaceId:'business-b',expectedVersion:0}),true);
    assert.equal(await saveIntegrationMapping(db,{...base,workspaceId:'business-b',expectedVersion:0}),false);
    const visibleConnections=await listIntegrationConnections(db,{workspaceId:'business-b',actorUserId:'admin',actorSubjectId:'subject'});
    assert.equal(visibleConnections.some(row=>row.connection_id==='conn'),true);
    assert.equal(Object.hasOwn(visibleConnections[0] ?? {},'provider_account_id'),false);
    const listMappings=()=>listIntegrationMappings(db,{workspaceId:'business-b',actorUserId:'admin',actorSubjectId:'subject'});
    const rows=await listMappings();
    assert.equal(rows[0]?.connection_state,'REAUTH_REQUIRED');
    assert.equal(rows[0]?.provider_operation_status,'NONE');
    assert.equal(rows[0]?.version,1);
    await db.exec(`UPDATE integration_connections SET state='ACTIVE' WHERE connection_id='conn';
      INSERT INTO integration_provider_operation_claims(connection_id,operation_id,operation_type,workspace_id,actor_user_id,actor_subject_id,connection_revision,claimed_at_ms)
        VALUES('conn','mapping-operation-A','OAUTH_EXCHANGE','business-a','admin','subject',2,20);`);
    const uncertainMapping=(await listMappings())[0];
    assert.equal(uncertainMapping?.provider_operation_status,'IN_FLIGHT_OR_UNCERTAIN');
    assert.equal(uncertainMapping?.provider_operation_id,'mapping-operation-A');
    assert.equal(uncertainMapping?.provider_operation_claimed_at_ms,20);
    assert.equal(uncertainMapping?.connection_state,'REAUTH_REQUIRED','a durable operation claim must never appear as verified ACTIVE');
    await db.exec(`DELETE FROM integration_provider_operation_claims WHERE connection_id='conn';`);
    await db.exec(`UPDATE integration_connections SET state='DISCONNECTED' WHERE connection_id='conn';
      INSERT INTO integration_connections(connection_id,provider,state,revision,created_at_ms,updated_at_ms,authorized_workspace_id,authorized_by_user_id,updated_by_user_id)
      VALUES ('replacement','google_calendar','ACTIVE',1,2,2,'business-a','admin','admin');`);
    const repairable=await listMappings();
    assert.equal(repairable[0]?.connection_state,'DISCONNECTED');
    assert.equal(await saveIntegrationMapping(db,{...base,workspaceId:'business-b',expectedVersion:1,enabled:true}),false,
      'disconnected connection cannot remain enabled');
    assert.equal(await saveIntegrationMapping(db,{...base,workspaceId:'business-b',expectedVersion:1,enabled:false}),true,
      'current authorized mapping can be disabled without changing connection');
    const disabledMapping=(await listMappings())[0];
    assert.equal(disabledMapping?.enabled,false);
    assert.equal(disabledMapping?.connection_id,'conn');
    assert.equal(await saveIntegrationMapping(db,{...base,workspaceId:'business-c',expectedVersion:0,enabled:false}),false,
      'disconnected connection cannot be introduced even as a disabled mapping');
    assert.equal(await saveIntegrationMapping(db,{...base,connectionId:'replacement',workspaceId:'business-b',expectedVersion:2}),true);
    assert.equal((await listMappings())[0]?.version,3);
    await db.exec(`UPDATE users SET disabled=1 WHERE id='admin';`);
    assert.equal(await saveIntegrationMapping(db,{...base,workspaceId:'business-d',expectedVersion:0}),false);
    await db.exec(`UPDATE users SET disabled=0 WHERE id='admin'; UPDATE workspace_memberships SET membership_status='REVOKED' WHERE workspace_id='business-a' AND user_id='admin';`);
    assert.equal(await saveIntegrationMapping(db,{...base,workspaceId:'business-d',expectedVersion:0}),false);
    assert.equal((await listIntegrationConnections(db,{workspaceId:'business-b',actorUserId:'admin',actorSubjectId:'subject'})).some(row=>row.connection_id==='conn'),false);
  });
});
