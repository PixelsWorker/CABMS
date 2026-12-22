import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createLocalD1Database } from '../../backend/db/d1.ts';
import { handleComplianceJobs } from '../../backend/workers/routes/complianceJobs.ts';

test('0048 declarations preserve append-only job-scoped history in disposable SQLite', async () => {
  const db = createLocalD1Database();
  try {
    await db.exec('CREATE TABLE users(id TEXT PRIMARY KEY); CREATE TABLE compliance_jobs(workspace_id TEXT NOT NULL,id TEXT NOT NULL,workflow_kind TEXT NOT NULL,PRIMARY KEY(workspace_id,id));');
    await db.exec(readFileSync('migrations/0048_job_technician_attestations.sql','utf8'));
    await db.prepare("INSERT INTO users VALUES('actor')").run();
    await db.prepare("INSERT INTO compliance_jobs VALUES('w','j','MANUAL')").run();
    const add = (version:number,declaration:string) => db.prepare(`INSERT INTO compliance_job_manual_declarations
      (workspace_id,job_id,id,version,third_party_name,organization,declaration,actor_id,occurred_at)
      VALUES('w','j','d',?,'Third party',NULL,?,'actor','2026-12-22')`).bind(version,declaration).run();
    await add(1,'Initial declaration');
    await add(2,'Revised declaration');
    assert.equal(await db.prepare("SELECT count(*) AS n FROM compliance_job_manual_declarations WHERE workspace_id='w' AND job_id='j'").first('n'),2);
    await assert.rejects(() => db.prepare("UPDATE compliance_job_manual_declarations SET declaration='rewritten' WHERE version=1").run(),/HISTORY_IMMUTABLE/);
    await assert.rejects(() => db.prepare("DELETE FROM compliance_job_manual_declarations WHERE version=1").run(),/HISTORY_IMMUTABLE/);
    await assert.rejects(() => db.prepare("INSERT INTO compliance_job_manual_declarations VALUES('w','other','x',1,'Name',NULL,'Statement','actor','now')").run(),/FOREIGN KEY/);
  } finally { /* disposable database */ }
});


test('0048 declaration route authorizes atomically and serializes revisions', async () => {
  const db = createLocalD1Database();
  try {
    await db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY,disabled INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE workspaces(id TEXT PRIMARY KEY);
      CREATE TABLE workspace_memberships(workspace_id TEXT,user_id TEXT,role TEXT,membership_status TEXT);
      CREATE TABLE user_identity_mappings(user_id TEXT,provider_id TEXT,provider_subject_id TEXT,firebase_project_id TEXT);
      CREATE TABLE g01_environment_identity(singleton INTEGER PRIMARY KEY,firebase_project_id TEXT);
      CREATE TABLE privileged_identity_approvals(user_id TEXT,workspace_id TEXT,role TEXT,provider_id TEXT,provider_subject_id TEXT,revoked_at TEXT);
      CREATE TABLE g01_protected_firebase_admins(user_id TEXT,provider_id TEXT,provider_subject_id TEXT,generation INTEGER,operation_id TEXT,firebase_project_id TEXT);
      CREATE TABLE g01_protected_admin_pair_completions(generation INTEGER,operation_id TEXT,firebase_project_id TEXT);
      CREATE VIEW compliance_completion_blockers AS SELECT 1 AS placeholder;
      CREATE TABLE compliance_jobs(workspace_id TEXT NOT NULL,id TEXT NOT NULL,workflow_kind TEXT NOT NULL,status TEXT NOT NULL,assignee_id TEXT,PRIMARY KEY(workspace_id,id));`);
    await db.exec(readFileSync('migrations/0048_job_technician_attestations.sql','utf8'));
    await db.exec(`INSERT INTO g01_environment_identity VALUES(1,'project');
      INSERT INTO users VALUES('staff',0),('tech',0);
      INSERT INTO workspace_memberships VALUES('w1','staff','office_staff','ACTIVE'),('w1','tech','technician','ACTIVE'),('w2','staff','office_staff','ACTIVE');
      INSERT INTO user_identity_mappings VALUES('staff','firebase','staff-sub','project'),('tech','firebase','tech-sub','project');
      INSERT INTO compliance_jobs VALUES('w1','manual','MANUAL','OPEN','staff'),('w1','closed','MANUAL','COMPLETED','tech'),('w2','foreign','MANUAL','OPEN','tech');`);
    const authFor = (userId: string, providerSubjectId: string) => ({ authenticateRequest: async () => ({ userId,email:'x@example.test',displayName:null,providerId:'firebase',providerSubjectId }) } as any);
    const call = (workspace: string, id: string, user='staff', subject=user+'-sub', method='POST', body:any={id:'d',third_party_name:'Third party',declaration:'Declared'}, version?:string) => handleComplianceJobs(
      new Request(`https://local/api/v1/workspaces/${workspace}/compliance-jobs/${id}?view=manual-declarations`,{method,headers:{...(version===undefined?{}:{'If-Match':version}),...(method==='GET'?{}:{'Content-Type':'application/json'})},...(method==='GET'?{}:{body:JSON.stringify(body)})}),
      {DB:db} as any,workspace,id,'request',authFor(user,subject));
    assert.equal((await call('w1','foreign')).status,404,'workspace scoping hides foreign job');
    assert.equal((await call('w1','manual','tech','tech-sub')).status,403,'technician cannot write an unassigned job');
    assert.equal((await call('w1','manual','staff','staff-sub','POST',{id:'x',third_party_name:'Third party',declaration:'Spoof',actor_id:'tech'})).status,422,'caller cannot spoof the audit actor');
    assert.equal((await call('w1','closed')).status,403,'closed jobs reject revisions');
    await db.prepare("INSERT INTO compliance_job_manual_declarations VALUES('w1','closed','historic',1,'Third party',NULL,'Historical declaration','tech','2026-12-22')").run();
    const historical=await (await call('w1','closed','staff','staff-sub','GET')).json() as {declarations:any[]};
    assert.deepEqual(historical.declarations.map(x=>x.declaration),['Historical declaration'],'authorized staff can read closed-job history');
    assert.equal((await handleComplianceJobs(new Request('https://local/?view=manual-declarations'),{DB:db} as any,'w1','manual','r',{authenticateRequest:async()=>null} as any)).status,401);
    const created=await call('w1','manual'); assert.equal(created.status,201);
    assert.equal((await call('w1','manual','staff','staff-sub','PUT',{id:'d',third_party_name:'Third party',declaration:'bad'},'"0"')).status,428,'PUT requires a positive expected version');
    const revisions=await Promise.all([
      call('w1','manual','staff','staff-sub','PUT',{id:'d',third_party_name:'Third party',declaration:'Revision A'},'"1"'),
      call('w1','manual','staff','staff-sub','PUT',{id:'d',third_party_name:'Third party',declaration:'Revision B'},'"1"'),
    ]);
    assert.deepEqual(revisions.map(r=>r.status).sort(),[200,412]);
    assert.equal((await call('w1','manual','staff','staff-sub','PUT',{id:'d',third_party_name:'Third party',declaration:'Stale'},'"1"')).status,412);
    const listed=await (await call('w1','manual','staff','staff-sub','GET')).json() as {declarations:any[]};
    assert.deepEqual(listed.declarations.map(x=>x.version),[1,2]);
  } finally { /* disposable database */ }
});
test('0048 declaration write rechecks membership after preflight', async () => {
  const db = createLocalD1Database();
  try {
    await db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY,disabled INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE workspaces(id TEXT PRIMARY KEY);
      CREATE TABLE workspace_memberships(workspace_id TEXT,user_id TEXT,role TEXT,membership_status TEXT);
      CREATE TABLE user_identity_mappings(user_id TEXT,provider_id TEXT,provider_subject_id TEXT,firebase_project_id TEXT);
      CREATE TABLE g01_environment_identity(singleton INTEGER PRIMARY KEY,firebase_project_id TEXT);
      CREATE TABLE privileged_identity_approvals(user_id TEXT,workspace_id TEXT,role TEXT,provider_id TEXT,provider_subject_id TEXT,revoked_at TEXT);
      CREATE TABLE g01_protected_firebase_admins(user_id TEXT,provider_id TEXT,provider_subject_id TEXT,generation INTEGER,operation_id TEXT,firebase_project_id TEXT);
      CREATE TABLE g01_protected_admin_pair_completions(generation INTEGER,operation_id TEXT,firebase_project_id TEXT);
      CREATE VIEW compliance_completion_blockers AS SELECT 1 AS placeholder;
      CREATE TABLE compliance_jobs(workspace_id TEXT NOT NULL,id TEXT NOT NULL,workflow_kind TEXT NOT NULL,status TEXT NOT NULL,assignee_id TEXT,PRIMARY KEY(workspace_id,id));`);
    await db.exec(readFileSync('migrations/0048_job_technician_attestations.sql','utf8'));
    await db.exec(`INSERT INTO g01_environment_identity VALUES(1,'project');
      INSERT INTO users VALUES('staff',0);
      INSERT INTO workspace_memberships VALUES('w','staff','office_staff','ACTIVE');
      INSERT INTO user_identity_mappings VALUES('staff','firebase','staff-sub','project');
      INSERT INTO compliance_jobs VALUES('w','manual','MANUAL','OPEN','staff');`);
    let raced = false;
    const raceDb = { ...db, prepare(query: string) {
      const statement = db.prepare(query);
      if (/^\s*INSERT INTO compliance_job_manual_declarations/i.test(query)) return {
        bind(...values: unknown[]) { const bound = statement.bind(...values); return {
          ...bound,
          async first<T>(column?: string): Promise<T|null> {
            if (!raced) { raced = true; await db.prepare("UPDATE workspace_memberships SET membership_status='REVOKED' WHERE workspace_id='w' AND user_id='staff'").run(); }
            return bound.first<T>(column);
          },
        }; },
      };
      return statement;
    } } as any;
    const response = await handleComplianceJobs(new Request('https://local/api/v1/workspaces/w/compliance-jobs/manual?view=manual-declarations', {
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:'d',third_party_name:'Third party',declaration:'Declared'}),
    }), {DB:raceDb} as any,'w','manual','race-membership',{
      authenticateRequest:async()=>({userId:'staff',email:'x@example.test',displayName:null,providerId:'firebase',providerSubjectId:'staff-sub'}),
    } as any);
    assert.equal(raced,true,'race was injected at the guarded write statement');
    assert.equal(response.status,412,'revoked membership fails the conditional INSERT');
    assert.equal(await db.prepare('SELECT count(*) AS n FROM compliance_job_manual_declarations').first('n'),0);
  } finally { (db as any).getSqliteHandle().close(); }
});

test('0048 declaration write rechecks technician assignment after preflight', async () => {
  const db = createLocalD1Database();
  try {
    await db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY,disabled INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE workspaces(id TEXT PRIMARY KEY);
      CREATE TABLE workspace_memberships(workspace_id TEXT,user_id TEXT,role TEXT,membership_status TEXT);
      CREATE TABLE user_identity_mappings(user_id TEXT,provider_id TEXT,provider_subject_id TEXT,firebase_project_id TEXT);
      CREATE TABLE g01_environment_identity(singleton INTEGER PRIMARY KEY,firebase_project_id TEXT);
      CREATE TABLE privileged_identity_approvals(user_id TEXT,workspace_id TEXT,role TEXT,provider_id TEXT,provider_subject_id TEXT,revoked_at TEXT);
      CREATE TABLE g01_protected_firebase_admins(user_id TEXT,provider_id TEXT,provider_subject_id TEXT,generation INTEGER,operation_id TEXT,firebase_project_id TEXT);
      CREATE TABLE g01_protected_admin_pair_completions(generation INTEGER,operation_id TEXT,firebase_project_id TEXT);
      CREATE VIEW compliance_completion_blockers AS SELECT 1 AS placeholder;
      CREATE TABLE compliance_jobs(workspace_id TEXT NOT NULL,id TEXT NOT NULL,workflow_kind TEXT NOT NULL,status TEXT NOT NULL,assignee_id TEXT,PRIMARY KEY(workspace_id,id));`);
    await db.exec(readFileSync('migrations/0048_job_technician_attestations.sql','utf8'));
    await db.exec(`INSERT INTO g01_environment_identity VALUES(1,'project');
      INSERT INTO users VALUES('tech',0),('replacement',0);
      INSERT INTO workspace_memberships VALUES('w','tech','technician','ACTIVE'),('w','replacement','technician','ACTIVE');
      INSERT INTO user_identity_mappings VALUES('tech','firebase','tech-sub','project'),('replacement','firebase','replacement-sub','project');
      INSERT INTO compliance_jobs VALUES('w','manual','MANUAL','OPEN','tech');`);
    let raced = false;
    const raceDb = { ...db, prepare(query: string) {
      const statement = db.prepare(query);
      if (/^\s*INSERT INTO compliance_job_manual_declarations/i.test(query)) return {
        bind(...values: unknown[]) { const bound = statement.bind(...values); return {
          ...bound,
          async first<T>(column?: string): Promise<T|null> {
            if (!raced) { raced = true; await db.prepare("UPDATE compliance_jobs SET assignee_id='replacement' WHERE workspace_id='w' AND id='manual'").run(); }
            return bound.first<T>(column);
          },
        }; },
      };
      return statement;
    } } as any;
    const response = await handleComplianceJobs(new Request('https://local/api/v1/workspaces/w/compliance-jobs/manual?view=manual-declarations', {
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:'d',third_party_name:'Third party',declaration:'Declared'}),
    }), {DB:raceDb} as any,'w','manual','race-assignment',{
      authenticateRequest:async()=>({userId:'tech',email:'x@example.test',displayName:null,providerId:'firebase',providerSubjectId:'tech-sub'}),
    } as any);
    assert.equal(raced,true,'race was injected at the guarded write statement');
    assert.equal(response.status,412,'changed assignment fails the conditional INSERT');
    assert.equal(await db.prepare('SELECT count(*) AS n FROM compliance_job_manual_declarations').first('n'),0);
  } finally { (db as any).getSqliteHandle().close(); }
});

