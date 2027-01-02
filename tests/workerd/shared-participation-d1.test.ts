import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createLocalD1Database, type LocalD1Database } from '../../backend/db/d1.ts';
import { handleCrossCompanyJobParticipation } from '../../backend/workers/routes/crossCompanyJobs.ts';

const migration = readFileSync('migrations/0051_cross_company_participation.sql', 'utf8');
const responsibilitiesMigration = readFileSync('migrations/0052_cross_company_visits_compliance.sql', 'utf8');
function authFor(userId: string, subject: string) {
  return { authenticateRequest: async () => ({ userId, email: 'test@example.invalid', displayName: null,
    providerId: 'firebase', providerSubjectId: subject }) } as any;
}
async function fixture() {
  const db = createLocalD1Database() as LocalD1Database;
  await db.exec(`CREATE TABLE workspaces(id TEXT PRIMARY KEY);
    CREATE TABLE users(id TEXT PRIMARY KEY,disabled INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE workspace_memberships(id TEXT PRIMARY KEY,workspace_id TEXT,user_id TEXT,role TEXT,membership_status TEXT);
    CREATE TABLE user_identity_mappings(user_id TEXT,provider_id TEXT,provider_subject_id TEXT,firebase_project_id TEXT);
    CREATE TABLE g01_environment_identity(singleton INTEGER PRIMARY KEY,firebase_project_id TEXT);
    CREATE TABLE privileged_identity_approvals(user_id TEXT,workspace_id TEXT,role TEXT,provider_id TEXT,provider_subject_id TEXT,revoked_at TEXT);
    CREATE TABLE g01_protected_firebase_admins(user_id TEXT,provider_id TEXT,provider_subject_id TEXT,generation INTEGER,operation_id TEXT,firebase_project_id TEXT);
    CREATE TABLE g01_protected_admin_pair_completions(generation INTEGER,operation_id TEXT,firebase_project_id TEXT);
    CREATE TABLE compliance_jobs(workspace_id TEXT NOT NULL,id TEXT NOT NULL,status TEXT NOT NULL,assignee_id TEXT,PRIMARY KEY(workspace_id,id));
    CREATE TABLE workspace_technician_profiles(workspace_id TEXT NOT NULL,user_id TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(workspace_id,user_id));
    CREATE TABLE compliance_visit_events(workspace_id TEXT NOT NULL,visit_id TEXT NOT NULL,version INTEGER NOT NULL,job_id TEXT NOT NULL,
      technician_id TEXT,starts_at TEXT,duration_minutes INTEGER,status TEXT NOT NULL DEFAULT 'SCHEDULED',reason TEXT,actor_id TEXT,operation_key TEXT,
      PRIMARY KEY(workspace_id,visit_id,version));
    CREATE TABLE compliance_requirements(workspace_id TEXT NOT NULL,job_id TEXT NOT NULL,occurrence_key TEXT NOT NULL,PRIMARY KEY(workspace_id,job_id,occurrence_key));
    -- 0052 replaces signing guards/views as well as adding visit attribution;
    -- provide the prerequisite objects those migration definitions target.
    CREATE TABLE compliance_operations(id TEXT PRIMARY KEY,workspace_id TEXT,target_id TEXT,actor_id TEXT,action TEXT,expected_version INTEGER);
    CREATE TABLE compliance_receipts(operation_id TEXT PRIMARY KEY);
    CREATE TABLE compliance_signoffs(workspace_id TEXT,job_id TEXT,occurrence_key TEXT,answer_version INTEGER,
      snapshot_json TEXT,digest TEXT,operation_id TEXT);
    CREATE TABLE compliance_signing_sessions(session_id_hash TEXT PRIMARY KEY,workspace_id TEXT,job_id TEXT,actor_id TEXT,
      idempotency_key_hash TEXT,firebase_auth_time INTEGER,issued_at_ms INTEGER,expires_at_ms INTEGER,created_request_id TEXT,
      revoked_at_ms INTEGER,revoked_reason TEXT,revoked_request_id TEXT);
    CREATE TABLE compliance_signing_session_uses(operation_id TEXT,session_id_hash TEXT,workspace_id TEXT,job_id TEXT,
      actor_id TEXT,occurrence_key TEXT,answer_version INTEGER,used_at_ms INTEGER);
    CREATE TABLE compliance_active_requirements(workspace_id TEXT,job_id TEXT,occurrence_key TEXT,revision_id TEXT);
    CREATE TABLE form_revisions(workspace_id TEXT,id TEXT,status TEXT,form_definition_id TEXT);
    CREATE TABLE form_definitions(workspace_id TEXT,id TEXT,status TEXT);
    CREATE TABLE compliance_signer_grants(workspace_id TEXT,revision_id TEXT,user_id TEXT);`);
  await db.exec(migration);
  await db.exec(responsibilitiesMigration);
  await db.exec(`INSERT INTO workspaces VALUES('primary'),('p1'),('p2'),('foreign');
    INSERT INTO users VALUES('admin',0),('outsider',0);
    INSERT INTO g01_environment_identity VALUES(1,'project');
    INSERT INTO user_identity_mappings VALUES('admin','firebase','admin-sub','project'),('outsider','firebase','outsider-sub','project');
    INSERT INTO workspace_memberships VALUES('m1','primary','admin','owner_admin','ACTIVE'),
      ('m2','p1','admin','owner_admin','ACTIVE'),('m3','p2','admin','owner_admin','ACTIVE'),
      ('m4','foreign','outsider','owner_admin','ACTIVE');
    INSERT INTO privileged_identity_approvals VALUES('admin','primary','owner_admin','firebase','admin-sub',NULL),
      ('admin','p1','owner_admin','firebase','admin-sub',NULL),('admin','p2','owner_admin','firebase','admin-sub',NULL),
      ('outsider','foreign','owner_admin','firebase','outsider-sub',NULL);
    INSERT INTO compliance_jobs VALUES('primary','job','OPEN',NULL),('primary','other-job','OPEN',NULL);
    INSERT INTO compliance_visit_events(workspace_id,visit_id,version,job_id,status,reason) VALUES('primary','visit-1',1,'job','CANCELLED','fixture');
    INSERT INTO compliance_requirements VALUES('primary','job','occurrence-1');`);
  return db;
}
function call(db: LocalD1Database, action: 'add'|'reactivate'|'revoke', participant: string,
  version: number, key: string, acting = 'primary', user='admin', subject=user+'-sub') {
  return handleCrossCompanyJobParticipation(new Request('https://local/participation', { method:'POST',
    headers: {'Content-Type':'application/json','Idempotency-Key':key,'If-Match':`"${version}"`}, body:'{}' }),
    {DB:db} as any,acting,'primary','job',participant,action,'req_test',authFor(user,subject));
}

test('0051 transition schema serializes versions, enforces capacity and preserves history', async (t) => {
  const db = await fixture(); t.after(() => db.getSqliteHandle().close());
  const add = (participant: string, version: number, action='ADD') => db.prepare(`INSERT INTO cross_company_commands
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(`op-${participant}-${version}`, 'primary','admin',`key-${participant}-${version}`,
      'primary','job',participant,action,version-1,version,action==='REVOKE'?'REVOKED':'ACTIVE','a'.repeat(64),Date.now()).run();
  await add('p1',1); await add('p2',1);
  await assert.rejects(() => add('foreign',1), /CROSS_COMPANY_VERSION_OR_CAPACITY_CONFLICT/);
  await db.prepare(`INSERT INTO cross_company_commands VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind('revoke','primary','admin','revoke-p1','primary','job','p1','REVOKE',1,2,'REVOKED','b'.repeat(64),Date.now()).run();
  await add('foreign',1);
  const active = await db.prepare(`SELECT participant_workspace_id FROM cross_company_participation
    WHERE primary_workspace_id='primary' AND job_id='job' AND state='ACTIVE'`).all<{participant_workspace_id:string}>();
  assert.deepEqual(active.results.map(x=>x.participant_workspace_id).sort(), ['foreign','p2']);
  await assert.rejects(() => db.prepare("UPDATE cross_company_commands SET state='ACTIVE' WHERE operation_id='revoke'").run(), /CROSS_COMPANY_HISTORY_IMMUTABLE/);
  await assert.rejects(() => db.prepare("DELETE FROM cross_company_commands WHERE operation_id='revoke'").run(), /CROSS_COMPANY_HISTORY_IMMUTABLE/);
  await assert.rejects(() => db.prepare(`INSERT OR REPLACE INTO cross_company_commands VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind('op-p1-1','primary','admin','replacement-key','primary','job','p1','REVOKE',1,2,'REVOKED','c'.repeat(64),Date.now()).run(), /CROSS_COMPANY_VERSION_OR_CAPACITY_CONFLICT/);
});

test('0052 responsibility attribution is one-time, job-scoped, and survives participation revocation', async (t) => {
  const db = await fixture(); t.after(() => db.getSqliteHandle().close());
  await db.prepare(`INSERT INTO cross_company_commands VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind('add-p1','primary','admin','add-p1','primary','job','p1','ADD',0,1,'ACTIVE','a'.repeat(64),Date.now()).run();
  const assign = (kind: string, key: string, owner: string, version=1) => db.prepare(`INSERT INTO cross_company_record_responsibilities
    (primary_workspace_id,job_id,record_kind,record_key,record_version,responsible_workspace_id,assigned_by_user_id,assigned_at_ms)
    VALUES('primary','job',?,?,?,?, 'admin',?)`).bind(kind,key,version,owner,Date.now()).run();
  await assign('VISIT','visit-1','p1');
  await assign('COMPLIANCE_OCCURRENCE','occurrence-1','primary');
  await db.prepare(`INSERT INTO cross_company_commands VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind('revoke-p1','primary','admin','revoke-p1','primary','job','p1','REVOKE',1,2,'REVOKED','b'.repeat(64),Date.now()).run();
  assert.equal(await db.prepare(`SELECT responsible_workspace_id FROM cross_company_record_responsibilities
    WHERE primary_workspace_id='primary' AND job_id='job' AND record_kind='VISIT' AND record_key='visit-1'`).first('responsible_workspace_id'),'p1');
  await assert.rejects(() => assign('VISIT','visit-2','primary'), /CROSS_COMPANY_RECORD_NOT_FOUND/);
  await assert.rejects(() => assign('VISIT','visit-1','primary'), /CROSS_COMPANY_RECORD_OWNER_IMMUTABLE/);
  await assert.rejects(() => db.prepare(`UPDATE cross_company_record_responsibilities SET responsible_workspace_id='primary'`).run(), /CROSS_COMPANY_RECORD_OWNER_IMMUTABLE/);
  await assert.rejects(() => db.prepare(`DELETE FROM cross_company_record_responsibilities`).run(), /CROSS_COMPANY_RECORD_OWNER_IMMUTABLE/);
  await assert.rejects(() => assign('VISIT','visit-2','missing-workspace'), /CROSS_COMPANY_PARTICIPATION_REQUIRED_OR_JOB_TERMINAL/);
});

test('0051 route requires approved dual membership at write and handles idempotency/revocation', async (t) => {
  const db = await fixture(); t.after(() => db.getSqliteHandle().close());
  assert.equal((await call(db,'add','p1',0,'add-1')).status,201);
  assert.equal((await call(db,'add','p1',0,'add-1')).status,200,'same actor/input gets its receipt');
  assert.equal((await call(db,'add','p1',0,'add-1','primary','admin','wrong-sub')).status,404,'unauthenticated identity cannot read receipt');
  assert.equal((await call(db,'add','p1',0,'add-different')).status,409,'duplicate add is not a new success');
  await db.prepare("UPDATE privileged_identity_approvals SET revoked_at='now' WHERE workspace_id='p2'").run();
  assert.equal((await call(db,'add','p2',0,'approval-revoked')).status,409,'mutation rechecks both approvals in SQL');
  assert.equal((await call(db,'revoke','p1',1,'revoke-1','p1')).status,201,'participant admin can revoke while locator remains canonical');
  assert.equal(await db.prepare("SELECT state FROM cross_company_participation WHERE primary_workspace_id='primary' AND job_id='job' AND participant_workspace_id='p1'").first('state'),'REVOKED');
});

test('terminal jobs reject adds/reactivations and new record responsibility assignments but allow revocation', async (t) => {
  const db = await fixture(); t.after(() => db.getSqliteHandle().close());
  assert.equal((await call(db,'add','p1',0,'initial')).status,201);
  await db.prepare("UPDATE compliance_jobs SET status='CANCELLED' WHERE workspace_id='primary' AND id='job'").run();
  assert.equal((await call(db,'revoke','p1',1,'terminal-revoke')).status,201);
  assert.equal((await call(db,'reactivate','p1',2,'terminal-reactivate')).status,409);
  await assert.rejects(() => db.prepare(`INSERT INTO cross_company_commands VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind('terminal-add','primary','admin','terminal-add','primary','job','p2','ADD',0,1,'ACTIVE','c'.repeat(64),Date.now()).run(),
    /CROSS_COMPANY_VERSION_OR_CAPACITY_CONFLICT/);
  await assert.rejects(() => db.prepare(`INSERT INTO cross_company_commands VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind('terminal-reactivate','primary','admin','terminal-reactivate','primary','job','p1','REACTIVATE',2,3,'ACTIVE','d'.repeat(64),Date.now()).run(),
    /CROSS_COMPANY_VERSION_OR_CAPACITY_CONFLICT/);
  assert.equal((await call(db,'add','p2',0,'route-terminal-add')).status,409);
  await assert.rejects(() => db.prepare(`INSERT INTO cross_company_record_responsibilities
    (primary_workspace_id,job_id,record_kind,record_key,record_version,responsible_workspace_id,assigned_by_user_id,assigned_at_ms)
    VALUES('primary','job','VISIT','visit-1',1,'primary','admin',?)`).bind(Date.now()).run(), /CROSS_COMPANY_PARTICIPATION_REQUIRED_OR_JOB_TERMINAL/);
  await db.prepare("UPDATE compliance_jobs SET status='COMPLETED' WHERE workspace_id='primary' AND id='job'").run();
  await assert.rejects(() => db.prepare(`INSERT INTO cross_company_commands VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind('completed-add','primary','admin','completed-add','primary','job','p2','ADD',0,1,'ACTIVE','e'.repeat(64),Date.now()).run(),
    /CROSS_COMPANY_VERSION_OR_CAPACITY_CONFLICT/);
  await assert.rejects(() => db.prepare(`INSERT INTO cross_company_commands VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind('completed-reactivate','primary','admin','completed-reactivate','primary','job','p1','REACTIVATE',2,3,'ACTIVE','f'.repeat(64),Date.now()).run(),
    /CROSS_COMPANY_VERSION_OR_CAPACITY_CONFLICT/);
});

test('0052 requires an actual visit or occurrence scoped to the same canonical job', async (t) => {
  const db = await fixture(); t.after(() => db.getSqliteHandle().close());
  const assign = (kind: string, key: string, owner: string, version = 1) => db.prepare(`INSERT INTO cross_company_record_responsibilities
    (primary_workspace_id,job_id,record_kind,record_key,record_version,responsible_workspace_id,assigned_by_user_id,assigned_at_ms)
    VALUES('primary','job',?,?,?, ?, 'admin', ?)` ).bind(kind,key,version,owner,Date.now()).run();
  await assign('VISIT','visit-1','primary');
  await assign('COMPLIANCE_OCCURRENCE','occurrence-1','primary');
  for (const length of [129, 200]) {
    const key = 'k'.repeat(length);
    await db.prepare(`INSERT INTO compliance_requirements VALUES('primary','job',?)`).bind(key).run();
    await assign('COMPLIANCE_OCCURRENCE',key,'primary');
  }
  await assert.rejects(() => assign('COMPLIANCE_OCCURRENCE','k'.repeat(201),'primary'), /CROSS_COMPANY_RECORD_NOT_FOUND/);
  await assert.rejects(() => assign('VISIT','missing','primary'), /CROSS_COMPANY_RECORD_NOT_FOUND/);
  await assert.rejects(() => assign('VISIT','visit-1-v2','primary',2), /CROSS_COMPANY_RECORD_NOT_FOUND/);
  await assert.rejects(() => db.prepare(`INSERT INTO cross_company_record_responsibilities
    (primary_workspace_id,job_id,record_kind,record_key,record_version,responsible_workspace_id,assigned_by_user_id,assigned_at_ms)
    VALUES('primary','other-job','VISIT','visit-1',1,'primary','admin',?)`).bind(Date.now()).run(), /CROSS_COMPANY_RECORD_NOT_FOUND/);
});
