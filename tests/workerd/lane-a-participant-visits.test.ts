import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createLocalD1Database, type LocalD1Database } from '../../backend/db/d1.ts';
import { handleVisits } from '../../backend/workers/routes/visits.ts';

const visitsMigration = readFileSync('migrations/0052_cross_company_visits_compliance.sql', 'utf8');

async function fixture() {
  const db = createLocalD1Database() as LocalD1Database;
  await db.exec(`CREATE TABLE workspaces(id TEXT PRIMARY KEY);
    CREATE TABLE users(id TEXT PRIMARY KEY,disabled INTEGER NOT NULL DEFAULT 0,display_name TEXT);
    CREATE TABLE workspace_memberships(id TEXT PRIMARY KEY,workspace_id TEXT,user_id TEXT,role TEXT,membership_status TEXT);
    CREATE TABLE user_identity_mappings(user_id TEXT,provider_id TEXT,provider_subject_id TEXT,firebase_project_id TEXT);
    CREATE TABLE g01_environment_identity(singleton INTEGER PRIMARY KEY,firebase_project_id TEXT);
    CREATE TABLE privileged_identity_approvals(user_id TEXT,workspace_id TEXT,role TEXT,provider_id TEXT,provider_subject_id TEXT,revoked_at TEXT);
    CREATE TABLE g01_protected_firebase_admins(user_id TEXT,provider_id TEXT,provider_subject_id TEXT,generation INTEGER,operation_id TEXT,firebase_project_id TEXT);
    CREATE TABLE g01_protected_admin_pair_completions(generation INTEGER,operation_id TEXT,firebase_project_id TEXT);
    CREATE TABLE workspace_technician_profiles(workspace_id TEXT,user_id TEXT,active INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE compliance_jobs(workspace_id TEXT NOT NULL,id TEXT NOT NULL,status TEXT NOT NULL,assignee_id TEXT,
      title TEXT,PRIMARY KEY(workspace_id,id));
    CREATE TABLE compliance_visit_events(workspace_id TEXT NOT NULL,visit_id TEXT NOT NULL,version INTEGER NOT NULL CHECK(version>=1),
      job_id TEXT NOT NULL,technician_id TEXT NOT NULL,starts_at TEXT NOT NULL,duration_minutes INTEGER NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('SCHEDULED','CANCELLED')),reason TEXT NOT NULL,actor_id TEXT NOT NULL,
      operation_key TEXT NOT NULL,PRIMARY KEY(workspace_id,visit_id,version),UNIQUE(workspace_id,actor_id,operation_key),
      FOREIGN KEY(workspace_id,job_id) REFERENCES compliance_jobs(workspace_id,id));
    CREATE TABLE compliance_requirements(workspace_id TEXT NOT NULL,job_id TEXT NOT NULL,occurrence_key TEXT NOT NULL,
      PRIMARY KEY(workspace_id,job_id,occurrence_key));`);
  // 0052 also forward-replaces the full-chain signoff actor guard. Keep its
  // trigger target in this visit-focused migration fixture without pretending
  // to model the unrelated signing workflow.
  await db.exec(`CREATE TABLE compliance_signoffs(workspace_id TEXT,job_id TEXT,occurrence_key TEXT,
    answer_version INTEGER,snapshot_json TEXT,digest TEXT,operation_id TEXT);`);
  await db.exec(`CREATE TABLE compliance_signing_sessions(session_id_hash TEXT,workspace_id TEXT,job_id TEXT,actor_id TEXT,
    idempotency_key_hash TEXT,firebase_auth_time INTEGER,issued_at_ms INTEGER,expires_at_ms INTEGER,created_request_id TEXT,
    revoked_at_ms INTEGER,revoked_reason TEXT,revoked_request_id TEXT);
    CREATE TABLE compliance_signing_session_uses(operation_id TEXT,session_id_hash TEXT,workspace_id TEXT,job_id TEXT,
      actor_id TEXT,occurrence_key TEXT,answer_version INTEGER,used_at_ms INTEGER);
    CREATE TABLE compliance_operations(id TEXT,workspace_id TEXT,target_id TEXT,actor_id TEXT,action TEXT);`);
  // Isolated fixture for 0051's published latest-state interface. This test
  // intentionally does not copy/register or execute the separately owned 0051 draft.
  await db.exec(`CREATE TABLE cross_company_commands(operation_id TEXT PRIMARY KEY,primary_workspace_id TEXT,job_id TEXT,
    participant_workspace_id TEXT,state TEXT,share_version INTEGER,occurred_at_ms INTEGER);
    CREATE VIEW cross_company_participation AS SELECT c.primary_workspace_id,c.job_id,c.participant_workspace_id,
      c.state,c.share_version,c.operation_id,c.occurred_at_ms FROM cross_company_commands c WHERE NOT EXISTS(
        SELECT 1 FROM cross_company_commands newer WHERE newer.primary_workspace_id=c.primary_workspace_id
          AND newer.job_id=c.job_id AND newer.participant_workspace_id=c.participant_workspace_id
          AND newer.share_version>c.share_version);`);
  await db.exec(visitsMigration);
  await db.exec(`CREATE TRIGGER compliance_visit_events_no_update BEFORE UPDATE ON compliance_visit_events
    BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
    INSERT INTO workspaces VALUES('primary'),('primary2'),('participant');
    INSERT INTO users VALUES('coordinator',0,'Coordinator'),('tech',0,'Technician'),('primary-tech',0,'Primary Technician'),('outsider',0,'Outsider');
    INSERT INTO user_identity_mappings VALUES('coordinator','firebase','coordinator-sub','test-project'),('outsider','firebase','outsider-sub','test-project');
    INSERT INTO g01_environment_identity VALUES(1,'test-project');
    INSERT INTO workspace_memberships VALUES('pm','participant','coordinator','office_staff','ACTIVE'),
      ('primary-coordinator','primary','coordinator','office_staff','ACTIVE'),
      ('pt','participant','tech','technician','ACTIVE'),('primary-tech-membership','primary','primary-tech','technician','ACTIVE');
    INSERT INTO compliance_jobs VALUES('primary','job','OPEN','primary-tech','Canonical job');
    INSERT INTO compliance_jobs VALUES('primary2','job','OPEN','primary-tech','Second canonical job');
    INSERT INTO cross_company_commands VALUES('add','primary','job','participant','ACTIVE',1,1);`);
  await db.prepare("INSERT INTO cross_company_commands VALUES('add2','primary2','job','participant','ACTIVE',1,1)").run();
  return db;
}

const auth = { authenticateRequest: async () => ({ userId:'coordinator',email:'coordinator@example.invalid',displayName:'Coordinator',
  providerId:'firebase',providerSubjectId:'coordinator-sub' }) } as any;
const visit = { primary_workspace_id:'primary',visit_id:'participant-visit',job_id:'job',version:1,technician_id:'tech',
  starts_at:'2026-12-31T05:00:00.000Z',duration_minutes:60,status:'SCHEDULED',reason:'' };
function call(db: LocalD1Database, body: unknown, key='visit-operation') {
  return handleVisits(new Request('https://local/visits', {method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':key},
    body:JSON.stringify(body)}),{DB:db} as any,'participant','req_test',auth,()=>1234);
}

test('participant visit uses the canonical job, eligible participant technician, and one-time responsibility', async (t) => {
  const db=await fixture(); t.after(()=>db.getSqliteHandle().close());
  const created=await call(db,visit);
  assert.equal(created.status,200,await created.clone().text());
  assert.equal((await created.clone().json() as {primary_workspace_id:string}).primary_workspace_id,'primary');
  assert.equal((await created.json() as {communication_status:string}).communication_status,'NOT_SCHEDULED_CROSS_COMPANY');
  assert.equal(await db.prepare("SELECT workspace_id FROM compliance_visit_events WHERE visit_id='participant-visit'").first('workspace_id'),'primary');
  assert.equal(await db.prepare("SELECT responsible_workspace_id FROM cross_company_record_responsibilities WHERE record_key='participant-visit'").first('responsible_workspace_id'),'participant');
  assert.equal((await call(db,visit)).status,200,'same idempotency key returns its receipt');
  const listed=await handleVisits(new Request('https://local/visits'),{DB:db} as any,'participant','req_list',auth);
  assert.equal(listed.status,200);
  assert.deepEqual((await listed.json() as Array<{visit_id:string}>).map(row=>row.visit_id),['participant-visit']);
  const unqualifiedReceipt=await handleVisits(new Request('https://local/visits',{headers:{'Idempotency-Key':'visit-operation'}}),
    {DB:db} as any,'participant','req_receipt',auth);
  assert.equal(unqualifiedReceipt.status,404,'cross-workspace receipt lookup requires an explicit primary workspace');
  const receipt=await handleVisits(new Request('https://local/visits?primary_workspace_id=primary',{headers:{'Idempotency-Key':'visit-operation'}}),
    {DB:db} as any,'participant','req_receipt',auth);
  assert.equal(receipt.status,200);
  assert.equal((await receipt.json() as {communication_status:string}).communication_status,'NOT_SCHEDULED_CROSS_COMPANY');
  assert.equal((await (await handleVisits(new Request('https://local/visits?primary_workspace_id=primary',
    {headers:{'Idempotency-Key':'visit-operation'}}),{DB:db} as any,'participant','req_receipt_scoped',auth)).json() as {primary_workspace_id:string}).primary_workspace_id,'primary');
  const unassigned=await call(db,{...visit,visit_id:'not-eligible',technician_id:'primary-tech'},'different-key');
  assert.notEqual(unassigned.status,200,'a primary technician is not implicitly eligible in the participant workspace');
});

test('revocation blocks a new participant visit and leaves no partial canonical record', async (t) => {
  const db=await fixture(); t.after(()=>db.getSqliteHandle().close());
  await db.prepare(`INSERT INTO cross_company_commands VALUES('revoke','primary','job','participant','REVOKED',2,2)`).run();
  const result=await call(db,{...visit,visit_id:'after-revoke'},'after-revoke');
  assert.notEqual(result.status,200);
  const hidden=await handleVisits(new Request('https://local/visits'),{DB:db} as any,'participant','req_hidden',auth);
  assert.deepEqual(await hidden.json(),[],'revocation removes participant read access without erasing attribution');
  assert.equal(await db.prepare("SELECT count(*) FROM compliance_visit_events WHERE visit_id='after-revoke'").first('count(*)'),0);
  assert.equal(await db.prepare("SELECT count(*) FROM cross_company_record_responsibilities WHERE record_key='after-revoke'").first('count(*)'),0);
});

test('assigned participant responsibility is immutable for later visit versions', async (t) => {
  const db=await fixture(); t.after(()=>db.getSqliteHandle().close());
  assert.equal((await call(db,visit)).status,200);
  const cancellation={...visit,version:2,status:'CANCELLED',reason:'Site unavailable'};
  assert.equal((await call(db,cancellation,'cancel-visit')).status,200);
  assert.equal(await db.prepare("SELECT count(*) FROM cross_company_record_responsibilities WHERE record_key='participant-visit'").first('count(*)'),1);
});

test('primary business cannot reschedule or cancel a participant-owned visit', async (t) => {
  const db=await fixture(); t.after(()=>db.getSqliteHandle().close());
  assert.equal((await call(db,visit)).status,200);
  const primaryCall=(body:unknown,key:string)=>handleVisits(new Request('https://local/visits',{method:'POST',
    headers:{'Content-Type':'application/json','Idempotency-Key':key},body:JSON.stringify(body)}),{DB:db} as any,'primary','req_primary',auth,()=>1234);
  const reschedule={...visit,primary_workspace_id:undefined,version:2,starts_at:'2027-01-02T05:00:00.000Z'};
  delete (reschedule as {primary_workspace_id?:string}).primary_workspace_id;
  assert.notEqual((await primaryCall(reschedule,'primary-reschedule')).status,200);
  const cancellation={...visit,version:2,status:'CANCELLED',reason:'Site unavailable'};
  delete (cancellation as {primary_workspace_id?:string}).primary_workspace_id;
  assert.notEqual((await primaryCall(cancellation,'primary-cancel')).status,200);
  assert.equal(await db.prepare("SELECT max(version) FROM compliance_visit_events WHERE visit_id='participant-visit'").first('max(version)'),1);
});

test('participant can cancel after job terminalization and technician deactivation while share and actor remain active', async (t) => {
  const db=await fixture(); t.after(()=>db.getSqliteHandle().close());
  assert.equal((await call(db,visit)).status,200);
  await db.prepare("UPDATE compliance_jobs SET status='CANCELLED' WHERE workspace_id='primary' AND id='job'").run();
  await db.prepare("UPDATE workspace_memberships SET membership_status='INACTIVE' WHERE id='pt'").run();
  const cancellation={...visit,version:2,status:'CANCELLED',reason:'Job cancelled'};
  assert.equal((await call(db,cancellation,'terminal-cancel')).status,200);
});

test('0052 database guard rejects direct primary-only mutation of participant-owned visit history', async (t) => {
  const db=await fixture(); t.after(()=>db.getSqliteHandle().close());
  assert.equal((await call(db,visit)).status,200);
  await db.prepare("UPDATE workspace_memberships SET membership_status='INACTIVE' WHERE id='pm'").run();
  await assert.rejects(()=>db.prepare(`INSERT INTO compliance_visit_events
    (workspace_id,visit_id,version,job_id,technician_id,starts_at,duration_minutes,status,reason,actor_id,operation_key)
    VALUES('primary','participant-visit',2,'job','tech','2027-01-02T05:00:00.000Z',60,'SCHEDULED','','coordinator','direct-bypass')`).run(),
    /CROSS_COMPANY_VISIT_OWNER_REQUIRED/);
  assert.equal(await db.prepare("SELECT max(version) FROM compliance_visit_events WHERE visit_id='participant-visit'").first('max(version)'),1);
});

test('receipt lookup preserves baseline behavior when 0052 storage is unavailable', async (t) => {
  const db=await fixture(); t.after(()=>db.getSqliteHandle().close());
  await db.exec('DROP TRIGGER cross_company_record_responsibilities_no_delete; DROP TABLE cross_company_record_responsibilities;');
  const response=await handleVisits(new Request('https://local/visits',{headers:{'Idempotency-Key':'unknown'}}),
    {DB:db} as any,'participant','req_legacy',auth);
  assert.equal(response.status,404);
});

test('cross receipt lookup is canonical-primary scoped while unqualified lookup stays local', async (t) => {
  const db=await fixture(); t.after(()=>db.getSqliteHandle().close());
  assert.equal((await call(db,visit,'collision-key')).status,200);
  const second={...visit,primary_workspace_id:'primary2'};
  assert.equal((await call(db,second,'collision-key')).status,200);
  await db.prepare("INSERT INTO compliance_jobs VALUES('participant','job','OPEN','tech','Local job')").run();
  const local={...visit,primary_workspace_id:undefined};
  delete (local as {primary_workspace_id?:string}).primary_workspace_id;
  assert.equal((await call(db,local,'collision-key')).status,200,'same actor/key can have a local-workspace receipt');
  const get=(query='')=>handleVisits(new Request(`https://local/visits${query}`,{headers:{'Idempotency-Key':'collision-key'}}),
    {DB:db} as any,'participant','req_collision',auth);
  const unqualified=await get();
  assert.equal((await unqualified.json() as {primary_workspace_id?:string}).primary_workspace_id,undefined,'legacy local lookup wins only locally');
  assert.equal((await (await get('?primary_workspace_id=primary')).json() as {primary_workspace_id:string}).primary_workspace_id,'primary');
  assert.equal((await (await get('?primary_workspace_id=primary2')).json() as {primary_workspace_id:string}).primary_workspace_id,'primary2');
  const list=await handleVisits(new Request('https://local/visits'),{DB:db} as any,'participant','req_collision_list',auth);
  const rows=await list.json() as Array<{visit_id:string;primary_workspace_id?:string}>;
  assert.deepEqual(rows.filter(row=>row.visit_id==='participant-visit').map(row=>row.primary_workspace_id).sort(),['primary','primary2',undefined]);
});

test('explicit cross receipt is hidden for revoked share and rejects invalid primary locator', async (t) => {
  const db=await fixture(); t.after(()=>db.getSqliteHandle().close());
  assert.equal((await call(db,visit,'revocable-key')).status,200);
  const get=(primary:string)=>handleVisits(new Request(`https://local/visits?primary_workspace_id=${primary}`,
    {headers:{'Idempotency-Key':'revocable-key'}}),{DB:db} as any,'participant','req_revoked_receipt',auth);
  assert.equal((await get('invalid!')).status,422);
  const outsider={authenticateRequest:async()=>({userId:'outsider',email:'outsider@example.invalid',displayName:'Outsider',
    providerId:'firebase',providerSubjectId:'outsider-sub'})} as any;
  assert.notEqual((await handleVisits(new Request('https://local/visits?primary_workspace_id=primary',
    {headers:{'Idempotency-Key':'revocable-key'}}),{DB:db} as any,'participant','req_unauthorized_receipt',outsider)).status,200);
  await db.prepare("INSERT INTO cross_company_commands VALUES('revoke','primary','job','participant','REVOKED',2,2)").run();
  assert.equal((await get('primary')).status,404);
});
