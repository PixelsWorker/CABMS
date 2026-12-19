import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Env } from '../backend/types.ts';
import { authorizeWorkspaceAccess, type AuthenticationService } from '../backend/workers/auth.ts';
import { handleWorkspaceUserManagement, requestWorkspaceAccess } from '../backend/workers/routes/userManagement.ts';
import { createLocalD1Database } from '../backend/db/d1.ts';
import { runLocalMigrations } from '../backend/db/migrate.ts';
import { createWorker } from '../backend/index.ts';
import crypto from 'node:crypto';
import { signProtectedAdminPairManifest } from '../scripts/p0/approvalManifest.ts';
import { runModeAProtectedAdminPairEnrollment, reconcileProtectedAdminPairBootstrap } from '../scripts/p0/protectedAdminPairCli.ts';
import { createAuthenticationService } from '../backend/workers/auth.ts';
import { createFirebaseFixture } from './support/firebaseTokens.ts';

const noDatabase = { prepare() { throw new Error('database must not be reached'); } } as unknown as Env['DB'];
const auth = {
  decodeAndValidateToken: async () => null,
  checkFirebaseAccountStatus: async () => ({ valid: false }),
  authenticateRequest: async () => null,
} as unknown as AuthenticationService;

test('access request rejects an uncredentialed malformed request before Firebase or D1 access', async () => {
  const response = await createWorker(auth).fetch(
    new Request('https://cabms.invalid/api/v1/access-requests', { method: 'POST', body: '{}' }),
    { DB: noDatabase, ENVIRONMENT:'test' } as Env,
  );
  assert.equal(response.status, 400);
  assert.equal((await response.json() as { code: string }).code, 'INVALID_ACCESS_REQUEST');
});

test('workspace user management denies unauthenticated callers before querying membership or users', async () => {
  const response = await handleWorkspaceUserManagement(
    new Request('https://cabms.invalid/api/v1/workspaces/ws_test/user-management'),
    { DB: noDatabase } as Env,
    auth,
    'ws_test',
    'list',
    'req_test',
  );
  assert.equal(response.status, 401);
});

test('verified access request, explicit admin approval, role/status audit and cross-workspace denial use disposable D1', async () => {
  const db = createLocalD1Database() as ReturnType<typeof createLocalD1Database> & { getSqliteHandle(): { close(): void } };
  try {
    await runLocalMigrations(db, { disposableTest: true });
    await db.batch([
      db.prepare(`INSERT INTO users(id,email,display_name,created_at,updated_at,disabled) VALUES
        ('pair_a','pair-a@example.invalid','Pair A','now','now',0),('pair_b','pair-b@example.invalid','Pair B','now','now',0),
        ('actor_owner','owner@example.invalid','Owner','now','now',0)`),
      db.prepare(`INSERT INTO user_identity_mappings(id,user_id,provider_id,provider_subject_id,created_at)
        VALUES('legacy_map_pair_a','pair_a','firebase','legacy_uid_never_copied','now')`),
    ]);
    const scope = '["solarcell"]';
    await db.prepare(`INSERT INTO workspace_memberships(id,workspace_id,user_id,role,created_at,updated_at,membership_status)
      VALUES('mem_owner','solarcell','actor_owner','owner_admin','now','now','ACTIVE')`).run();
    await db.prepare(`INSERT INTO privileged_identity_approvals(id,user_id,provider_id,provider_subject_id,workspace_id,role,granted_at,granted_by)
      VALUES('approve_owner','actor_owner','firebase','uid_owner','solarcell','owner_admin','now','fixture')`).run();
    const pairKeys=crypto.generateKeyPairSync('ed25519');
    const issuedAt=new Date(Date.now()-1000).toISOString();
    const manifest={operation_id:'op_pair',nonce:'nonce_pair',audit_reference:'pair-audit-ref',operation_kind:'BOOTSTRAP' as const,
      generation:1 as const,target_id:'local-disposable-test',firebase_project_id:'cabms-test',owner_authorization_reference:'owner-proof',
      operator_uid:'owner-offline',slot_1_user_id:'pair_a',slot_1_uid:'uid_pair_a',slot_2_user_id:'pair_b',slot_2_uid:'uid_pair_b',workspace_scope:scope,
      permitted_action:'bootstrap_protected_admin_pair' as const,issued_at:issuedAt,expires_at:new Date(Date.now()+5*60_000).toISOString(),
      signing_key_id:'synthetic-pair-key'};
    const signed=signProtectedAdminPairManifest(manifest,pairKeys.privateKey);
    const trustedPairKeys={ 'synthetic-pair-key':pairKeys.publicKey };
    const pairExpect={targetId:'local-disposable-test',firebaseProjectId:'cabms-test',operatorUid:'owner-offline'};
    await assert.rejects(runModeAProtectedAdminPairEnrollment(db,{...signed,signature_bytes:'invalid-signature'},trustedPairKeys,pairExpect,{dryRun:true}),/signature invalid/i);
    await assert.rejects(runModeAProtectedAdminPairEnrollment(db,signed,{ 'synthetic-pair-key':crypto.generateKeyPairSync('ed25519').publicKey },pairExpect,{dryRun:true}),/signature invalid/i);
    await assert.rejects(runModeAProtectedAdminPairEnrollment(db,signed,trustedPairKeys,{...pairExpect,targetId:'wrong-target'},{dryRun:true}),/target\/project\/operator mismatch/i);
    await assert.rejects(runModeAProtectedAdminPairEnrollment(db,signed,trustedPairKeys,{...pairExpect,firebaseProjectId:'wrong-project'},{dryRun:true}),/target\/project\/operator mismatch/i);
    const expired=signProtectedAdminPairManifest({...manifest,operation_id:'op_expired',nonce:'nonce_expired',audit_reference:'expired-proof',
      issued_at:new Date(Date.now()-10*60_000).toISOString(),expires_at:new Date(Date.now()-5*60_000).toISOString()},pairKeys.privateKey);
    await assert.rejects(runModeAProtectedAdminPairEnrollment(db,expired,trustedPairKeys,pairExpect,{dryRun:true}),/time window is invalid/i);
    const preview=await runModeAProtectedAdminPairEnrollment(db,signed,trustedPairKeys,pairExpect,{dryRun:true});
    assert.equal(preview.status,'DRY_RUN');
    assert.equal((await db.prepare('SELECT count(*) AS n FROM g01_protected_admin_pair_operations').first<{n:number}>())?.n,0);
    await assert.rejects(runModeAProtectedAdminPairEnrollment(db,signed,trustedPairKeys,pairExpect,{apply:true}),/TARGET_CONFIRMATION_MISMATCH/);
    const applied=await runModeAProtectedAdminPairEnrollment(db,signed,trustedPairKeys,pairExpect,{apply:true,confirmedTargetId:'local-disposable-test'});
    assert.equal(applied.status,'SUCCESS');
    assert.equal((await reconcileProtectedAdminPairBootstrap(db,signed,trustedPairKeys,pairExpect)).status,'COMMITTED');
    await assert.rejects(runModeAProtectedAdminPairEnrollment(db,signed,trustedPairKeys,pairExpect,{apply:true,confirmedTargetId:'local-disposable-test'}),/TARGET_NOT_EMPTY/);
    assert.equal((await db.prepare(`SELECT count(*) AS n FROM user_identity_mappings
      WHERE provider_subject_id='legacy_uid_never_copied' AND firebase_project_id IS NULL`).first<{n:number}>())?.n,1);
    assert.equal((await db.prepare(`SELECT count(*) AS n FROM user_identity_mappings
      WHERE user_id='pair_a' AND provider_subject_id='uid_pair_a' AND firebase_project_id='cabms-test'`).first<{n:number}>())?.n,1);
    await assert.rejects(db.prepare(`UPDATE user_identity_mappings SET firebase_project_id='other-project' WHERE provider_subject_id='uid_pair_a'`).run(),
      /FIREBASE_IDENTITY_MAPPING_IMMUTABLE/);
    await db.prepare(`INSERT INTO user_identity_mappings(id,user_id,provider_id,provider_subject_id,created_at,firebase_project_id)
      VALUES('map_owner','actor_owner','firebase','uid_owner','now','cabms-test')`).run();
    await assert.rejects(db.prepare(`UPDATE g01_environment_identity SET firebase_project_id='other-project' WHERE singleton=1`).run(),
      /FIREBASE_PROJECT_IDENTITY_IMMUTABLE/);
    const firebase=await createFirebaseFixture();
    const projectAuth=createAuthenticationService(firebase.transport);
    const pairToken=await firebase.token('uid_pair_a','pair-a@example.invalid');
    const authenticatedPair=await projectAuth.authenticateRequest(db,new Request('https://cabms.invalid/api/v1/auth/me',{headers:{Authorization:`Bearer ${pairToken}`}}),
      {DB:db,FIREBASE_PROJECT_ID:'cabms-test',ENVIRONMENT:'test'} as Env);
    assert.equal(authenticatedPair?.userId,'pair_a');
    const wrongProject=await projectAuth.authenticateRequest(db,new Request('https://cabms.invalid/api/v1/auth/me',{headers:{Authorization:`Bearer ${pairToken}`}}),
      {DB:db,FIREBASE_PROJECT_ID:'other-project',ENVIRONMENT:'test'} as Env);
    assert.equal(wrongProject,null);
    const legacyToken=await firebase.token('legacy_uid_never_copied','pair-a@example.invalid');
    const legacyMapping=await projectAuth.authenticateRequest(db,new Request('https://cabms.invalid/api/v1/auth/me',{headers:{Authorization:`Bearer ${legacyToken}`}}),
      {DB:db,FIREBASE_PROJECT_ID:'cabms-test',ENVIRONMENT:'test'} as Env);
    assert.equal(legacyMapping,null);
    const requesterAuth = {
      decodeAndValidateToken: async () => ({ uid:'uid_requester',email:'requester@example.invalid',emailVerified:true,name:'Requester',
        exp:9999999999,iat:1,authTime:1,iss:'https://securetoken.google.com/cabms-test',aud:'cabms-test' }),
    } as unknown as AuthenticationService;
    const env = { DB: db, FIREBASE_PROJECT_ID:'cabms-test', ENVIRONMENT:'test' } as Env;
    const requested = await requestWorkspaceAccess(new Request('https://cabms.invalid/api/v1/access-requests', {
      method:'POST',headers:{Authorization:'Bearer synthetic'},body:JSON.stringify({workspace_id:'solarcell',requested_role:'office_staff'}),
    }),env,requesterAuth,'req_access');
    assert.equal(requested.status,202);
    const requestBody=await requested.json() as {request_id:string};
    assert.equal((await db.prepare(`SELECT count(*) AS n FROM users WHERE id='uid_requester'`).first<{n:number}>())?.n,0);
    assert.equal((await db.prepare(`SELECT count(*) AS n FROM user_management_audit_events WHERE event_type='ACCESS_REQUESTED'`).first<{n:number}>())?.n,1);
    const adminAuth={authenticateRequest:async()=>({userId:'actor_owner',email:'owner@example.invalid',displayName:'Owner',providerId:'firebase',providerSubjectId:'uid_owner'})} as unknown as AuthenticationService;
    const review=await handleWorkspaceUserManagement(new Request('https://cabms.invalid/review',{method:'POST',body:JSON.stringify({decision:'approve',role:'office_staff'})}),
      env,adminAuth,'solarcell','review','req_review',requestBody.request_id);
    assert.equal(review.status,200,JSON.stringify(await review.clone().json()));
    assert.equal((await db.prepare(`SELECT count(*) AS n FROM user_management_audit_events WHERE event_type='ACCESS_APPROVED'`).first<{n:number}>())?.n,1);
    const duplicate=await requestWorkspaceAccess(new Request('https://cabms.invalid/api/v1/access-requests',{method:'POST',headers:{Authorization:'Bearer synthetic'},
      body:JSON.stringify({workspace_id:'smart_home'})}),env,requesterAuth,'req_duplicate');
    assert.equal(duplicate.status,409);
    const requestForeign=await handleWorkspaceUserManagement(new Request('https://cabms.invalid/review',{method:'POST',body:JSON.stringify({decision:'reject'})}),
      env,adminAuth,'smart_home','review','req_cross',requestBody.request_id);
    assert.equal(requestForeign.status,403);
    await db.prepare(`INSERT INTO users(id,email,display_name,created_at,updated_at,disabled)
      VALUES('existing_link_target','link-me@example.invalid','Existing','now','now',0)`).run();
    const linkAuth={decodeAndValidateToken:async()=>({uid:'uid_link_request',email:'link-me@example.invalid',emailVerified:true,name:'Link me',
      exp:9999999999,iat:1,authTime:1,iss:'https://securetoken.google.com/cabms-test',aud:'cabms-test'})} as unknown as AuthenticationService;
    const linkRequest=await requestWorkspaceAccess(new Request('https://cabms.invalid/api/v1/access-requests',{method:'POST',headers:{Authorization:'Bearer synthetic'},
      body:JSON.stringify({workspace_id:'solarcell'})}),env,linkAuth,'req_link');
    assert.equal(linkRequest.status,202);
    const linkRequestBody=await linkRequest.json() as {request_id:string};
    const linkedReview=await handleWorkspaceUserManagement(new Request('https://cabms.invalid/review',{method:'POST',body:JSON.stringify({decision:'approve',
      role:'technician',link_existing_user:true})}),env,adminAuth,'solarcell','review','req_link_review',linkRequestBody.request_id);
    assert.equal(linkedReview.status,200);
    assert.equal((await db.prepare(`SELECT count(*) AS n FROM user_identity_mappings WHERE provider_subject_id='uid_link_request' AND user_id='existing_link_target'`).first<{n:number}>())?.n,1);
    assert.equal((await db.prepare(`SELECT count(*) AS n FROM users WHERE email='link-me@example.invalid'`).first<{n:number}>())?.n,1);
    const approved=await db.prepare(`SELECT target_user_id FROM user_enrollment_requests WHERE request_id=?`).bind(requestBody.request_id).first<{target_user_id:string}>();
    assert.ok(approved?.target_user_id);
    const roleChange=await handleWorkspaceUserManagement(new Request('https://cabms.invalid/member',{method:'POST',body:JSON.stringify({operation:'ROLE_CHANGE',
      expected_role:'office_staff',next_role:'technician',expected_status:'ACTIVE',next_status:'ACTIVE'})}),env,adminAuth,'solarcell','membership-event','req_role',approved!.target_user_id);
    assert.equal(roleChange.status,200);
    assert.equal((await db.prepare(`SELECT role FROM workspace_memberships WHERE user_id=? AND workspace_id='solarcell'`).bind(approved!.target_user_id).first<{role:string}>())?.role,'technician');
    assert.equal((await db.prepare(`SELECT count(*) AS n FROM user_management_audit_events WHERE event_type='ROLE_CHANGED'`).first<{n:number}>())?.n,1);
    const ownerPromotion=await handleWorkspaceUserManagement(new Request('https://cabms.invalid/member',{method:'POST',body:JSON.stringify({operation:'ROLE_CHANGE',
      expected_role:'technician',next_role:'owner_admin',expected_status:'ACTIVE',next_status:'ACTIVE'})}),env,adminAuth,'solarcell','membership-event','req_promote',approved!.target_user_id);
    assert.equal(ownerPromotion.status,403);
    await db.prepare(`INSERT INTO user_management_audit_events(event_id,request_id,event_type,occurred_at)
      VALUES('audit_rollback_evt','previous','ACCESS_REQUESTED','now')`).run();
    await assert.rejects(db.prepare(`INSERT INTO user_admin_membership_events(event_id,workspace_id,user_id,actor_user_id,operation,
      expected_role,next_role,expected_status,next_status,occurred_at) VALUES('rollback_evt','solarcell',?,'actor_owner','SUSPEND',
      'technician','technician','ACTIVE','SUSPENDED','now')`).bind(approved!.target_user_id).run(),/USER_MANAGEMENT_AUDIT_REPLAY/);
    assert.equal((await db.prepare(`SELECT membership_status FROM workspace_memberships WHERE user_id=? AND workspace_id='solarcell'`).bind(approved!.target_user_id).first<{membership_status:string}>())?.membership_status,'ACTIVE');
    const suspend=await handleWorkspaceUserManagement(new Request('https://cabms.invalid/member',{method:'POST',body:JSON.stringify({operation:'SUSPEND',
      expected_role:'technician',next_role:'technician',expected_status:'ACTIVE',next_status:'SUSPENDED'})}),env,adminAuth,'solarcell','membership-event','req_suspend',approved!.target_user_id);
    assert.equal(suspend.status,200);
    assert.equal((await db.prepare(`SELECT membership_status FROM workspace_memberships WHERE user_id=? AND workspace_id='solarcell'`).bind(approved!.target_user_id).first<{membership_status:string}>())?.membership_status,'SUSPENDED');
    assert.equal((await db.prepare(`SELECT count(*) AS n FROM user_management_audit_events WHERE event_type='MEMBERSHIP_SUSPENDED'`).first<{n:number}>())?.n,1);
    const protectedAdminAuth={authenticateRequest:async()=>({userId:'pair_a',email:'pair-a@example.invalid',displayName:'Pair A',providerId:'firebase',providerSubjectId:'uid_pair_a'})} as unknown as AuthenticationService;
    const ownerGlobalSuspend=await handleWorkspaceUserManagement(new Request('https://cabms.invalid/member',{method:'POST',body:JSON.stringify({operation:'ACCOUNT_SUSPEND',expected_disabled:0})}),
      env,adminAuth,'solarcell','membership-event','req_account_owner_denied',approved!.target_user_id);
    assert.equal(ownerGlobalSuspend.status,403,'workspace Owner Admin cannot disable a global account');
    const globalSuspend=await handleWorkspaceUserManagement(new Request('https://cabms.invalid/member',{method:'POST',body:JSON.stringify({operation:'ACCOUNT_SUSPEND',expected_disabled:0})}),
      env,protectedAdminAuth,'solarcell','membership-event','req_account_suspend',approved!.target_user_id);
    assert.equal(globalSuspend.status,200);
    assert.equal((await db.prepare(`SELECT disabled FROM users WHERE id=?`).bind(approved!.target_user_id).first<{disabled:number}>())?.disabled,1);
    assert.equal((await db.prepare(`SELECT count(*) AS n FROM user_management_audit_events WHERE event_type='ACCOUNT_SUSPENDED'`).first<{n:number}>())?.n,1);
    const requesterToken=await firebase.token('uid_requester','requester@example.invalid');
    assert.equal(await projectAuth.authenticateRequest(db,new Request('https://cabms.invalid/api/v1/auth/me',{headers:{Authorization:`Bearer ${requesterToken}`}}),env),null,
      'globally suspended accounts cannot authenticate');
    const protectedPairChange=await handleWorkspaceUserManagement(new Request('https://cabms.invalid/member',{method:'POST',body:JSON.stringify({operation:'ACCOUNT_SUSPEND',expected_disabled:0})}),
      env,protectedAdminAuth,'solarcell','membership-event','req_protected_account', 'pair_b');
    assert.equal(protectedPairChange.status,403,'ordinary account actions cannot disable protected Super Admins');
    const globalActivate=await handleWorkspaceUserManagement(new Request('https://cabms.invalid/member',{method:'POST',body:JSON.stringify({operation:'ACCOUNT_ACTIVATE',expected_disabled:1})}),
      env,protectedAdminAuth,'solarcell','membership-event','req_account_activate',approved!.target_user_id);
    assert.equal(globalActivate.status,200);
    assert.equal((await db.prepare(`SELECT disabled FROM users WHERE id=?`).bind(approved!.target_user_id).first<{disabled:number}>())?.disabled,0);
    assert.equal((await db.prepare(`SELECT count(*) AS n FROM user_management_audit_events WHERE event_type='ACCOUNT_REACTIVATED'`).first<{n:number}>())?.n,1);
    const reactivatedAccount=await projectAuth.authenticateRequest(db,new Request('https://cabms.invalid/api/v1/auth/me',{headers:{Authorization:`Bearer ${requesterToken}`}}),env);
    assert.ok(reactivatedAccount);
    assert.equal(await authorizeWorkspaceAccess(db,'solarcell',reactivatedAccount),null,
      'reactivating the account does not override its suspended workspace membership');
    const reactivateMembership=await handleWorkspaceUserManagement(new Request('https://cabms.invalid/member',{method:'POST',body:JSON.stringify({operation:'REACTIVATE',
      expected_role:'technician',next_role:'technician',expected_status:'SUSPENDED',next_status:'ACTIVE'})}),env,protectedAdminAuth,'solarcell','membership-event','req_reactivate',approved!.target_user_id);
    assert.equal(reactivateMembership.status,200);
    const reactivatedMembership=await projectAuth.authenticateRequest(db,new Request('https://cabms.invalid/api/v1/auth/me',{headers:{Authorization:`Bearer ${requesterToken}`}}),env);
    assert.equal(reactivatedMembership?.userId,approved!.target_user_id);
    assert.ok(await authorizeWorkspaceAccess(db,'solarcell',reactivatedMembership!));
    const disableAdmin=await handleWorkspaceUserManagement(new Request('https://cabms.invalid/member',{method:'POST',body:JSON.stringify({operation:'ACCOUNT_SUSPEND',expected_disabled:0})}),
      env,protectedAdminAuth,'solarcell','membership-event','req_disable_admin','actor_owner');
    assert.equal(disableAdmin.status,200);
    const disabledAdmin=await handleWorkspaceUserManagement(new Request('https://cabms.invalid/list'),env,adminAuth,'solarcell','list','req_disabled');
    assert.equal(disabledAdmin.status,403);
  } finally { db.getSqliteHandle().close(); }
});
