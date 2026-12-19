/** G01 disposable-test identities only. NEVER import from backend/ or src/. */
import type { D1Database, D1PreparedStatement, LocalD1Database } from '../../backend/db/d1.ts';
import { randomUUID } from 'node:crypto';

export const G01_TEST_AUTH = {
  superAdmin: { userId:'test_g01_usr_super_admin',uid:'test_g01_uid_super_admin',email:'test-g01-super-admin@example.invalid',name:'Test G01 Super Admin' },
  superAdminSecond: { userId:'test_g01_usr_super_admin_2',uid:'test_g01_uid_super_admin_2',email:'test-g01-super-admin-2@example.invalid',name:'Test G01 Super Admin 2' },
  ownerAdmin: { userId:'test_g01_usr_owner_admin',uid:'test_g01_uid_owner_admin',email:'test-g01-owner-admin@example.invalid',name:'Test G01 Owner Admin' },
  officeStaff: { userId:'test_g01_usr_office_staff',uid:'test-g01_uid_office_staff',email:'test-g01-office-staff@example.invalid',name:'Test G01 Office Staff' },
  technician: { userId:'test_g01_usr_technician',uid:'test-g01_uid_technician',email:'test-g01-technician@example.invalid',name:'Test G01 Technician' },
} as const;
const users=Object.values(G01_TEST_AUTH);
const scope='["cctv","smart_home","solarcell"]';
const memberships=[
  ...(['solarcell','smart_home','cctv'] as const).map((workspace,i)=>[`test_g01_mem_sa_${i+1}`,workspace,G01_TEST_AUTH.superAdmin.userId,'super_admin'] as const),
  ...(['solarcell','smart_home','cctv'] as const).map((workspace,i)=>[`test_g01_mem_sa2_${i+1}`,workspace,G01_TEST_AUTH.superAdminSecond.userId,'super_admin'] as const),
  ['test_g01_mem_oa_solarcell','solarcell',G01_TEST_AUTH.ownerAdmin.userId,'owner_admin'],
  ['test_g01_mem_os_solarcell','solarcell',G01_TEST_AUTH.officeStaff.userId,'office_staff'],
  ['test_g01_mem_tech_solarcell','solarcell',G01_TEST_AUTH.technician.userId,'technician'],
] as const;
interface StatementSpec { readonly sql:string; readonly params:readonly string[]; }
export function g01TestAuthStatementSpecs():readonly StatementSpec[] {
  const manifest=JSON.stringify({operation_id:'op_test_g01_pair',nonce:'nonce_test_g01_pair',audit_reference:'audit_ref_test_g01_pair',
    permitted_action:'bootstrap_protected_admin_pair',generation:1,target_id:'local-test-only',firebase_project_id:'cabms-test',
    owner_authorization_reference:'owner-auth-test-g01',operator_uid:'test-g01-offline-owner',
    slot_1_user_id:G01_TEST_AUTH.superAdmin.userId,slot_1_uid:G01_TEST_AUTH.superAdmin.uid,
    slot_2_user_id:G01_TEST_AUTH.superAdminSecond.userId,slot_2_uid:G01_TEST_AUTH.superAdminSecond.uid,workspace_scope:scope});
  const pairUsers=[G01_TEST_AUTH.superAdmin,G01_TEST_AUTH.superAdminSecond];
  const privilegedMemberships=memberships.filter(row=>row[3]==='super_admin'||row[3]==='owner_admin');
  return [
    {sql:`INSERT INTO users (id,email,display_name,created_at,updated_at) VALUES ${users.map(()=>"(?, ?, ?, datetime('now'), datetime('now'))").join(', ')}`,
      params:users.flatMap(u=>[u.userId,u.email,u.name])},
    {sql:`INSERT INTO g01_protected_admin_pair_operations(operation_id,nonce,audit_reference,operation_kind,generation,target_database_id,
      firebase_project_id,authorized_workspace_id,authorized_by,owner_authorization_reference,slot_1_user_id,slot_1_firebase_uid,
      slot_2_user_id,slot_2_firebase_uid,workspace_scope_json,signature_algorithm,signing_key_id,signature_bytes,canonical_manifest_json,created_at)
      VALUES('op_test_g01_pair','nonce_test_g01_pair','audit_ref_test_g01_pair','BOOTSTRAP',1,'local-test-only','cabms-test',NULL,NULL,
      'owner-auth-test-g01',?,?, ?, ?,?,'Ed25519','test-key','synthetic-fixture-signature',?,datetime('now'))`,
      params:[G01_TEST_AUTH.superAdmin.userId,G01_TEST_AUTH.superAdmin.uid,G01_TEST_AUTH.superAdminSecond.userId,
        G01_TEST_AUTH.superAdminSecond.uid,scope,manifest]},
    {sql:`INSERT INTO user_identity_mappings(id,user_id,provider_id,provider_subject_id,created_at,firebase_project_id) VALUES
      ${users.map(()=>"(?,?,'firebase',?,datetime('now'),'cabms-test')").join(', ')}`,
      params:users.flatMap((u,i)=>[`test_g01_map_${i+1}`,u.userId,u.uid])},
    {sql:`INSERT INTO g01_protected_firebase_admins(slot,generation,operation_id,user_id,provider_id,provider_subject_id,firebase_project_id,established_at) VALUES
      (1,1,'op_test_g01_pair',?,'firebase',?,'cabms-test',datetime('now')),
      (2,1,'op_test_g01_pair',?,'firebase',?,'cabms-test',datetime('now'))`,
      params:[pairUsers[0].userId,pairUsers[0].uid,pairUsers[1].userId,pairUsers[1].uid]},
    {sql:`INSERT INTO workspace_memberships(id,workspace_id,user_id,role,created_at,updated_at) VALUES
      ${memberships.map(()=>"(?,?,?, ?,datetime('now'),datetime('now'))").join(', ')}`,
      params:memberships.flatMap(row=>[...row])},
    {sql:`INSERT INTO privileged_identity_approvals(id,user_id,provider_id,provider_subject_id,workspace_id,role,granted_at,granted_by) VALUES
      ${privilegedMemberships.map(()=>"(?,?,'firebase',?,?,?,datetime('now'),'test-fixture')").join(', ')}`,
      params:privilegedMemberships.flatMap((row,i)=>[`test_g01_approval_${i+1}`,row[2],
        row[2]===G01_TEST_AUTH.superAdmin.userId?G01_TEST_AUTH.superAdmin.uid:
        row[2]===G01_TEST_AUTH.superAdminSecond.userId?G01_TEST_AUTH.superAdminSecond.uid:
        G01_TEST_AUTH.ownerAdmin.uid,row[1],row[3]])},
    {sql:`INSERT INTO g01_protected_admin_pair_completions(generation,operation_id,target_database_id,firebase_project_id,
      workspace_scope_json,completed_by,owner_authorization_reference,completed_at)
      VALUES(1,'op_test_g01_pair','local-test-only','cabms-test',?,NULL,'owner-auth-test-g01',datetime('now'))`,params:[scope]},
    {sql:`INSERT INTO g01_environment_identity(singleton,operation_id,firebase_project_id,database_target_id,established_by,
      established_workspace_id,owner_authorization_reference,established_at)
      VALUES(1,'op_test_g01_pair','cabms-test','local-test-only',NULL,NULL,'owner-auth-test-g01',datetime('now'))`,params:[]},
  ];
}

export async function installG01TestAuthFixtures(db:D1Database):Promise<void> {
  const statements=g01TestAuthStatementSpecs().map(spec=>db.prepare(spec.sql).bind(...spec.params));
  const results=await db.batch(statements);
  if(results.length!==statements.length||results.some(result=>!result.success)) throw new Error('G01 test pair fixture batch failed');
  const expected=[5,1,5,2,9,7,1,1];
  if(results.some((result,index)=>result.meta.changes!==expected[index]))
    throw new Error(`G01 fixture row counts changed unexpectedly: ${results.map(result=>result.meta.changes).join(',')}`);
}

/** Apply a synthetic membership mutation through the append-only audit event trigger. */
export async function applyG01TestMembershipEvent(db:D1Database,input:{
  actorUserId:string;userId:string;workspaceId:string;
  operation:'ROLE_CHANGE'|'SUSPEND'|'REACTIVATE'|'REVOKE';
  expectedRole:'owner_admin'|'office_staff'|'technician';nextRole:'owner_admin'|'office_staff'|'technician';
  expectedStatus?:'ACTIVE'|'SUSPENDED'|'REVOKED';nextStatus?:'ACTIVE'|'SUSPENDED'|'REVOKED';
}):Promise<void>{
  await db.prepare(`INSERT INTO user_admin_membership_events(event_id,workspace_id,user_id,actor_user_id,operation,
    expected_role,next_role,expected_status,next_status,occurred_at) VALUES(?,?,?,?,?,?,?,?,?,?)`)
    .bind(`evt_test_${randomUUID()}`,input.workspaceId,input.userId,input.actorUserId,input.operation,
      input.expectedRole,input.nextRole,input.expectedStatus??'ACTIVE',input.nextStatus??'ACTIVE',new Date().toISOString()).run();
}

export async function setG01TestMembershipRole(db:D1Database,input:{userId:string;workspaceId:string;nextRole:'owner_admin'|'office_staff'|'technician'}):Promise<void>{
  const current=await db.prepare('SELECT role,membership_status FROM workspace_memberships WHERE user_id=? AND workspace_id=?')
    .bind(input.userId,input.workspaceId).first<{role:'owner_admin'|'office_staff'|'technician';membership_status:'ACTIVE'|'SUSPENDED'|'REVOKED'}>();
  if(!current)throw new Error('Synthetic membership is missing');
  if(current.role===input.nextRole)return;
  const actor=current.role==='owner_admin'||input.nextRole==='owner_admin'?G01_TEST_AUTH.superAdmin:G01_TEST_AUTH.ownerAdmin;
  await applyG01TestMembershipEvent(db,{actorUserId:actor.userId,userId:input.userId,workspaceId:input.workspaceId,
    operation:'ROLE_CHANGE',expectedRole:current.role,nextRole:input.nextRole,expectedStatus:current.membership_status,nextStatus:current.membership_status});
}

export async function revokeG01TestMembership(db:D1Database,input:{userId:string;workspaceId:string}):Promise<void>{
  const current=await db.prepare('SELECT role,membership_status FROM workspace_memberships WHERE user_id=? AND workspace_id=?')
    .bind(input.userId,input.workspaceId).first<{role:'owner_admin'|'office_staff'|'technician';membership_status:'ACTIVE'|'SUSPENDED'|'REVOKED'}>();
  if(!current)throw new Error('Synthetic membership is missing');
  if(current.membership_status==='REVOKED')return;
  const actor=current.role==='owner_admin'?G01_TEST_AUTH.superAdmin:G01_TEST_AUTH.ownerAdmin;
  await applyG01TestMembershipEvent(db,{actorUserId:actor.userId,userId:input.userId,workspaceId:input.workspaceId,
    operation:'REVOKE',expectedRole:current.role,nextRole:current.role,expectedStatus:current.membership_status,nextStatus:'REVOKED'});
}

/** Change global account status through the migration-0037 audited Super Admin event path. */
export async function setG01TestAccountDisabled(db:D1Database,input:{userId:string;disabled:0|1;workspaceId?:string}):Promise<void>{
  const current=await db.prepare('SELECT disabled FROM users WHERE id=?').bind(input.userId).first<{disabled:number}>();
  if(!current)throw new Error('Synthetic account is missing');
  if(current.disabled===input.disabled)return;
  const actor=G01_TEST_AUTH.superAdmin;
  const operation: 'SUSPEND'|'ACTIVATE'=input.disabled===1?'SUSPEND':'ACTIVATE';
  await db.prepare(`INSERT INTO user_account_events(event_id,workspace_id,user_id,actor_user_id,operation,
    expected_disabled,next_disabled,occurred_at) VALUES(?,?,?,?,?,?,?,?)`)
    .bind(`account_evt_test_${randomUUID()}`,input.workspaceId??'solarcell',input.userId,actor.userId,operation,
      current.disabled,input.disabled,new Date().toISOString()).run();
}

/** Synchronous form for injected LocalD1Database races that must revoke before a SELECT starts. */
export function revokeG01TestMembershipSync(db:LocalD1Database,input:{userId:string;workspaceId:string}):void{
  const current=db.getSqliteHandle().prepare('SELECT role,membership_status FROM workspace_memberships WHERE user_id=? AND workspace_id=?')
    .get(input.userId,input.workspaceId) as {role:'owner_admin'|'office_staff'|'technician';membership_status:'ACTIVE'|'SUSPENDED'|'REVOKED'}|undefined;
  if(!current)throw new Error('Synthetic membership is missing');
  if(current.membership_status==='REVOKED')return;
  const actor=current.role==='owner_admin'?G01_TEST_AUTH.superAdmin:G01_TEST_AUTH.ownerAdmin;
  db.getSqliteHandle().prepare(`INSERT INTO user_admin_membership_events(event_id,workspace_id,user_id,actor_user_id,operation,
    expected_role,next_role,expected_status,next_status,occurred_at) VALUES(?,?,?,?,?,?,?,?,?,?)`)
    .run(`evt_test_${randomUUID()}`,input.workspaceId,input.userId,actor.userId,'REVOKE',current.role,current.role,current.membership_status,'REVOKED',new Date().toISOString());
}

export function renderG01TestAuthSql():string {
  return [...g01TestAuthStatementSpecs().map(spec=>{
    let index=0;
    const sql=spec.sql.replace(/\?/g,()=>{const value=spec.params[index++];if(value===undefined)throw new Error('Missing fixture bind');return `'${value.replaceAll("'","''")}'`;});
    if(index!==spec.params.length)throw new Error('Extra fixture bind');
    return `${sql};`;
  }),''].join('\n');
}
