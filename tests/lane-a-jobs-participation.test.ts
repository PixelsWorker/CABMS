import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createLocalD1Database, type LocalD1Database } from '../backend/db/d1.ts';
import { handleComplianceJobs } from '../backend/workers/routes/complianceJobs.ts';

const participationMigration=readFileSync('migrations/0051_cross_company_participation.sql','utf8');
const participationResponsibilitiesMigration=readFileSync('migrations/0052_cross_company_visits_compliance.sql','utf8');
function authentication(userId:string,subject=userId+'-sub') {
 return {authenticateRequest:async()=>({userId,email:'test@example.invalid',displayName:null,providerId:'firebase',providerSubjectId:subject})} as any;
}
async function fixture(){
 const db=createLocalD1Database() as LocalD1Database;
 await db.exec(`CREATE TABLE workspaces(id TEXT PRIMARY KEY);
 CREATE TABLE users(id TEXT PRIMARY KEY,disabled INTEGER NOT NULL DEFAULT 0);
 CREATE TABLE workspace_memberships(id TEXT PRIMARY KEY,workspace_id TEXT,user_id TEXT,role TEXT,membership_status TEXT);
 CREATE TABLE user_identity_mappings(user_id TEXT,provider_id TEXT,provider_subject_id TEXT,firebase_project_id TEXT);
 CREATE TABLE g01_environment_identity(singleton INTEGER PRIMARY KEY,firebase_project_id TEXT);
 CREATE TABLE privileged_identity_approvals(user_id TEXT,workspace_id TEXT,role TEXT,provider_id TEXT,provider_subject_id TEXT,revoked_at TEXT);
 CREATE TABLE g01_protected_firebase_admins(user_id TEXT,provider_id TEXT,provider_subject_id TEXT,generation INTEGER,operation_id TEXT,firebase_project_id TEXT);
 CREATE TABLE g01_protected_admin_pair_completions(generation INTEGER,operation_id TEXT,firebase_project_id TEXT);
 CREATE TABLE compliance_jobs(workspace_id TEXT NOT NULL,id TEXT NOT NULL,title TEXT NOT NULL,status TEXT NOT NULL,version INTEGER NOT NULL,assignee_id TEXT,PRIMARY KEY(workspace_id,id));
 CREATE TABLE workspace_technician_profiles(workspace_id TEXT NOT NULL,user_id TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(workspace_id,user_id));
 CREATE TABLE compliance_visit_events(workspace_id TEXT NOT NULL,visit_id TEXT NOT NULL,version INTEGER NOT NULL,job_id TEXT NOT NULL,technician_id TEXT,starts_at TEXT,duration_minutes INTEGER,status TEXT NOT NULL DEFAULT 'SCHEDULED',reason TEXT,actor_id TEXT,operation_key TEXT,PRIMARY KEY(workspace_id,visit_id,version));
 CREATE TABLE compliance_requirements(workspace_id TEXT NOT NULL,job_id TEXT NOT NULL,occurrence_key TEXT NOT NULL,revision_id TEXT,PRIMARY KEY(workspace_id,job_id,occurrence_key));
 CREATE VIEW compliance_active_requirements AS SELECT workspace_id,job_id,occurrence_key,revision_id FROM compliance_requirements;
 CREATE TABLE form_revisions(workspace_id TEXT,id TEXT,status TEXT,form_definition_id TEXT);
 CREATE TABLE form_definitions(workspace_id TEXT,id TEXT,status TEXT);
 CREATE TABLE compliance_operations(id TEXT,workspace_id TEXT,target_id TEXT,actor_id TEXT,action TEXT);
 CREATE TABLE compliance_receipts(id TEXT,workspace_id TEXT,job_id TEXT,operation_id TEXT,actor_id TEXT);
 CREATE TABLE compliance_signoffs(workspace_id TEXT,job_id TEXT,occurrence_key TEXT,answer_version INTEGER,revision_id TEXT,operation_id TEXT);
 CREATE TABLE compliance_signer_grants(workspace_id TEXT,revision_id TEXT,user_id TEXT);
 CREATE TABLE compliance_signing_sessions(session_id_hash TEXT,workspace_id TEXT,job_id TEXT,actor_id TEXT,issued_at_ms INTEGER,expires_at_ms INTEGER,revoked_at_ms INTEGER);
 CREATE TABLE compliance_signing_session_uses(session_id_hash TEXT,workspace_id TEXT,job_id TEXT,occurrence_key TEXT,answer_version INTEGER,operation_id TEXT,actor_id TEXT,used_at_ms INTEGER);`);
 await db.exec(participationMigration);
 await db.exec(participationResponsibilitiesMigration);

 await db.exec(`INSERT INTO workspaces VALUES('primary'),('partner'),('foreign');
 INSERT INTO users VALUES('admin',0),('outsider',0); INSERT INTO g01_environment_identity VALUES(1,'project');
 INSERT INTO user_identity_mappings VALUES('admin','firebase','admin-sub','project'),('outsider','firebase','outsider-sub','project');
 INSERT INTO workspace_memberships VALUES('m1','primary','admin','owner_admin','ACTIVE'),('m2','partner','admin','owner_admin','ACTIVE'),('m3','foreign','outsider','owner_admin','ACTIVE');
 INSERT INTO privileged_identity_approvals VALUES('admin','primary','owner_admin','firebase','admin-sub',NULL),('admin','partner','owner_admin','firebase','admin-sub',NULL),('outsider','foreign','owner_admin','firebase','outsider-sub',NULL);
 INSERT INTO compliance_jobs VALUES('primary','job','Minimal title','OPEN',4,NULL);`);
 return db;
}
function call(db:LocalD1Database,user:string,url:string,method='GET',body?:string,headers:Record<string,string>={}){
 return handleComplianceJobs(new Request('https://local'+url,{method,headers,body}),{DB:db} as any,'primary','job','req_lane_a',authentication(user),Date.now);
}

test('participation view exposes only minimal active shared-job projection to direct current members',async t=>{
 const db=await fixture();t.after(()=>db.getSqliteHandle().close());
 const add=await call(db,'admin','/api/v1/workspaces/primary/compliance-jobs/job?view=participation&action=add&participant_workspace_id=partner&acting_workspace_id=primary','POST','{}',
  {'Content-Type':'application/json','Idempotency-Key':'share-1','If-Match':'"0"'});
 assert.equal(add.status,201);
 const response=await call(db,'admin','/api/v1/workspaces/primary/compliance-jobs/job?view=participation&acting_workspace_id=partner');
 assert.equal(response.status,200);
 assert.equal(response.headers.get('Cache-Control'),'no-store');
 const result=await response.json() as {participations:Record<string,unknown>[]};
 assert.equal(result.participations.length,1);
 assert.deepEqual(Object.keys(result.participations[0]).sort(),['job_id','job_version','other_workspace_id','primary_workspace_id','state','status','version'].sort());
 assert.equal('title' in result.participations[0],false,'free-text job fields are not shared');
 assert.equal(result.participations[0].other_workspace_id,'primary');
 const revoke=await call(db,'admin','/api/v1/workspaces/primary/compliance-jobs/job?view=participation&action=revoke&participant_workspace_id=partner&acting_workspace_id=primary','POST','{}',
  {'Content-Type':'application/json','Idempotency-Key':'revoke-1','If-Match':'"1"'});
 assert.equal(revoke.status,201);
 const revoked=await call(db,'admin','/api/v1/workspaces/primary/compliance-jobs/job?view=participation&acting_workspace_id=partner');
 assert.deepEqual((await revoked.json()).participations,[],'revoked share is no longer disclosed');
 assert.equal((await call(db,'outsider','/api/v1/workspaces/primary/compliance-jobs/job?view=participation&acting_workspace_id=partner')).status,403);
});

test('participation writes remain idempotent/versioned and reject bad action inputs',async t=>{
 const db=await fixture();t.after(()=>db.getSqliteHandle().close());
 const url='/api/v1/workspaces/primary/compliance-jobs/job?view=participation&action=add&participant_workspace_id=partner&acting_workspace_id=primary';
 const headers={'Content-Type':'application/json','Idempotency-Key':'share-1','If-Match':'"0"'};
 assert.equal((await call(db,'admin',url,'POST','{}',headers)).status,201);
 assert.equal((await call(db,'admin',url,'POST','{}',headers)).status,200);
 assert.equal((await call(db,'admin',url.replace('action=add','action=unknown'),'POST','{}',headers)).status,422);
 assert.equal((await call(db,'admin',url,'POST','{}',{'Content-Type':'application/json'})).status,428);
});

test('revocation requires current administrative authority in both affected businesses',async t=>{
 const db=await fixture();t.after(()=>db.getSqliteHandle().close());
 const url='/api/v1/workspaces/primary/compliance-jobs/job?view=participation&action=add&participant_workspace_id=partner&acting_workspace_id=primary';
 const headers={'Content-Type':'application/json','Idempotency-Key':'share-both','If-Match':'"0"'};
 assert.equal((await call(db,'admin',url,'POST','{}',headers)).status,201);
 await db.prepare("UPDATE workspace_memberships SET membership_status='SUSPENDED' WHERE workspace_id='partner' AND user_id='admin'").run();
 const revokeHeaders={'Content-Type':'application/json','Idempotency-Key':'revoke-without-partner','If-Match':'"1"'};
 const denied=await call(db,'admin',url.replace('action=add','action=revoke'),'POST','{}',revokeHeaders);
 assert.notEqual(denied.status,201,'revocation must fail when partner authority is no longer current');
 assert.equal(await db.prepare("SELECT state FROM cross_company_participation WHERE job_id='job' AND participant_workspace_id='partner'").first('state'),'ACTIVE');
 await db.prepare("UPDATE workspace_memberships SET membership_status='ACTIVE' WHERE workspace_id='partner' AND user_id='admin'").run();
 const restored=await call(db,'admin',url.replace('action=add','action=revoke'),'POST','{}',
  {'Content-Type':'application/json','Idempotency-Key':'revoke-with-both','If-Match':'"1"'});
 assert.equal(restored.status,201,'revocation succeeds when authority is current in both businesses');
 assert.equal(await db.prepare("SELECT state FROM cross_company_participation WHERE job_id='job' AND participant_workspace_id='partner'").first('state'),'REVOKED');
});

test('shared-job discovery is paginated, minimal, deduplicated, and current-share scoped',async t=>{
 const db=await fixture();t.after(()=>db.getSqliteHandle().close());
 for(const [job,participant] of [['job','partner'],['second','partner'],['job','extra']]) {
  await db.prepare('INSERT INTO workspaces VALUES(?)').bind(participant).run().catch(()=>{});
  await db.prepare(`INSERT INTO workspace_memberships VALUES(?,?,?,'owner_admin','ACTIVE')`).bind('m-'+participant,participant,'admin').run().catch(()=>{});
  await db.prepare(`INSERT INTO privileged_identity_approvals VALUES('admin',?,'owner_admin','firebase','admin-sub',NULL)`).bind(participant).run().catch(()=>{});
  if(job==='second')await db.prepare("INSERT INTO compliance_jobs VALUES('primary','second','Secret second title','OPEN',2,NULL)").run();
  await db.prepare(`INSERT INTO cross_company_commands VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
   .bind('op-'+job+'-'+participant,'primary','admin','key-'+job+'-'+participant,'primary',job,participant,'ADD',0,1,'ACTIVE','a'.repeat(64),Date.now()).run();
 }
 const url='/api/v1/compliance-jobs?view=participation&acting_workspace_id=partner&page=1&page_size=1';
 const response=await handleComplianceJobs(new Request('https://local'+url),{DB:db} as any,undefined,undefined,'req_lane_a',authentication('admin'),Date.now);
 assert.equal(response.status,200);
 assert.equal(response.headers.get('Cache-Control'),'no-store');
 const result=await response.json() as {participations:Record<string,unknown>[];total_count:number;total_pages:number};
 assert.equal(result.total_count,2,'two partner jobs; extra share does not duplicate job');
 assert.equal(result.total_pages,2);
 assert.equal(result.participations.length,1);
 assert.deepEqual(Object.keys(result.participations[0]).sort(),['job_id','job_version','primary_workspace_id','status'].sort());
 assert.equal('share_version' in result.participations[0],false,'discovery never presents an aggregate as a share-specific concurrency version');
 assert.equal('title' in result.participations[0],false);
 assert.equal('customer_name' in result.participations[0],false);
 const primaryView=await handleComplianceJobs(new Request('https://local/api/v1/compliance-jobs?view=participation&acting_workspace_id=primary&page_size=10'),{DB:db} as any,undefined,undefined,'req_lane_a',authentication('admin'),Date.now);
 const primaryRows=(await primaryView.json() as {participations:{primary_workspace_id:string;job_id:string}[]}).participations;
 assert.equal(primaryRows.length,2,'several active shares on one canonical job produce one discovery row');
 assert.equal(new Set(primaryRows.map(row=>row.primary_workspace_id+':'+row.job_id)).size,2);
 await db.prepare("INSERT INTO cross_company_commands VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)")
  .bind('revoke-discovery','primary','admin','revoke-discovery','primary','job','partner','REVOKE',1,2,'REVOKED','b'.repeat(64),Date.now()).run();
 const after=await handleComplianceJobs(new Request('https://local'+url),{DB:db} as any,undefined,undefined,'req_lane_a',authentication('admin'),Date.now);
 assert.equal((await after.json() as {total_count:number}).total_count,1,'revoked job disappears from discovery');
 const invalid=await handleComplianceJobs(new Request('https://local/api/v1/compliance-jobs?view=participation&acting_workspace_id=partner&page_size=101'),{DB:db} as any,undefined,undefined,'req_lane_a',authentication('admin'),Date.now);
 assert.equal(invalid.status,422);
});

test('shared-job discovery requires current approved membership and assigned technicians only',async t=>{
 const db=await fixture();t.after(()=>db.getSqliteHandle().close());
 await db.exec(`INSERT INTO users VALUES('tech',0),('inactive',0);
  INSERT INTO user_identity_mappings VALUES('tech','firebase','tech-sub','project'),('inactive','firebase','inactive-sub','project');
  INSERT INTO workspace_memberships VALUES('tech-m','partner','tech','technician','ACTIVE'),('inactive-m','partner','inactive','technician','INACTIVE');
  INSERT INTO compliance_jobs VALUES('primary','assigned','Private customer/title','OPEN',3,'tech'),('primary','unassigned','Another private title','OPEN',3,'outsider');`);
 for(const [job,version] of [['assigned',1],['unassigned',1]] as const) {
  await db.prepare('INSERT INTO cross_company_commands VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
   .bind('op-'+job,'primary','admin','key-'+job,'primary',job,'partner','ADD',0,version,'ACTIVE','c'.repeat(64),Date.now()).run();
 }
 const url='/api/v1/compliance-jobs?view=participation&acting_workspace_id=partner&page=1&page_size=10';
 const tech=await handleComplianceJobs(new Request('https://local'+url),{DB:db} as any,undefined,undefined,'req_lane_a',authentication('tech','tech-sub'),Date.now);
 assert.equal(tech.status,200);
 const techRows=(await tech.json() as {participations:{job_id:string}[]}).participations;
 assert.deepEqual(techRows.map(row=>row.job_id),['assigned'],'technicians see shared jobs only when assigned');
 assert.equal(JSON.stringify(techRows).includes('Private customer/title'),false);
 const inactive=await handleComplianceJobs(new Request('https://local'+url),{DB:db} as any,undefined,undefined,'req_lane_a',authentication('inactive','inactive-sub'),Date.now);
 assert.equal(inactive.status,403,'inactive membership is denied before discovery');
 const denied=await handleComplianceJobs(new Request('https://local/api/v1/compliance-jobs?view=participation&acting_workspace_id=foreign'),{DB:db} as any,undefined,undefined,'req_lane_a',authentication('admin'),Date.now);
 assert.equal(denied.status,403,'membership in another workspace does not grant discovery access');
});
