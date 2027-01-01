import {atomicJourney} from './complianceAtomicJourney.ts';
import { browserJourney } from './complianceBrowserJourney.ts';
import { signingJourney } from './signingJourney.ts';
import { evidenceJourney } from './evidenceJourney.ts';
import { policyDrift } from './compliancePolicyFixture.ts';
import { withdrawalRace } from './complianceRaceFixture.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createFirebaseFixture } from '../support/firebaseTokens.ts';
import { G01_TEST_AUTH, installG01TestAuthFixtures, setG01TestAccountDisabled } from '../support/g01SyntheticFixtures.ts';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createLocalD1Database, type D1Database, type D1PreparedStatement, type LocalD1Database } from '../../backend/db/d1.ts';
import { loadVerifiedMigrations } from '../../backend/db/migrate.ts';
import {loadPreOperationalMigrations,initializePreOperationalDatabase} from '../support/preOperationalMigrations.ts';
import {handleComplianceJobs} from '../../backend/workers/routes/complianceJobs.ts';
import type {AuthContext,Env} from '../../backend/types.ts';
import type {AuthenticationService} from '../../backend/workers/auth.ts';

const guardName = '0014_c1_null_safe_guards.sql';
const verifiedMigrations = new Map(loadVerifiedMigrations().map(m => [m.name, Buffer.from(m.bytes)]));
const guard = verifiedMigrations.get(guardName)!;
const compliance = verifiedMigrations.get('0015_persistent_job_compliance.sql')!;
const userManagement = verifiedMigrations.get('0037_protected_user_management.sql')!;
const signingSessions = verifiedMigrations.get('0040_compliance_signing_sessions.sql')!;
const { createTestHarness } = createRequire(import.meta.url)('wrangler');

async function captureNewJobIds(db:D1Database,journey:()=>Promise<unknown>):Promise<{jobIds:string[];error:unknown}> {
  const before=new Set((await db.prepare('SELECT id FROM compliance_jobs').all<{id:string}>()).results.map(row=>row.id));
  let error:unknown=null;
  try{await journey();}catch(caught){error=caught;}
  const after=(await db.prepare('SELECT id FROM compliance_jobs').all<{id:string}>()).results.map(row=>row.id);
  return {jobIds:after.filter(id=>!before.has(id)),error};
}

function migrationStatements(sql: string): string[] {
  const withoutComments=sql.replace(/^\s*--.*$/gm,'').trim();
  return withoutComments.split(/;\s*(?=(?:CREATE|ALTER|DROP|PRAGMA)\b)/g)
    .map(statement=>statement.trim()).filter(Boolean);
}

async function inventory(db: D1Database) {
  const tables = await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'compliance_%' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('d1_migrations','_cf_METADATA') ORDER BY name").all<{name:string}>();
  return Promise.all(tables.results.map(async ({name}) => {
    const quoted = '"' + name.replaceAll('"', '""') + '"';
    return [name, (await db.prepare('SELECT * FROM ' + quoted).all()).results.map(row => JSON.stringify(row,(key,value)=>{if(name==="workspace_settings" && key==="contract_threshold_cents"){assert.equal(value,330000);return undefined;}return value;})).sort()];
  }));
}

async function exercise(db: D1Database, install: () => Promise<unknown>, file?: string) {
  await db.prepare("UPDATE job_type_compliance_policies SET approved_by=NULL WHERE id='pol-solar-service-v1'").run();
  const before = await inventory(db);
  await install();
  assert.deepEqual(await inventory(db), before, '0014 and 0015 do not change application rows');
  assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, []);
  const sql = 'UPDATE job_type_compliance_policies SET approved_by=? WHERE id=?';
  await assert.rejects(() => db.prepare(sql).bind('fixture', 'pol-solar-service-v1').run(), /immutable/);
  await assert.rejects(() => db.prepare(sql).bind(null, 'pol-solar-install-v1').run(), /immutable/);
  await db.prepare(sql).bind(null, 'pol-solar-service-v1').run();
  await assert.rejects(() => db.prepare("INSERT INTO job_type_required_forms(id,policy_version_id,form_type,required,display_order) VALUES('fixture','pol-solar-service-v1','TCA2',1,0)").run(), /immutable/);
  assert.deepEqual(await inventory(db), before);
  await assert.rejects(() => db.prepare("UPDATE job_type_required_forms SET required=0 WHERE policy_version_id='pol-solar-install-v1'").run(), /cannot be modified/);
  await assert.rejects(() => db.prepare("DELETE FROM job_type_required_forms WHERE policy_version_id='pol-solar-install-v1'").run(), /cannot be deleted/);
  await db.prepare("INSERT INTO users(id,email,created_at,updated_at) VALUES('job-fixture','job-fixture@example.invalid','2026','2026')").run();
  await db.prepare("INSERT INTO workspace_memberships(id,workspace_id,user_id,role,created_at,updated_at) VALUES('job-fixture','solarcell','job-fixture','owner_admin','2026','2026')").run();

  const seed = [
    "INSERT INTO form_definitions(id,workspace_id,brand_id,code,title,created_at,updated_at) VALUES('guard-form','solarcell','solarcell','GUARD-FORM','Switchboard safety inspection','2026','2026')",
    "INSERT INTO form_revisions(id,workspace_id,form_definition_id,version,status,created_at,updated_at) VALUES('guard-rev','solarcell','guard-form','1','DRAFT','2026','2026')",
    "INSERT INTO form_sections(id,workspace_id,revision_id,title,display_order) VALUES('route-section','solarcell','guard-rev','Checks',0)",
    "INSERT INTO form_fields(id,workspace_id,section_id,field_key,label,field_type,required,display_order) VALUES('route-result','solarcell','route-section','result','Result','PASS_FAIL',1,0)",
    "INSERT INTO form_fields(id,workspace_id,section_id,field_key,label,field_type,required,display_order) VALUES('route-photo','solarcell','route-section','proof','Proof','PHOTO',1,1)",
    `INSERT INTO form_fields(id,workspace_id,section_id,field_key,label,field_type,required,display_order,visible_when_json) VALUES('conditional','solarcell','route-section','reason','Explain failure','TEXT',1,2,'{"field":"result","equals":"FAIL"}')`,
    "UPDATE form_revisions SET status='REVIEW' WHERE id='guard-rev'",
    "UPDATE form_revisions SET status='PUBLISHED' WHERE id='guard-rev'",
    "UPDATE form_definitions SET status='ACTIVE',published_revision_id='guard-rev' WHERE id='guard-form'",
    "INSERT INTO job_type_compliance_policies(id,job_type_id,version,status,created_at,updated_at) VALUES('guard-draft','jt-solar-install','fixture','DRAFT','2026','2026')",
    "INSERT INTO job_type_required_forms VALUES('guard-legacy','guard-draft','JSA',1,0)",
    "INSERT INTO policy_catalog_form_rules(id,workspace_id,policy_version_id,form_revision_id,required,display_order) VALUES('guard-rule','solarcell','guard-draft','guard-rev',1,0)",
  ];
  await db.batch(seed.map(sql => db.prepare(sql)));
  await assert.rejects(() => db.prepare("UPDATE job_type_required_forms SET policy_version_id='pol-solar-service-v1' WHERE id='guard-legacy'").run(), /HISTORY_IMMUTABLE/);
  await db.prepare("UPDATE job_type_compliance_policies SET status='PUBLISHED' WHERE id='guard-draft'").run();
  await assert.rejects(() => db.prepare("UPDATE policy_catalog_form_rules SET required=0 WHERE id='guard-rule'").run(), /must be replaced/);
  await assert.rejects(() => db.prepare("DELETE FROM policy_catalog_form_rules WHERE id='guard-rule'").run(), /immutable/);
  const operation = (id: string, action: string, version: number, workspace = 'solarcell') => db.prepare(
    "INSERT INTO compliance_operations VALUES(?,?, 'job-fixture', ?, 'fixture', ?, ?)"
  ).bind(id,workspace,action,version,'a'.repeat(64));
  const create = (op: string, type: string, policy: string) => db.prepare(
    "INSERT INTO compliance_jobs(id,workspace_id,job_type_id,policy_id,title,operation_id) VALUES('fixture','solarcell',?,?, 'Invoice-only fixture',?)"
  ).bind(type,policy,op);
  await assert.rejects(() => db.batch([operation('legacy','CREATE',0), create('legacy','jt-solar-install','pol-solar-install-v1')]), /LEGACY_MAPPING_REQUIRED/);
  await assert.rejects(() => db.batch([operation('scope','CREATE',0,'cctv'), create('scope','jt-solar-service','pol-solar-service-v1')]), /ACTION_DENIED/);
  await assert.rejects(() => db.batch([operation('rollback','CREATE',0), create('rollback','jt-solar-service','pol-solar-service-v1'), db.prepare("INSERT INTO compliance_receipts(operation_id) VALUES('rollback')")]), /OPERATION_UNCONFIRMED/);
  assert.equal(await db.prepare("SELECT count(*) AS n FROM compliance_operations").first('n'), 0);
  assert.equal(await db.prepare("SELECT count(*) AS n FROM compliance_jobs").first('n'), 0);
  assert.equal(await db.prepare("SELECT count(*) AS n FROM compliance_receipts").first('n'), 0);

  for (const boundary of [1,2]) {
    const writes = [operation('boundary','CREATE',0),create('boundary','jt-solar-service','pol-solar-service-v1')];
    await assert.rejects(() => db.batch([...writes.slice(0,boundary),
      db.prepare("INSERT INTO compliance_operations VALUES(NULL,'solarcell','job-fixture','CREATE','fixture',0,'bad')"),
    ]), /constraint/i);
    for (const table of ['compliance_operations','compliance_jobs','compliance_requirements','compliance_receipts','compliance_audit']) {
      assert.equal(await db.prepare('SELECT count(*) AS n FROM '+table).first('n'),0,table+' leaked at boundary '+boundary);
    }
  }
  await db.batch([operation('create','CREATE',0), create('create','jt-solar-service','pol-solar-service-v1')]);
  assert.ok(await db.prepare("SELECT occurred_at FROM compliance_audit WHERE id='create' AND actor_id='job-fixture'").first());
  const add = (id: string, occurrence: string) => db.prepare(
    "INSERT INTO compliance_requirements VALUES('solarcell','fixture',?,'guard-rev','ADDITIONAL',0,'Mistaken addition',?)"
  ).bind(occurrence,id);
  await db.batch([operation('add-one','ADD',1),add('add-one','visit-1')]);
  await db.batch([operation('add-two','ADD',1),add('add-two','visit-2')]);
  await assert.rejects(() => db.batch([operation('duplicate','ADD',1),add('duplicate','visit-1')]), /FORM_ALREADY_ASSIGNED/);
  await assert.rejects(() => db.prepare("INSERT OR REPLACE INTO compliance_operations SELECT * FROM compliance_operations WHERE id='create'").run(), /IDEMPOTENCY_KEY_REUSED/);

  await db.prepare("INSERT INTO users(id,email,created_at,updated_at) VALUES('second-admin','second-admin@example.invalid','2026','2026')").run();
  await db.prepare("INSERT INTO workspace_memberships(id,workspace_id,user_id,role,created_at,updated_at) VALUES('second-admin','solarcell','second-admin','owner_admin','2026','2026')").run();
  await assert.rejects(() => db.batch([operation('withdraw-denied','WITHDRAW',1),db.prepare(
    "INSERT INTO compliance_decisions VALUES('solarcell','fixture','visit-2','WITHDRAW','Added by mistake','job-fixture',1,'withdraw-denied')"
  )]), /EXCEPTION_DENIED/);
  await db.prepare("UPDATE users SET disabled=1 WHERE id='second-admin'").run();
  // The policy/race fixture intentionally starts from 0013 and applies 0014/0015
  // directly. Install the current auth/project-pinning migration only after its
  // compliance dependency exists and all legacy seed edits are complete.
  await db.batch(migrationStatements(userManagement.toString('utf8')).map(statement=>db.prepare(statement)));
  await db.batch(migrationStatements(signingSessions.toString('utf8')).map(statement=>db.prepare(statement)));
  for (const [userId,uid] of [
    ['job-fixture','race-uid-job-fixture'],
    ['second-admin','race-uid-second-admin'],
  ]) {
    await db.prepare("INSERT INTO user_identity_mappings(id,user_id,provider_id,provider_subject_id,created_at,firebase_project_id) VALUES(?,?,'firebase',?,datetime('now'),'cabms-test')")
      .bind(`map-${userId}`,userId,uid).run();
    await db.prepare("INSERT INTO privileged_identity_approvals(id,user_id,provider_id,provider_subject_id,workspace_id,role,granted_at,granted_by) VALUES(?,?,'firebase',?,'solarcell','owner_admin',datetime('now'),'fixture')")
      .bind(`approval-${userId}`,userId,uid).run();
  }
  await installG01TestAuthFixtures(db);
  await withdrawalRace(db,file);
  await policyDrift(db);
  const answer = db.prepare("INSERT INTO compliance_answers VALUES('solarcell','fixture','visit-1',1,'{}','answer')");
  await db.batch([operation('answer','SAVE',1),answer]);
  await assert.rejects(() => db.batch([operation('photo','EVIDENCE',1),db.prepare(
    "INSERT INTO compliance_evidence VALUES('photo','solarcell','fixture','visit-1',1,1,?,'private/fixture','photo')"
  ).bind('b'.repeat(64))]), /EVIDENCE_INVALID/);

  await db.prepare("INSERT INTO compliance_photo_limits(workspace_id,max_bytes,validated_at,validated_by) VALUES('solarcell',10,'2026','job-fixture')").run();
  const photo = (id: string, bytes: number) => db.prepare(
    "INSERT INTO compliance_evidence VALUES(?,'solarcell','fixture','visit-1',1,?,?,?,?)"
  ).bind(id,bytes,'b'.repeat(64),'private/'+id,id);
  await assert.rejects(() => db.batch([operation('oversized','EVIDENCE',1),photo('oversized',11)]), /EVIDENCE_INVALID/);
  for(let n=0;n<20;n++){
    const id='photo-'+n;
    await db.batch([operation(id,'EVIDENCE',1),photo(id,10)]);
  }
  await assert.rejects(() => db.batch([operation('extra-photo','EVIDENCE',1),photo('extra-photo',1)]), /EVIDENCE_INVALID/);
  assert.equal(await db.prepare("SELECT count(*) AS n FROM compliance_evidence").first('n'),20);
  await assert.rejects(() => db.batch([operation('forged-sign','SIGN',1),db.prepare(
    "INSERT INTO compliance_signoffs VALUES('solarcell','fixture','visit-1',1,?,?,'forged-sign')"
  ).bind(JSON.stringify({answers:{forged:true}}),'b'.repeat(64))]), /SIGNOFF_BLOCKED/);
  await db.batch([operation('finding','FINDING',1),db.prepare(
    "INSERT INTO compliance_findings VALUES('finding','solarcell','fixture','visit-1','Unresolved test failure','finding')"
  )]);
  const finish = (id: string) => db.prepare("UPDATE compliance_jobs SET version=2,status='COMPLETED',operation_id=? WHERE id='fixture'").bind(id);
  await assert.rejects(() => db.batch([operation('blocked','COMPLETE',1),finish('blocked')]), /COMPLETION_BLOCKED/);
  await db.batch([operation('resolved','FINDING',1),db.prepare(
    "INSERT INTO compliance_resolutions VALUES('finding','Verified correction','resolved')"
  )]);
  await db.batch([db.prepare("INSERT INTO compliance_operations VALUES('withdraw','solarcell',?,'WITHDRAW','fixture',1,?)")
    .bind(G01_TEST_AUTH.ownerAdmin.userId,'a'.repeat(64)),db.prepare(
    "INSERT INTO compliance_decisions VALUES('solarcell','fixture','visit-2','WITHDRAW','Added by mistake','job-fixture',0,'withdraw')"
  )]);
  assert.equal(await db.prepare("SELECT count(*) AS n FROM compliance_active_requirements WHERE occurrence_key='visit-2'").first('n'),0);

  await assert.rejects(() => db.batch([operation('create','CREATE',0), create('create','jt-solar-service','pol-solar-service-v1')]), /IDEMPOTENCY_KEY_REUSED/);
  const complete = (id: string) => db.prepare("UPDATE compliance_jobs SET version=2,status='COMPLETED',operation_id=? WHERE id='fixture'").bind(id);
  await db.batch([operation('complete','COMPLETE',1),complete('complete')]);
  assert.equal(await db.prepare("SELECT status FROM compliance_jobs WHERE id='fixture'").first('status'), 'COMPLETED');
  await assert.rejects(() => db.batch([operation('terminal','CANCEL',2),db.prepare(
    "UPDATE compliance_jobs SET status='CANCELLED',version=3,operation_id='terminal' WHERE id='fixture'"
  )]), /JOB_STATE_CONFLICT/);

  assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, []);

}

test('0014 and 0015 exact proposals on disposable SQLite', async t => {
  const seed = createLocalD1Database() as LocalD1Database;
  const dir = mkdtempSync(path.join(tmpdir(),'cabms-sqlite-race-'));
  const file = path.join(dir,'fixture.sqlite');
  try {
    await initializePreOperationalDatabase(seed);
    seed.getSqliteHandle().prepare('VACUUM INTO ?').run(file);
    const db=createLocalD1Database(file) as LocalD1Database;
    try {
      await exercise(db,async()=>{await db.exec(guard.toString());await db.exec(compliance.toString());},file);
    } finally {db.getSqliteHandle().close();}
  } finally {seed.getSqliteHandle().close();rmSync(dir,{recursive:true,force:true});}
});

test('0014 and 0015 exact proposals on disposable workerd/D1', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cabms-job-0014-'));
  const sqlDir = path.join(dir, 'sql');
  mkdirSync(sqlDir);

  function write(file: string, value: string | Buffer) {
    writeFileSync(file, value);

  }
  for (const file of loadPreOperationalMigrations()) write(path.join(sqlDir, file.name), file.bytes);
  const configPath = path.join(dir, 'wrangler.json');
  const identity = await createFirebaseFixture();
  write(configPath, JSON.stringify({
    vars: {ENVIRONMENT:'test', FIREBASE_PROJECT_ID:'cabms-test', TEST_PUBLIC_JWKS:JSON.stringify(identity.jwks()), TEST_RUN_ID:randomUUID(), TEST_SETUP_SECRET:randomUUID()},
    name: 'cabms-job-guards', main: path.resolve('tests/support/photoWorker.ts'),
    compatibility_date: '2026-10-28', compatibility_flags: ['nodejs_compat'],
    r2_buckets:[{binding:"PRIVATE_EVIDENCE",bucket_name:"disposable-photo-fixture"}],
    d1_databases: [{binding:'DB',database_name:'disposable-guards',database_id:'disposable-guards',migrations_dir:sqlDir}],
  }));
  const harness = createTestHarness({workers:[{configPath}]});
  t.after(async () => {
    await harness.close();
    const resolved = realpathSync(dir);
    assert.equal(path.dirname(resolved), realpathSync(tmpdir()));
    assert.match(path.basename(resolved), /^cabms-job-0014-/);
    rmSync(resolved, { recursive: true, force: true });
  });
  const {url} = await harness.listen();
  const worker = harness.getWorker('cabms-job-guards');
  await worker.applyD1Migrations('DB');
  const db: D1Database = (await worker.getEnv()).DB;
  await exercise(db, async () => {
    write(path.join(sqlDir, guardName), guard);
    // Harness discovers migration inventory at startup. Each of these independent
    // trigger definitions runs against the same disposable D1 binding.
    const statements = guard.toString('utf8').split(/(?<=END;)\s*(?=CREATE TRIGGER|$)/).filter(statement => statement.trim());
    await db.batch(statements.map(statement => db.prepare(statement)));
    const complianceStatements = compliance.toString('utf8').replace(/^--.*$/gm, '').trim().split(/(?=^(?:CREATE|ALTER) )/m);
    if (!complianceStatements[0].startsWith('CREATE ')) complianceStatements.shift();
    await db.batch(complianceStatements.map(statement => db.prepare(statement)));
  });

  // This historical fixture intentionally stops after 0015 while exercising
  // current Worker routes. Supply the 0031 staging relation they now query;
  // migration constraints and the complete upgrade path are verified by the
  // dedicated evidence-capacity D1 migration test.
  await db.batch([
    db.prepare(`CREATE TABLE compliance_upload_stage_generations (
    generation_id TEXT PRIMARY KEY NOT NULL,
    upload_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    occurrence_key TEXT NOT NULL,
    storage_key TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL CHECK(state IN ('ACTIVE','RETIRED')),
    created_at INTEGER NOT NULL,
    retired_at INTEGER,
    CHECK((state='ACTIVE' AND retired_at IS NULL) OR (state='RETIRED' AND retired_at IS NOT NULL))
  )`),
    db.prepare(`CREATE UNIQUE INDEX compliance_upload_stage_one_active
      ON compliance_upload_stage_generations(upload_id) WHERE state='ACTIVE'`),
    db.prepare(`CREATE INDEX compliance_upload_stage_state_time
      ON compliance_upload_stage_generations(state,created_at)`),
  ]);

  await t.test('authenticated compliance create, read, replay and workspace restrictions', async authTest => {
    const root = '/api/v1/workspaces/';
    const base = root + 'solarcell/compliance-jobs';
    const auth = async (role: keyof typeof G01_TEST_AUTH) => {
      const who = G01_TEST_AUTH[role];
      return 'Bearer ' + await identity.token(who.uid,who.email);
    };
    const office = await auth('officeStaff');
    const technician = await auth('technician');
    const owner = await auth('ownerAdmin');
    const superAdmin = await auth('superAdmin');
    const req = (route: string, init?: RequestInit) => fetch(new URL(route,url),init);
    const post = (authorization: string, title = 'Synthetic route job') => ({
      method:'POST', headers:{Authorization:authorization,'Content-Type':'application/json','Idempotency-Key':'route-create'},
      body:JSON.stringify({title,job_type_id:'jt-solar-service',expected_policy_id:'pol-solar-service-v1'}),
    });
    assert.equal((await req(base)).status,401);
    assert.equal((await req(base,{headers:{Authorization:'Bearer invalid'}})).status,401);
    assert.equal((await req(root+'cctv/compliance-jobs',{headers:{Authorization:office}})).status,403);
    assert.equal((await req(base,post(technician))).status,403);
    const options='/api/v1/workspaces/solarcell/compliance-jobs?view=creation-options';
    assert.equal((await req(options,{headers:{Authorization:technician}})).status,403);
    assert.equal((await req(options.replace('solarcell','cctv'),{headers:{Authorization:office}})).status,403);
    const solarOptions=await req(options,{headers:{Authorization:office}});
    assert.equal(solarOptions.status,200);
    const jobChoices=await solarOptions.json() as {id:string;missing_mandatory_forms:string[]}[];
    assert.deepEqual(jobChoices.find(x=>x.id==='jt-solar-service')?.missing_mandatory_forms,[]);
    assert.deepEqual(jobChoices.find(x=>x.id==='jt-inverter-rep')?.missing_mandatory_forms,['JSA','ELECTRICAL']);
    const settingsUrl=root+'solarcell/settings';
    const setThreshold=async(token:string,cents:number)=>{
      const current=await req(settingsUrl,{headers:{Authorization:owner}});
      assert.equal(current.status,200);
      return req(settingsUrl,{method:'PATCH',headers:{Authorization:token,'If-Match':current.headers.get('etag')!,'Content-Type':'application/json'},
        body:JSON.stringify({contract_threshold_cents:cents})});
    };
    for(const role of [office,technician]) assert.equal((await setThreshold(role,1)).status,403);
    for(const [role,cents] of [[owner,350000],[superAdmin,330000]] as const){
      const response=await setThreshold(role,cents);
      assert.equal(response.status,200,await response.clone().text());
      const saved=await (await req(settingsUrl,{headers:{Authorization:owner}})).json() as {contract_threshold_cents:number};
      assert.equal(saved.contract_threshold_cents,cents);
    }
    const switchStaff=(token:string,from:string,to:string)=>req(root+'solarcell/staff/'+G01_TEST_AUTH.officeStaff.userId+'/role',{
      method:'PATCH',headers:{Authorization:token,'Content-Type':'application/json'},body:JSON.stringify({previous_role:from,role:to})});
    for(const denied of [office,technician]) assert.equal((await switchStaff(denied,'office_staff','technician')).status,403);
    assert.equal((await switchStaff(owner,'office_staff','super_admin')).status,422);
    assert.equal((await switchStaff(owner,'office_staff','technician')).status,200);
    assert.equal((await switchStaff(owner,'office_staff','technician')).status,409);
    assert.equal((await switchStaff(superAdmin,'technician','office_staff')).status,200);
    const created = await req(base,post(office));
    assert.equal(created.status,201,await created.clone().text());
    const receipt = await created.json() as {job_id:string};
    assert.equal((await req(base+'/'+receipt.job_id,{headers:{Authorization:technician}})).status,404);
    for (const authorization of [office,owner,superAdmin]) {
      const detail=await req(base+'/'+receipt.job_id,{headers:{Authorization:authorization}});
      assert.equal(detail.status,200);
      assert.equal((await detail.json() as {customer_contact?:unknown}).customer_contact,null,'legacy schema without a billing binding safely omits contact PII');
    }
    const replay = await req(base,post(office));
    assert.equal(replay.status,201);
    assert.deepEqual(await replay.json(),receipt);
    const changed = await req(base,post(office,'Different payload'));
    assert.equal(changed.status,409);
    assert.equal((await changed.json() as {code:string}).code,'IDEMPOTENCY_KEY_REUSED');
    assert.equal(await db.prepare("SELECT count(*) AS n FROM compliance_jobs WHERE title='Synthetic route job'").first('n'),1);
    await db.batch([
      db.prepare("INSERT INTO compliance_operations VALUES('answer-slot','solarcell',?,'ADD',?,1,?)")
        .bind(G01_TEST_AUTH.officeStaff.userId,receipt.job_id,'a'.repeat(64)),
      db.prepare("INSERT INTO compliance_requirements VALUES('solarcell',?,'route-slot','guard-rev','ADDITIONAL',0,'Answer route fixture','answer-slot')")
        .bind(receipt.job_id),
    ]);
    const save = (authorization: string, key: string, expected = 0, ifMatch = '"1"', result: unknown = 'PASS') =>
      req(base+'/'+receipt.job_id,{method:'PATCH',headers:{Authorization:authorization,'Idempotency-Key':key,'If-Match':ifMatch},
        body:JSON.stringify({occurrence_key:'route-slot',expected_answer_version:expected,answers:{result}})});
    assert.equal((await save(technician,'tech')).status,404);
    assert.equal((await save(office,'version',0,'')).status,428);
    const saved = await save(office,'route-save');
    assert.equal(saved.status,200,await saved.clone().text());
    const answerReceipt = await saved.json();
    assert.deepEqual(await (await save(office,'route-save')).json(),answerReceipt);
    assert.equal((await save(owner,'stale')).status,412);
    const incompleteDraft=await req(base+'/'+receipt.job_id,{method:'PATCH',headers:{Authorization:office,'Idempotency-Key':'incomplete-draft','If-Match':'"1"'},
      body:JSON.stringify({occurrence_key:'route-slot',expected_answer_version:1,answers:{}})});
    assert.equal(incompleteDraft.status,200,`required fields may be left unanswered in a draft: ${await incompleteDraft.clone().text()}`);
    assert.equal((await save(office,'bad-answer',2,'"1"',42)).status,422,'invalid provided values remain rejected while drafts are incomplete');
    assert.equal((await save(owner,'owner-save',2)).status,200);
    const conflicting = await Promise.all([save(office,'race-a',3),save(owner,'race-b',3)]);
    assert.deepEqual(conflicting.map(response=>response.status).sort(),[200,412]);
    await db.batch([
      db.prepare("INSERT INTO compliance_operations VALUES('route-assign','solarcell',?,'ASSIGN',?,1,?)")
        .bind(G01_TEST_AUTH.officeStaff.userId,receipt.job_id,'c'.repeat(64)),
      db.prepare("UPDATE compliance_jobs SET assignee_id=?,version=2,operation_id='route-assign' WHERE id=?")
        .bind(G01_TEST_AUTH.technician.userId,receipt.job_id),
    ]);
    assert.equal((await save(technician,'assigned-tech',4,'"2"')).status,200);
    await authTest.test('private R2 evidence staging, finalization, authorization and reconciliation',async()=>{
      await evidenceJourney(url,base+'/'+receipt.job_id,db,(await worker.getEnv()).PRIVATE_EVIDENCE,{technician,owner,office,superAdmin},5);
    });


    await authTest.test('Run 3 authenticated sign and complete with private evidence',async()=>{
      const staleTech='Bearer '+await identity.token(G01_TEST_AUTH.technician.uid,G01_TEST_AUTH.technician.email,{auth_time:Math.floor(Date.now()/1000)-600});
      await signingJourney(url,base,db,(await worker.getEnv()).PRIVATE_EVIDENCE,{owner,technician,office,superAdmin,staleTech});
    });
    await authTest.test('Run 1c atomic failures and recovery',async t=>atomicJourney(t,url,base,db,{office,owner,technician,superAdmin}));
    await authTest.test('dispatch authorization, conflict, replay and preserved job evidence',async()=>{
      const visits=root+'solarcell/visits';
      const unavailable=await req(visits,{headers:{Authorization:office}});
      assert.equal(unavailable.status,503);
      assert.equal((await unavailable.json() as {code:string}).code,'OPERATIONAL_STORAGE_NOT_READY');
      await db.prepare(verifiedMigrations.get('0016_compliance_visit_events.sql')!.toString('utf8')).run();
      const proposedDetails=verifiedMigrations.get('0017_operational_job_details.sql')!.toString('utf8')
        .replace(/^--.*$/gm,'').trim().split(/(?=^(?:CREATE|ALTER) )/m);
      await db.batch(proposedDetails.map(sql=>db.prepare(sql.trim())));
      const createJob=(fields:Record<string,string>)=>req(base,{...post(office),headers:{...post(office).headers,'Idempotency-Key':randomUUID()},body:JSON.stringify({title:'Dispatch fixture',job_type_id:'jt-solar-install',expected_policy_id:'invoice-with-slot',assignee_id:G01_TEST_AUTH.technician.userId,...fields})});
      assert.equal((await createJob({})).status,422);
      const create=await createJob({customer_name:'Fixture Customer',site_address:'1 Fixture Street'});
      assert.equal(create.status,201);
      const id=(await create.json() as {job_id:string}).job_id;
      const original={visit_id:randomUUID(),job_id:id,version:1,technician_id:G01_TEST_AUTH.technician.userId,starts_at:'2026-11-25T02:00:00.000Z',duration_minutes:90,status:'SCHEDULED',reason:''};
      const call=(actor:string,data?:typeof original,key=randomUUID(),route=visits)=>req(route,{method:data?'POST':'GET',headers:{Authorization:actor,'Content-Type':'application/json',...(data?{'Idempotency-Key':key}:{})},body:data?JSON.stringify(data):undefined});
      assert.equal((await call('',original)).status,401);
      assert.equal((await call(technician,original)).status,403);
      assert.equal((await call(office,original,randomUUID(),root+'cctv/visits')).ok,false);
      const jobBefore=await (await req(base+'/'+id,{headers:{Authorization:office}})).json();
      assert.equal((jobBefore as {job:{customer_name:string;site_address:string}}).job.customer_name,'Fixture Customer');
      assert.equal((jobBefore as {job:{customer_name:string;site_address:string}}).job.site_address,'1 Fixture Street');
      assert.equal((await call(office,{...original,duration_minutes:0})).status,422);
      const assignmentUrl=base+'/'+id+'?operation=ASSIGN';
      const assign=(assignee_id:string|null)=>req(assignmentUrl,{method:'POST',headers:{Authorization:office,'Content-Type':'application/json','Idempotency-Key':randomUUID(),'If-Match':'"1"'},body:JSON.stringify({assignee_id})});
      const key=randomUUID();
      const scheduled=await call(office,original,key);
      assert.equal(scheduled.status,200,JSON.stringify(await scheduled.clone().json().catch(()=>null)));
      const unassign=await assign(null);
      assert.equal((await unassign.json() as {code?:string}).code,'SCHEDULED_VISIT_ASSIGNMENT_CONFLICT');
      assert.equal((await call(office,original,key)).status,200);
      assert.equal((await call(office,{...original,reason:'different'},key)).status,409);
      assert.ok((await (await call(technician)).json() as {job_id:string}[]).some(v=>v.job_id===id));
      const race=await Promise.all(['03','04'].map(h=>call(office,{...original,version:2,starts_at:'2026-11-25T'+h+':00:00.000Z'})));
      assert.deepEqual(race.map(r=>r.status).sort(),[200,412]);
      const winner=await race.find(r=>r.ok)!.json() as typeof original;
      assert.equal(winner.duration_minutes,90);
      assert.equal((await call(office,{...winner,version:3,status:'CANCELLED',reason:'Weather',duration_minutes:60})).status,412);
      assert.equal((await call(office,{...winner,version:3,status:'CANCELLED',reason:'Weather'})).status,200);
      const {visit_history,...afterJob}=await (await req(base+'/'+id,{headers:{Authorization:office}})).json() as {visit_history:{version:number}[]};
      assert.deepEqual({...afterJob,visit_history:[]},jobBefore);
      assert.deepEqual(visit_history.map(event=>event.version),[1,2,3]);
      assert.equal(await db.prepare('SELECT count(*) FROM compliance_visit_events WHERE job_id=?').bind(id).first('count(*)'),3);
      await assert.rejects(()=>db.prepare('UPDATE compliance_visit_events SET duration_minutes=10 WHERE job_id=?').bind(id).run(),/HISTORY_IMMUTABLE/);
      assert.equal((await assign(null)).status,200);
      const inaccessible=await call(office,{...original,visit_id:randomUUID()});
      assert.equal((await inaccessible.json() as {code?:string}).code,'VISIT_ASSIGNEE_MISMATCH');
    });
    await authTest.test('F05 evidence carry-forward at 20-photo limit on 0018 workerd/D1',async()=>{
      const m0018=verifiedMigrations.get('0018_independent_review_remediation.sql')!.toString('utf8')
        .replace(/^--.*$/gm,'').replace(/^\s*PRAGMA\s+[^;]+;/gmi,'');
      const stmts0018:string[]=[];
      let buf='',inTrig=false;
      for(const line of m0018.split(/\r?\n/)){
        const t=line.trim();
        if(!t) continue;
        buf+=(buf?'\n':'')+line;
        if(/^CREATE\s+TRIGGER/i.test(t)) inTrig=true;
        if(inTrig ? /^END;$/i.test(t) : t.endsWith(';')){
          stmts0018.push(buf.trim());
          buf='';inTrig=false;
        }
      }
      await db.batch(stmts0018.map(s=>db.prepare(s)));
      await db.prepare("UPDATE compliance_photo_limits SET max_bytes=614400 WHERE workspace_id='solarcell'").run();
      await db.prepare("UPDATE compliance_job_byte_limits SET max_job_bytes=12288000 WHERE workspace_id='solarcell'").run();
      // Verify 20-photo F05 carry-forward + re-sign without another upload on real workerd/D1.
      const fRes=await req(root+'solarcell/form-definitions',{method:'POST',headers:{Authorization:office,'Content-Type':'application/json'},body:JSON.stringify({
        title:'F05 20-Photo Form',code:'F05-20-001',description:'F05 20-photo carry-forward',category:'Custom',brand_id:'solarcell',
        schema:{sections:[{title:'S',fields:[{key:'notes',label:'Notes',type:'TEXT'},{key:'proof',label:'Proof',type:'PHOTO',required:true}]}]},
      })});
      assert.equal(fRes.status,201);
      const {id:fId,revision_id:fRev}=await fRes.json() as {id:string;revision_id:string};
      const fDet=await (await req(root+'solarcell/form-definitions/'+fId,{headers:{Authorization:office}})).json() as {revisions:Array<{updated_at:string}>};
      assert.equal((await req(root+`solarcell/form-definitions/${fId}/revisions/${fRev}/review`,{method:'POST',headers:{Authorization:office,'Content-Type':'application/json'},body:JSON.stringify({expected_updated_at:fDet.revisions[0].updated_at})})).status,200);
      assert.equal((await req(root+`solarcell/form-definitions/${fId}/revisions/${fRev}/approve`,{method:'POST',headers:{Authorization:owner}})).status,200);
      const jtRes=await req(root+'solarcell/job-types',{method:'POST',headers:{Authorization:office,'Content-Type':'application/json'},body:JSON.stringify({name:'F05 20-Photo JT',code:'F05-20-JT',brandId:'solarcell',isDirectToInvoice:false,formRules:[{form_revision_id:fRev,required:true}]})});
      assert.equal(jtRes.status,201);
      const {id:jtId,policyId:polId}=await jtRes.json() as {id:string;policyId:string};
      assert.equal((await req(root+`solarcell/job-types/${jtId}/policies/${polId}/review`,{method:'POST',headers:{Authorization:office}})).status,200);
      assert.equal((await req(root+`solarcell/job-types/${jtId}/policies/${polId}/approve`,{method:'POST',headers:{Authorization:owner}})).status,200);
      const jRes=await req(base,{method:'POST',headers:{Authorization:office,'Content-Type':'application/json','Idempotency-Key':randomUUID()},body:JSON.stringify({title:'F05 20-Photo Job',job_type_id:jtId,expected_policy_id:polId,customer_name:'C',site_address:'S',assignee_id:G01_TEST_AUTH.technician.userId})});
      assert.equal(jRes.status,201);
      const {job_id:f05Job}=await jRes.json() as {job_id:string};
      await db.prepare("INSERT INTO compliance_signer_grants(workspace_id,revision_id,user_id) VALUES('solarcell',?,'test_g01_usr_technician')").bind(fRev).run();
      const jDet=await (await req(base+'/'+f05Job,{headers:{Authorization:technician}})).json() as {requirements:Array<{occurrence_key:string}>};
      const slot=jDet.requirements[0].occurrence_key;
      assert.equal((await req(base+'/'+f05Job,{method:'PATCH',headers:{Authorization:technician,'Content-Type':'application/json','If-Match':'"1"','Idempotency-Key':randomUUID()},body:JSON.stringify({occurrence_key:slot,expected_answer_version:0,answers:{notes:'v1'}})})).status,200);
      const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4z8AAAAMBAQCc479ZAAAAAElFTkSuQmCC','base64');
      const {createHash}=await import('node:crypto');
      const sha=createHash('sha256').update(png).digest('hex');
      const bucket=(await worker.getEnv()).PRIVATE_EVIDENCE as {put:(k:string,v:Uint8Array)=>Promise<void>};
      const evIds:string[]=[];
      for(let i=0;i<20;i++){
        const pid=`f05-p-${i}`;
        const key=`private/solarcell/${f05Job}/${pid}.png`;
        await bucket.put(key,png);
        await db.batch([
          db.prepare("INSERT INTO compliance_uploads VALUES(?,'solarcell',?,?,?,1,1,'image/png',?,?)").bind(pid,f05Job,slot,G01_TEST_AUTH.technician.userId,png.length,sha),
          db.prepare("INSERT INTO compliance_operations VALUES(?,'solarcell',?,'EVIDENCE',?,1,?)").bind(pid,G01_TEST_AUTH.technician.userId,f05Job,sha),
          db.prepare("INSERT INTO compliance_evidence VALUES(?,'solarcell',?,?,1,?,?,?,?)").bind(pid,f05Job,slot,png.length,sha,key,pid),
        ]);
        evIds.push(pid);
      }
      assert.equal((await req(base+'/'+f05Job+'/forms/'+encodeURIComponent(slot)+'/sign',{method:'POST',headers:{Authorization:technician,'Content-Type':'application/json','Idempotency-Key':randomUUID()},body:JSON.stringify({expected_job_version:1,answer_version:1,intent_version:'cabms-form-attestation-v1',evidence_by_field:{proof:[evIds[0]]}})})).status,200);
      // Save v2 correction -> all 20 photos carry forward automatically; re-sign without another upload!
      assert.equal((await req(base+'/'+f05Job,{method:'PATCH',headers:{Authorization:technician,'Content-Type':'application/json','If-Match':'"1"','Idempotency-Key':randomUUID()},body:JSON.stringify({occurrence_key:slot,expected_answer_version:1,answers:{notes:'v2'}})})).status,200);
      assert.equal(await db.prepare('SELECT count(*) AS n FROM compliance_evidence WHERE job_id=? AND answer_version=2').bind(f05Job).first('n'),20);
      assert.equal(await db.prepare('SELECT count(DISTINCT storage_key) AS n FROM compliance_evidence WHERE job_id=?').bind(f05Job).first('n'),20);
      const jDet2=await (await req(base+'/'+f05Job,{headers:{Authorization:technician}})).json() as {requirements:Array<{photos:Array<{id:string}>}>};
      assert.equal(jDet2.requirements[0].photos.length,20);
      assert.equal((await req(base+'/'+f05Job+'/forms/'+encodeURIComponent(slot)+'/sign',{method:'POST',headers:{Authorization:technician,'Content-Type':'application/json','Idempotency-Key':randomUUID()},body:JSON.stringify({expected_job_version:1,answer_version:2,intent_version:'cabms-form-attestation-v1',evidence_by_field:{proof:[jDet2.requirements[0].photos[0].id]}})})).status,200);
    });
    await authTest.test('interrupted journey captures committed partial job rows',async()=>{
      let partialJobId='';
      const captured=await captureNewJobIds(db,async()=>{
        const response=await req(base,{method:'POST',headers:{Authorization:office,'Content-Type':'application/json','Idempotency-Key':'interrupted-journey-partial-create'},
          body:JSON.stringify({title:'Interrupted partial journey fixture',job_type_id:'jt-solar-service',expected_policy_id:'pol-solar-service-v1',
            customer_name:'Interrupted fixture customer',site_address:'1 Interrupted fixture street'})});
        assert.equal(response.status,201,await response.clone().text());
        partialJobId=(await response.json() as {job_id:string}).job_id;
        throw new Error('synthetic journey interruption after committed create');
      });
      assert.match(String(captured.error),/synthetic journey interruption/);
      assert.deepEqual(captured.jobIds,[partialJobId],'tracker captures the row committed before journey abort');
      const cancelled=await req(base+'/'+partialJobId+'?operation=CANCEL',{method:'POST',headers:{Authorization:office,'Content-Type':'application/json',
        'Idempotency-Key':'interrupted-journey-partial-cleanup','If-Match':'"1"'},body:'{}'});
      assert.equal(cancelled.status,200,await cancelled.clone().text());
    });
    let browserFixtureJobIds:string[]=[];
    if(process.env.CABMS_RUN_COMPLIANCE_BROWSER==='1'){
      await authTest.test('Chrome technician-to-office compliance journey',async()=>{
        const captured=await captureNewJobIds(db,()=>browserJourney(url,base,office,technician,superAdmin,db));
        browserFixtureJobIds=captured.jobIds;
        if(captured.error)throw captured.error;
      });
    }
    // Derive optional Chrome effects from every row actually committed by the
    // journey (even a partial run), independent of fixture naming conventions.
    const chromeRows=browserFixtureJobIds.length?(await db.prepare(`SELECT j.workspace_id,j.status,j.assignee_id,
      EXISTS(SELECT 1 FROM compliance_answers a WHERE a.workspace_id=j.workspace_id AND a.job_id=j.id) AS answered,
      EXISTS(SELECT 1 FROM compliance_visit_events v WHERE v.workspace_id=j.workspace_id AND v.job_id=j.id AND v.status='SCHEDULED'
        AND NOT EXISTS(SELECT 1 FROM compliance_visit_events later WHERE later.workspace_id=v.workspace_id AND later.visit_id=v.visit_id AND later.version>v.version)) AS scheduled
      FROM compliance_jobs j WHERE j.id IN (${browserFixtureJobIds.map(()=>'?').join(',')})`).bind(...browserFixtureJobIds).all<{
        workspace_id:string;status:string;assignee_id:string|null;answered:number;scheduled:number;
      }>()).results:[];
    const chromeTotals=(baseline:{open:number;scheduled:number;in_progress:number},visibleWorkspaces:string[],assignedUserId?:string)=>{
      const rows=chromeRows.filter(row=>visibleWorkspaces.includes(row.workspace_id)&&(!assignedUserId||row.assignee_id===assignedUserId));
      const open=rows.filter(row=>row.status==='OPEN');
      return {open:baseline.open+open.length,scheduled:baseline.scheduled+open.filter(row=>row.scheduled).length,
        in_progress:baseline.in_progress+open.filter(row=>row.answered).length};
    };
    await authTest.test('the authenticated jobs client follows every workspace-scoped page',async()=>{
      for(let batch=0;batch<3;batch++){
        const statements=Array.from({length:35},(_,i)=>{
          const id='pagination-job-'+String(batch*35+i).padStart(3,'0');
          return [
            db.prepare("INSERT INTO compliance_operations VALUES(?,'solarcell',?,'CREATE',?,0,?)")
              .bind(id,G01_TEST_AUTH.officeStaff.userId,id,'a'.repeat(64)),
            db.prepare(`INSERT INTO compliance_jobs(id,workspace_id,job_type_id,policy_id,title,customer_name,site_address,operation_id,assignee_id)
              VALUES(?,'solarcell','jt-solar-service','pol-solar-service-v1','Pagination fixture',?,'Fixture site',?,?)`).bind(id,id==='pagination-job-000'?'Literal%_Needle\u754c\u00e9':'Synthetic',id,id==='pagination-job-000'?G01_TEST_AUTH.technician.userId:null),
          ];
        }).flat();
        await db.batch(statements);
      }
      const insertGlobalJob=(id:string,workspace:string,jobType:string,policy:string,assignee:string|null)=>[
        db.prepare('INSERT INTO compliance_operations VALUES(?,?,?,\'CREATE\',?,0,?)')
          .bind(id+'-create',workspace,G01_TEST_AUTH.superAdmin.userId,id,'c'.repeat(64)),
        db.prepare(`INSERT INTO compliance_jobs(id,workspace_id,job_type_id,policy_id,title,status,version,assignee_id,operation_id,
          customer_name,site_address) VALUES(?,?,?,?,'Business membership fixture','OPEN',1,?,?, 'Synthetic','Fixture site')`)
          .bind(id,workspace,jobType,policy,assignee,id+'-create'),
      ];
      await db.batch([
        db.prepare(`INSERT INTO job_types(id,workspace_id,code,name,brand_id,status,current_policy_version_id,created_at,updated_at,created_by,updated_by)
          VALUES('jt-global-pagination-fixture','cctv','GLOBAL-PAGE-FIXTURE','Global pagination fixture','cctv','ACTIVE','pol-global-pagination-fixture','2026','2026',?,?)`)
          .bind(G01_TEST_AUTH.superAdmin.userId,G01_TEST_AUTH.superAdmin.userId),
        db.prepare(`INSERT INTO job_types(id,workspace_id,code,name,brand_id,status,current_policy_version_id,created_at,updated_at,created_by,updated_by)
          VALUES('jt-global-pagination-missing','smart_home','GLOBAL-PAGE-MISSING','Global pagination missing receipt','smart_home','ACTIVE','pol-global-pagination-missing','2026','2026',?,?)`)
          .bind(G01_TEST_AUTH.superAdmin.userId,G01_TEST_AUTH.superAdmin.userId),
        db.prepare(`INSERT INTO job_type_compliance_policies(id,job_type_id,version,status,is_direct_to_invoice,completion_rule,effective_at,
          created_at,updated_at,created_by,approved_by,approved_at)
          VALUES('pol-global-pagination-fixture','jt-global-pagination-fixture','v1','PUBLISHED',0,'ALL_MANDATORY_FORMS_SIGNED','2026','2026','2026',?,?, '2026')`)
          .bind(G01_TEST_AUTH.superAdmin.userId,G01_TEST_AUTH.superAdmin.userId),
        db.prepare(`INSERT INTO job_type_compliance_policies(id,job_type_id,version,status,is_direct_to_invoice,completion_rule,effective_at,
          created_at,updated_at,created_by,approved_by,approved_at)
          VALUES('pol-global-pagination-missing','jt-global-pagination-missing','v1','PUBLISHED',0,'ALL_MANDATORY_FORMS_SIGNED','2026','2026','2026',?,?, '2026')`)
          .bind(G01_TEST_AUTH.superAdmin.userId,G01_TEST_AUTH.superAdmin.userId),
      ]);
      await db.prepare(`INSERT INTO workspace_memberships(id,workspace_id,user_id,role,created_at,updated_at,membership_status)
        VALUES('global-page-office-cctv-tech','cctv',?,'technician','2026','2026','ACTIVE')`).bind(G01_TEST_AUTH.officeStaff.userId).run();
      await db.batch([
        ...insertGlobalJob('global-pagination-cctv','cctv','jt-global-pagination-fixture','pol-global-pagination-fixture',null),
        ...insertGlobalJob('global-pagination-cctv-office-tech','cctv','jt-global-pagination-fixture','pol-global-pagination-fixture',G01_TEST_AUTH.officeStaff.userId),
        ...insertGlobalJob('global-pagination-solar-tech','solarcell','jt-solar-service','pol-solar-service-v1',G01_TEST_AUTH.technician.userId),
        db.prepare("INSERT INTO compliance_operations VALUES('global-duplicate-create','cctv',?,'CREATE','global-pagination-cctv',0,?)")
          .bind(G01_TEST_AUTH.superAdmin.userId,'d'.repeat(64)),
        db.prepare("INSERT INTO compliance_receipts(operation_id,occurred_at) VALUES('global-duplicate-create','2099-01-01T00:00:00.000Z')"),
      ]);
      const snapshotTrigger=await db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='compliance_snapshot'").first<string>('sql');
      assert.ok(snapshotTrigger);
      await db.prepare('DROP TRIGGER compliance_snapshot').run();
      await db.batch(insertGlobalJob('global-pagination-missing','smart_home','jt-global-pagination-missing','pol-global-pagination-missing',null));
      await db.prepare(snapshotTrigger).run();
      for(const [jobId,visitId,technicianId,actorId] of [
        ['global-pagination-cctv-office-tech','global-office-scheduled',G01_TEST_AUTH.officeStaff.userId,G01_TEST_AUTH.officeStaff.userId],
        ['global-pagination-solar-tech','global-tech-scheduled',G01_TEST_AUTH.technician.userId,G01_TEST_AUTH.officeStaff.userId],
      ]) await db.prepare(`INSERT INTO compliance_visit_events(workspace_id,visit_id,version,job_id,technician_id,starts_at,status,reason,actor_id,operation_key)
        VALUES(?, ?,1,?,?,'2026-12-30T12:00:00.000Z','SCHEDULED','',?,?)`)
        .bind(jobId.includes('cctv')?'cctv':'solarcell',visitId,jobId,technicianId,actorId,visitId).run();
      const globalRequirement=await req(base+'/global-pagination-solar-tech?operation=ADD',{method:'POST',headers:{Authorization:office,'Content-Type':'application/json',
        'Idempotency-Key':'global-dashboard-progress-requirement','If-Match':'"1"'},body:JSON.stringify({revision_id:'guard-rev',occurrence_key:'global-dashboard-progress',reason:'Synthetic global dashboard answer',required:false})});
      assert.equal(globalRequirement.status,200,await globalRequirement.clone().text());
      await db.batch([
        db.prepare("INSERT INTO compliance_operations VALUES('global-dashboard-progress-answer','solarcell',?,'SAVE','global-pagination-solar-tech',1,?)")
          .bind(G01_TEST_AUTH.technician.userId,'f'.repeat(64)),
        db.prepare("INSERT INTO compliance_answers VALUES('solarcell','global-pagination-solar-tech','global-dashboard-progress',1,'{}','global-dashboard-progress-answer')"),
      ]);
      const globalUrl='/api/v1/compliance-jobs?page=1&page_size=1&q=Business%20membership%20fixture&status=OPEN';
      assert.equal((await req(globalUrl)).status,401,'global pagination requires authentication');
      assert.equal((await req(globalUrl,{headers:{Authorization:'Bearer '+await identity.token('unknown-global-user')}})).status,401,
        'unmapped Firebase identity cannot enumerate global jobs');
      assert.equal((await req(globalUrl,{headers:{Authorization:'Bearer '+await identity.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email,{aud:'wrong-project'})}})).status,401,
        'wrong Firebase project cannot enumerate global jobs');
      const allBusiness=await req(globalUrl,{headers:{Authorization:superAdmin}});
      assert.equal(allBusiness.status,200,await allBusiness.clone().text());
      const globalPage=await allBusiness.json() as {jobs:Array<{id:string;workspace_id:string;business_name:string}>;total_count:number;page:number;page_size:number;total_pages:number;dashboard_totals:{open:number;scheduled:number;in_progress:number}};
      assert.equal(globalPage.total_count,4);assert.equal(globalPage.page_size,1);assert.equal(globalPage.total_pages,4);
      assert.ok(['open','scheduled','in_progress'].every(key=>Number.isInteger(globalPage.dashboard_totals[key as keyof typeof globalPage.dashboard_totals])),
        'global pagination includes authorization-scoped SQL dashboard totals');
      assert.deepEqual(globalPage.dashboard_totals,chromeTotals({open:115,scheduled:2,in_progress:3},['solarcell','cctv','smart_home']),
        'hard-coded global totals include all and only authenticated super-admin-visible jobs');
      assert.ok(globalPage.jobs.every(job=>job.business_name));
      const globalScheduled=await req(globalUrl.replace('status=OPEN','status=SCHEDULED'),{headers:{Authorization:superAdmin}});
      const globalInProgress=await req(globalUrl.replace('status=OPEN','status=IN_PROGRESS'),{headers:{Authorization:superAdmin}});
      assert.equal(globalScheduled.status,200,await globalScheduled.clone().text());
      assert.equal(globalInProgress.status,200,await globalInProgress.clone().text());
      assert.equal((await globalScheduled.json() as {total_count:number}).total_count,2,'global SCHEDULED filter recognizes latest scheduled visits across workspaces');
      const globalInProgressBody=await globalInProgress.json() as {jobs:Array<{id:string}>;total_count:number};
      assert.equal(globalInProgressBody.total_count,1,'global IN_PROGRESS accepts a saved-answer job');
      assert.deepEqual(globalInProgressBody.jobs.map(job=>job.id),['global-pagination-solar-tech']);
      const secondGlobal=await req(globalUrl.replace('page=1','page=2'),{headers:{Authorization:superAdmin}});
      assert.equal(secondGlobal.status,200);
      const secondGlobalPage=await secondGlobal.json() as typeof globalPage;
      const thirdGlobal=await req(globalUrl.replace('page=1','page=3'),{headers:{Authorization:superAdmin}});
      assert.equal(thirdGlobal.status,200);
      const thirdGlobalPage=await thirdGlobal.json() as typeof globalPage;
      const fourthGlobal=await req(globalUrl.replace('page=1','page=4'),{headers:{Authorization:superAdmin}});
      assert.equal(fourthGlobal.status,200);
      const fourthGlobalPage=await fourthGlobal.json() as typeof globalPage;
      const createdGlobal=await db.prepare(`SELECT j.id,j.workspace_id FROM compliance_jobs j JOIN compliance_operations o
        ON o.workspace_id=j.workspace_id AND o.target_id=j.id AND o.action='CREATE' LEFT JOIN compliance_receipts r ON r.operation_id=o.id
        WHERE j.title='Business membership fixture' GROUP BY j.id,j.workspace_id
        ORDER BY min(r.occurred_at) IS NULL ASC,min(r.occurred_at) DESC,j.id DESC`).all<{id:string;workspace_id:string}>();
      assert.deepEqual([...globalPage.jobs,...secondGlobalPage.jobs,...thirdGlobalPage.jobs,...fourthGlobalPage.jobs].map(job=>[job.id,job.workspace_id]),
        createdGlobal.results.map(job=>[job.id,job.workspace_id]),'global pages use earliest CREATE receipt, stable ID ties, and missing receipts last');
      assert.equal((await req('/api/v1/compliance-jobs?page=0&page_size=1',{headers:{Authorization:superAdmin}})).status,422);
      const officeGlobal=await req(globalUrl.replace('page_size=1','page_size=10'),{headers:{Authorization:office}});
      assert.equal(officeGlobal.status,200);
      const officeGlobalPage=await officeGlobal.json() as typeof globalPage;
      assert.equal(officeGlobalPage.total_count,2,'same account uses its office role in Solar and technician role in CCTV');
      assert.deepEqual(officeGlobalPage.dashboard_totals,chromeTotals({open:113,scheduled:2,in_progress:3},['solarcell','cctv']),
        'hard-coded mixed-role totals include Solar office access and assigned CCTV technician access only');
      const officeScheduled=await req(globalUrl.replace('status=OPEN','status=SCHEDULED').replace('page_size=1','page_size=10'),{headers:{Authorization:office}});
      assert.deepEqual((await officeScheduled.json() as {jobs:Array<{id:string}>}).jobs.map(job=>job.id).sort(),
        ['global-pagination-cctv-office-tech','global-pagination-solar-tech'].sort());
      assert.deepEqual(new Set(officeGlobalPage.jobs.map(job=>job.workspace_id)),new Set(['solarcell','cctv']));
      assert.ok(officeGlobalPage.jobs.some(job=>job.id==='global-pagination-cctv-office-tech'));
      assert.equal(officeGlobalPage.jobs.some(job=>job.id==='global-pagination-cctv'),false,
        'technician membership in CCTV cannot see an unassigned CCTV job');
      const technicianGlobal=await req(globalUrl,{headers:{Authorization:technician}});
      assert.equal(technicianGlobal.status,200);
      const technicianGlobalPage=await technicianGlobal.json() as typeof globalPage;
      assert.equal(technicianGlobalPage.total_count,1,'technician global count uses that workspace role assignment predicate');
      assert.deepEqual(technicianGlobalPage.dashboard_totals,chromeTotals({open:4,scheduled:1,in_progress:3},['solarcell'],G01_TEST_AUTH.technician.userId),
        'hard-coded technician totals include only assigned jobs in active memberships');
      const technicianScheduled=await req(globalUrl.replace('status=OPEN','status=SCHEDULED'),{headers:{Authorization:technician}});
      assert.deepEqual((await technicianScheduled.json() as {jobs:Array<{id:string}>}).jobs.map(job=>job.id),['global-pagination-solar-tech']);
      assert.deepEqual(technicianGlobalPage.jobs.map(job=>job.id),['global-pagination-solar-tech']);
      const ownerBeforeRevocation=await req(globalUrl.replace('page_size=1','page_size=10'),{headers:{Authorization:owner}});
      assert.equal(ownerBeforeRevocation.status,200);
      assert.equal((await ownerBeforeRevocation.json() as typeof globalPage).total_count,1);
      await db.prepare(`UPDATE privileged_identity_approvals SET revoked_at='2026-12-30T00:00:00.000Z',revoked_by=?
        WHERE user_id=? AND workspace_id='solarcell' AND role='owner_admin' AND revoked_at IS NULL`)
        .bind(G01_TEST_AUTH.superAdmin.userId,G01_TEST_AUTH.ownerAdmin.userId).run();
      const ownerAfterRevocation=await req(globalUrl.replace('page_size=1','page_size=10'),{headers:{Authorization:owner}});
      assert.equal(ownerAfterRevocation.status,200);
      const revokedOwnerPage=await ownerAfterRevocation.json() as typeof globalPage;
      assert.equal(revokedOwnerPage.total_count,0,
        'revoked owner approval removes the protected workspace from global results');
      assert.deepEqual(revokedOwnerPage.dashboard_totals,{open:0,scheduled:0,in_progress:0},
        'revoked protected membership removes all dashboard counts');
      await setG01TestAccountDisabled(db,{userId:G01_TEST_AUTH.officeStaff.userId,workspaceId:'solarcell',disabled:1});
      assert.equal((await req(globalUrl,{headers:{Authorization:office}})).status,401,'disabled account cannot enumerate global jobs');
      await setG01TestAccountDisabled(db,{userId:G01_TEST_AUTH.officeStaff.userId,workspaceId:'solarcell',disabled:0});
      await db.prepare(`INSERT INTO user_admin_membership_events(event_id,workspace_id,user_id,actor_user_id,operation,
        expected_role,next_role,expected_status,next_status,occurred_at)
        VALUES('global-page-suspend-cctv-tech','cctv',?,?,'SUSPEND','technician','technician','ACTIVE','SUSPENDED','2026-12-30T00:00:01.000Z')`)
        .bind(G01_TEST_AUTH.officeStaff.userId,G01_TEST_AUTH.superAdmin.userId).run();
      const officeAfterSuspend=await req(globalUrl.replace('page_size=1','page_size=10'),{headers:{Authorization:office}});
      assert.equal(officeAfterSuspend.status,200);
      const suspendedPage=await officeAfterSuspend.json() as typeof globalPage;
      assert.equal(suspendedPage.total_count,1,'inactive CCTV membership is excluded while Solar membership remains active');
      assert.deepEqual(suspendedPage.dashboard_totals,chromeTotals({open:112,scheduled:1,in_progress:3},['solarcell']),
        'hard-coded totals exclude the suspended CCTV technician membership');
      assert.deepEqual(suspendedPage.jobs.map(job=>job.workspace_id),['solarcell']);
      await db.prepare('DROP TRIGGER compliance_job_site_snapshot_create').run();
      const {jobsClient}=await import('../../src/services/complianceJobsClient.ts');
      const {setApiBase,resetApiBase}=await import('../../src/services/g01Client.ts');
      setApiBase(String(url));
      try{
        const api=jobsClient(async()=>office.slice(7));
        const all=await api.list('solarcell');
        const expected=await db.prepare("SELECT id FROM compliance_jobs WHERE workspace_id='solarcell' ORDER BY id").all<{id:string}>();
        const newestExpected=await db.prepare(`SELECT j.id FROM compliance_jobs j JOIN compliance_operations o
          ON o.workspace_id=j.workspace_id AND o.target_id=j.id AND o.action='CREATE'
          JOIN compliance_receipts r ON r.operation_id=o.id WHERE j.workspace_id='solarcell' AND j.title='Pagination fixture'
          ORDER BY r.occurred_at DESC,j.id DESC`).all<{id:string}>();
        assert.ok(all.length>100);
        assert.deepEqual(all.map(job=>job.id),expected.results.map(row=>row.id),'legacy cursor listing remains ID ordered');
        const page1=await req(base+`?page=1&page_size=10&q=Pagination%20fixture&status=OPEN`,{headers:{Authorization:office}});
        const page2=await req(base+`?page=2&page_size=10&q=Pagination%20fixture&status=OPEN`,{headers:{Authorization:office}});
        assert.equal(page1.status,200,await page1.clone().text());
        assert.equal(page2.status,200,await page2.clone().text());
        const firstPage=await page1.json() as {jobs:Array<{id:string;customer_name?:string;site_address?:string}>;page:number;page_size:number;total_count:number;total_pages:number};
        const secondPage=await page2.json() as typeof firstPage;
        assert.equal(firstPage.page,1);assert.equal(firstPage.page_size,10);
        assert.equal(firstPage.total_count,105);assert.equal(firstPage.total_pages,11);
        assert.equal(secondPage.total_count,firstPage.total_count);
        assert.equal(firstPage.jobs.length,10);assert.equal(secondPage.jobs.length,10);
        assert.equal(firstPage.jobs[0].customer_name,'Synthetic','paginated projection uses existing columns even when the create-validation trigger is absent');
        assert.equal(firstPage.jobs[0].site_address,'Fixture site');
        assert.equal(new Set([...firstPage.jobs,...secondPage.jobs].map(job=>job.id)).size,20,'page rows are disjoint and stable');
        assert.deepEqual([...firstPage.jobs,...secondPage.jobs].map(job=>job.id),newestExpected.results.slice(0,20).map(row=>row.id),
          'numbered pages use immutable CREATE receipt time and stable ID tie-break without changing cursor ordering');
        const search = async (url:string, query:string) => {
          const parsed=new URL(url,'http://worker.test');parsed.searchParams.set('page','1');parsed.searchParams.set('page_size','100');parsed.searchParams.set('q',query);
          const response=await req(parsed.pathname+parsed.search,{headers:{Authorization:office}});
          assert.equal(response.status,200,`${url} q length ${query.length}: ${await response.clone().text()}`);
          return response.json() as Promise<{jobs:Array<{id:string}>;total_count:number}>;
        };
        for(const endpoint of [base,'/api/v1/compliance-jobs']){
          assert.equal((await search(endpoint,'Pagination fixture')).total_count,105,`${endpoint} normal substring search`);
          assert.equal((await search(endpoint,'pagination-job-104')).total_count,1,`${endpoint} job ID search`);
          assert.deepEqual((await search(endpoint,'%_Needle\u754c')).jobs.map(job=>job.id),['pagination-job-000'],`${endpoint} matches literal wildcard characters and multibyte text`);
          // SQLite lower() performs ASCII-only case folding; non-ASCII characters stay exact.
          assert.deepEqual((await search(endpoint,'\u00e9')).jobs.map(job=>job.id),['pagination-job-000'],`${endpoint} matches exact non-ASCII text`);
          assert.equal((await search(endpoint,'\u00c9')).total_count,0,`${endpoint} does not claim unsupported non-ASCII case folding`);
          assert.deepEqual((await search(endpoint,'%')).jobs.map(job=>job.id),['pagination-job-000'],`${endpoint} percent is literal, not a wildcard`);
          assert.deepEqual((await search(endpoint,'_')).jobs.map(job=>job.id),['pagination-job-000'],`${endpoint} underscore is literal, not a wildcard`);
          assert.equal((await search(endpoint,'not a matching fixture')).total_count,0,`${endpoint} valid nonmatching search returns an empty result`);
          assert.ok((await search(endpoint,'   ')).total_count>100,`${endpoint} whitespace-only search behaves as empty`);
          assert.equal((await search(endpoint,'a'.repeat(200))).total_count,0,`${endpoint} accepts maximum ASCII search length`);
          assert.equal((await search(endpoint,'\u754c'.repeat(200))).total_count,0,`${endpoint} accepts maximum multibyte character search length`);
          const oversized=new URL(endpoint,'http://worker.test');oversized.searchParams.set('page','1');oversized.searchParams.set('q','\u754c'.repeat(201));
          const rejected=await req(oversized.pathname+oversized.search,{headers:{Authorization:office}});
          assert.equal(rejected.status,422,`${endpoint} rejects oversized multibyte search`);
        }
        const deniedLiteralSearch=await req('/api/v1/compliance-jobs?page=1&page_size=10&q=global-pagination-cctv',{headers:{Authorization:technician}});
        assert.equal(deniedLiteralSearch.status,200);
        assert.equal((await deniedLiteralSearch.json() as {jobs:Array<{id:string}>}).jobs.some(job=>job.id==='global-pagination-cctv'),false,
          'literal search does not reveal an unassigned cross-workspace job to a technician');
        const capturePageQuery=async(route:string)=>{
          const captured:Array<{query:string;params:unknown[]}>=[];
          const wrap=(statement:D1PreparedStatement,sql:string,params:unknown[]=[]):D1PreparedStatement=>new Proxy(statement,{
            get(target,property){
              if(property==='bind')return (...values:unknown[])=>{
                const bound=target.bind(...values);
                if(sql.includes('WITH page_jobs AS')&&sql.includes('created_receipt AS'))captured.push({query:sql,params:[...values]});
                return wrap(bound,sql,[...values]);
              };
              const value=Reflect.get(target,property,target);
              return typeof value==='function'?value.bind(target):value;
            },
          });
          const tracedDb=new Proxy(db,{get(target,property){
            if(property==='prepare')return (query:string)=>wrap(target.prepare(query),query);
            const value=Reflect.get(target,property,target);
            return typeof value==='function'?value.bind(target):value;
          }});
          const authContext:AuthContext={userId:G01_TEST_AUTH.officeStaff.userId,email:G01_TEST_AUTH.officeStaff.email,
            displayName:null,providerId:'firebase',providerSubjectId:G01_TEST_AUTH.officeStaff.uid};
          const authentication={authenticateRequest:async()=>authContext} as unknown as AuthenticationService;
          const parsed=new URL(route,'http://worker.test');
          const handlerEnv={...await worker.getEnv(),DB:tracedDb} as Env;
          const response=await handleComplianceJobs(new Request(parsed),handlerEnv,
            parsed.pathname==='/api/v1/compliance-jobs'?undefined:'solarcell',undefined,'req_00000000-0000-4000-8000-000000000001',authentication);
          assert.equal(response.status,200,await response.clone().text());
          assert.equal(captured.length,1,`${route} captured exactly its bound paginated-row SQL`);
          return captured[0];
        };
        const oldReceipt=`(SELECT receipt.occurred_at FROM compliance_operations created JOIN compliance_receipts receipt ON receipt.operation_id=created.id
          WHERE created.workspace_id=compliance_jobs.workspace_id AND created.target_id=compliance_jobs.id AND created.action='CREATE'
          ORDER BY receipt.occurred_at ASC,created.id ASC LIMIT 1)`;
        for(const [route,label] of [[base+'?page=1&page_size=10','workspace'],['/api/v1/compliance-jobs?page=1&page_size=10','global']] as const){
          const actual=await capturePageQuery(route);
          const withoutCtes=actual.query.replace(/^WITH page_jobs AS \([\s\S]*?\),created_receipt AS \([\s\S]*?\)\s*SELECT /,'SELECT ');
          assert.notEqual(withoutCtes,actual.query,`${label} benchmark derives from the actual handler SQL`);
          const oldQuery=withoutCtes
            .replace(/\s+LEFT JOIN created_receipt ON (?:created_receipt\.workspace_id=compliance_jobs\.workspace_id AND )?created_receipt\.target_id=compliance_jobs\.id/,'')
            .replace('ORDER BY (created_receipt.occurred_at) IS NULL ASC,created_receipt.occurred_at DESC,',`ORDER BY (${oldReceipt}) IS NULL ASC,${oldReceipt} DESC,`);
          const oldParamsCount=(oldQuery.match(/\?/g)??[]).length;
          const oldParams=actual.params.slice(-oldParamsCount);
          assert.equal(oldParams.length,oldParamsCount,`${label} baseline uses the handler's final filter/limit bindings`);
          const newPlan=(await db.prepare('EXPLAIN QUERY PLAN '+actual.query).bind(...actual.params).all<{detail:string}>()).results.map(row=>row.detail);
          const oldPlan=(await db.prepare('EXPLAIN QUERY PLAN '+oldQuery).bind(...oldParams).all<{detail:string}>()).results.map(row=>row.detail);
          const oldCorrelatedCount=oldPlan.filter(detail=>detail.includes('CORRELATED SCALAR SUBQUERY')).length;
          const newCorrelatedCount=newPlan.filter(detail=>detail.includes('CORRELATED SCALAR SUBQUERY')).length;
          const oldReceiptScans=oldPlan.filter(detail=>detail==='SCAN created').length;
          const newReceiptScans=newPlan.filter(detail=>detail==='SCAN created').length;
          assert.ok(newPlan.some(detail=>detail.includes('MATERIALIZE created_receipt')),`${label} handler plan materializes the filtered receipt aggregate`);
          assert.ok(oldCorrelatedCount>0,`${label} baseline plan includes correlated receipt/history work`);
          assert.ok(oldReceiptScans>newReceiptScans,`${label} baseline repeats receipt operation scans (${oldReceiptScans}); optimized plan scans once (${newReceiptScans})`);
          const timed=async(query:string,params:unknown[])=>{const started=performance.now();for(let iteration=0;iteration<20;iteration++)await db.prepare(query).bind(...params).all();return Math.round((performance.now()-started)*100)/100;};
          const oldMs=await timed(oldQuery,oldParams),newMs=await timed(actual.query,actual.params);
          const receiptPlan=(plan:string[])=>plan.filter(detail=>detail==='SCAN created'||detail.includes('receipt')||detail.includes('created_receipt')||detail.includes('GROUP BY'));
          console.info(`PR80 R05 ${label} actual-handler SQL plan/timing`,JSON.stringify({oldPlan:receiptPlan(oldPlan),newPlan:receiptPlan(newPlan),oldCorrelatedCount,newCorrelatedCount,oldReceiptScans,newReceiptScans,oldMs,newMs,iterations:20}));
        }
        for(const jobId of ['pagination-job-001','pagination-job-002']){
          const assignment=await req(base+'/'+jobId+'?operation=ASSIGN',{method:'POST',headers:{Authorization:office,'Content-Type':'application/json',
            'Idempotency-Key':'dashboard-assign-'+jobId,'If-Match':'"1"'},body:JSON.stringify({assignee_id:G01_TEST_AUTH.technician.userId})});
          assert.equal(assignment.status,200,await assignment.clone().text());
        }
        await db.batch([
          db.prepare(`INSERT INTO compliance_visit_events(workspace_id,visit_id,version,job_id,technician_id,starts_at,status,reason,actor_id,operation_key)
            VALUES('solarcell','dashboard-overlap-fixture',1,'pagination-job-000',?,'2026-12-30T12:00:00.000Z','SCHEDULED','',?,'dashboard-overlap-fixture')`)
            .bind(G01_TEST_AUTH.technician.userId,G01_TEST_AUTH.officeStaff.userId),
          db.prepare(`INSERT INTO compliance_visit_events(workspace_id,visit_id,version,job_id,technician_id,starts_at,status,reason,actor_id,operation_key)
            VALUES('solarcell','dashboard-supersede-fixture',1,'pagination-job-001',?,'2026-12-30T13:00:00.000Z','SCHEDULED','',?,'dashboard-supersede-fixture')`)
            .bind(G01_TEST_AUTH.technician.userId,G01_TEST_AUTH.officeStaff.userId),
          db.prepare(`INSERT INTO compliance_visit_events(workspace_id,visit_id,version,job_id,technician_id,starts_at,status,reason,actor_id,operation_key)
            VALUES('solarcell','dashboard-supersede-fixture',2,'pagination-job-001',?,'2026-12-30T13:00:00.000Z','CANCELLED','Cancelled',?,'dashboard-supersede-fixture-cancel')`)
            .bind(G01_TEST_AUTH.technician.userId,G01_TEST_AUTH.officeStaff.userId),
          db.prepare(`INSERT INTO compliance_visit_events(workspace_id,visit_id,version,job_id,technician_id,starts_at,status,reason,actor_id,operation_key)
            VALUES('solarcell','dashboard-terminal-fixture',1,'pagination-job-002',?,'2026-12-30T14:00:00.000Z','SCHEDULED','',?,'dashboard-terminal-fixture')`)
            .bind(G01_TEST_AUTH.technician.userId,G01_TEST_AUTH.officeStaff.userId),
        ]);
        for(const jobId of ['pagination-job-000','pagination-job-001','pagination-job-002']){
          const currentVersion=jobId==='pagination-job-000'?1:2;
          const addRequirement=await req(base+'/'+jobId+'?operation=ADD',{method:'POST',headers:{Authorization:office,'Content-Type':'application/json',
            'Idempotency-Key':'dashboard-requirement-'+jobId,'If-Match':'"'+currentVersion+'"'},
            body:JSON.stringify({revision_id:'guard-rev',occurrence_key:'dashboard-progress-fixture',reason:'Synthetic dashboard test answer',required:false})});
          assert.equal(addRequirement.status,200,await addRequirement.clone().text());
          const version=await db.prepare('SELECT version FROM compliance_jobs WHERE workspace_id=\'solarcell\' AND id=?').bind(jobId).first<number>('version');
          const operationId='dashboard-answer-'+jobId;
          await db.batch([
            db.prepare("INSERT INTO compliance_operations VALUES(?,'solarcell',?,'SAVE',?,?,?)")
              .bind(operationId,G01_TEST_AUTH.technician.userId,jobId,version,'f'.repeat(64)),
            db.prepare('INSERT INTO compliance_answers VALUES(\'solarcell\',?,?,1,\'{}\',?)')
              .bind(jobId,'dashboard-progress-fixture',operationId),
          ]);
          assert.equal(version,jobId==='pagination-job-000'?1:2);
        }
        const cancelled=await req(base+'/pagination-job-002?operation=CANCEL',{method:'POST',headers:{Authorization:office,'Content-Type':'application/json','Idempotency-Key':'dashboard-terminal-cancel','If-Match':'"2"'},body:'{}'});
        assert.equal(cancelled.status,200,await cancelled.clone().text());
        for(const derivedStatus of ['SCHEDULED','IN_PROGRESS']){
          const unarchivedTerminal=await req(base+`?page=1&page_size=10&q=pagination-job-002&status=${derivedStatus}`,{headers:{Authorization:office}});
          assert.equal((await unarchivedTerminal.json() as {total_count:number}).total_count,0,
            `unarchived CANCELLED jobs with visit and answer history are not ${derivedStatus}`);
        }
        await db.exec(`CREATE TABLE dashboard_archive_fixture(workspace_id TEXT NOT NULL,job_id TEXT NOT NULL,archived_at TEXT NOT NULL,archive_version INTEGER NOT NULL);
          CREATE VIEW job_archive_state AS SELECT workspace_id,job_id,archived_at,archive_version FROM dashboard_archive_fixture;
          INSERT INTO dashboard_archive_fixture VALUES('solarcell','pagination-job-002','2026-12-30T15:00:00.000Z',1);`);
        const assignArchivedOpen=await req(base+'/pagination-job-003?operation=ASSIGN',{method:'POST',headers:{Authorization:office,'Content-Type':'application/json',
          'Idempotency-Key':'dashboard-assign-archived-open','If-Match':'"1"'},body:JSON.stringify({assignee_id:G01_TEST_AUTH.technician.userId})});
        assert.equal(assignArchivedOpen.status,200,await assignArchivedOpen.clone().text());
        const addArchivedRequirement=await req(base+'/pagination-job-003?operation=ADD',{method:'POST',headers:{Authorization:office,'Content-Type':'application/json',
          'Idempotency-Key':'dashboard-requirement-archived-open','If-Match':'"2"'},body:JSON.stringify({revision_id:'guard-rev',occurrence_key:'dashboard-progress-archived',reason:'Synthetic dashboard test answer',required:false})});
        assert.equal(addArchivedRequirement.status,200,await addArchivedRequirement.clone().text());
        await db.batch([
          db.prepare(`INSERT INTO compliance_visit_events(workspace_id,visit_id,version,job_id,technician_id,starts_at,status,reason,actor_id,operation_key)
            VALUES('solarcell','dashboard-archived-open-visit',1,'pagination-job-003',?,'2026-12-30T16:00:00.000Z','SCHEDULED','',?,'dashboard-archived-open-visit')`)
            .bind(G01_TEST_AUTH.technician.userId,G01_TEST_AUTH.officeStaff.userId),
          db.prepare("INSERT INTO compliance_operations VALUES('dashboard-answer-archived-open','solarcell',?,'SAVE','pagination-job-003',2,?)")
            .bind(G01_TEST_AUTH.technician.userId,'f'.repeat(64)),
          db.prepare("INSERT INTO compliance_answers VALUES('solarcell','pagination-job-003','dashboard-progress-archived',1,'{}','dashboard-answer-archived-open')"),
          db.prepare("INSERT INTO dashboard_archive_fixture VALUES('solarcell','pagination-job-003','2026-12-30T16:30:00.000Z',1)"),
        ]);
        const scheduledPage=await req(base+`?page=1&page_size=10&q=Pagination%20fixture&status=SCHEDULED`,{headers:{Authorization:office}});
        assert.equal(scheduledPage.status,200,await scheduledPage.clone().text());
        const scheduledBody=await scheduledPage.json() as {jobs:Array<{id:string}>;total_count:number;dashboard_totals:{open:number;scheduled:number;in_progress:number}};
        assert.equal(scheduledBody.total_count,1,'SCHEDULED filters OPEN jobs with a latest scheduled visit');
        assert.deepEqual(scheduledBody.jobs.map(job=>job.id),['pagination-job-000']);
        assert.deepEqual(scheduledBody.dashboard_totals,chromeTotals({open:110,scheduled:2,in_progress:5},['solarcell']),
          'hard-coded workspace totals include all visible unarchived OPEN jobs and overlapping derived states');
        assert.ok(scheduledBody.dashboard_totals.scheduled>=1&&scheduledBody.dashboard_totals.in_progress>=2,
          'fixture includes scheduled and answered open jobs, including an overlapping job');
        const inProgressPage=await req(base+`?page=1&page_size=10&q=Pagination%20fixture&status=IN_PROGRESS`,{headers:{Authorization:office}});
        assert.equal(inProgressPage.status,200,await inProgressPage.clone().text());
        const inProgressBody=await inProgressPage.json() as {jobs:Array<{id:string}>;total_count:number};
        assert.equal(inProgressBody.total_count,2,'IN_PROGRESS requires a saved answer on an OPEN job');
        assert.deepEqual(inProgressBody.jobs.map(job=>job.id).sort(),['pagination-job-000','pagination-job-001']);
        assert.ok(scheduledBody.jobs.some(job=>inProgressBody.jobs.some(progress=>progress.id===job.id)),
          'a job with a scheduled visit and answers is counted in both derived states');
        const archivedDefault=await req(base+`?page=1&page_size=10&q=pagination-job-002&status=CANCELLED`,{headers:{Authorization:office}});
        const archivedIncluded=await req(base+`?page=1&page_size=10&q=pagination-job-002&status=CANCELLED&include_archived=1`,{headers:{Authorization:office}});
        assert.equal((await archivedDefault.json() as {total_count:number}).total_count,0,'archived terminal job is excluded by default');
        const archivedIncludedBody=await archivedIncluded.json() as {jobs:Array<{id:string}>;total_count:number;dashboard_totals:{open:number;scheduled:number;in_progress:number}};
        assert.equal(archivedIncludedBody.total_count,1);
        assert.deepEqual(archivedIncludedBody.jobs.map(job=>job.id),['pagination-job-002']);
        assert.deepEqual(archivedIncludedBody.dashboard_totals,chromeTotals({open:111,scheduled:3,in_progress:6},['solarcell']),
          'archived non-OPEN job contributes nothing; only archived OPEN job adds one to each total');
        const workspaceTotalsDefault=await req(base+'?page=1&page_size=1',{headers:{Authorization:office}});
        const workspaceTotalsIncluded=await req(base+'?page=1&page_size=1&include_archived=1',{headers:{Authorization:office}});
        const workspaceTotalsDefaultBody=await workspaceTotalsDefault.json() as {dashboard_totals:{open:number;scheduled:number;in_progress:number}};
        const workspaceTotalsIncludedBody=await workspaceTotalsIncluded.json() as typeof workspaceTotalsDefaultBody;
        assert.deepEqual(workspaceTotalsDefaultBody.dashboard_totals,chromeTotals({open:110,scheduled:2,in_progress:5},['solarcell']));
        assert.deepEqual(workspaceTotalsIncludedBody.dashboard_totals,chromeTotals({open:111,scheduled:3,in_progress:6},['solarcell']));
        for(const key of ['open','scheduled','in_progress'] as const)
          assert.equal(workspaceTotalsIncludedBody.dashboard_totals[key],workspaceTotalsDefaultBody.dashboard_totals[key]+1,
            `include_archived adds the archived OPEN fixture to workspace ${key} count`);
        const globalTotalsDefault=await req('/api/v1/compliance-jobs?page=1&page_size=1',{headers:{Authorization:superAdmin}});
        const globalTotalsIncluded=await req('/api/v1/compliance-jobs?page=1&page_size=1&include_archived=1',{headers:{Authorization:superAdmin}});
        const globalTotalsDefaultBody=await globalTotalsDefault.json() as {dashboard_totals:{open:number;scheduled:number;in_progress:number}};
        const globalTotalsIncludedBody=await globalTotalsIncluded.json() as typeof globalTotalsDefaultBody;
        assert.deepEqual(globalTotalsDefaultBody.dashboard_totals,chromeTotals({open:113,scheduled:3,in_progress:5},['solarcell','cctv','smart_home']),
          'hard-coded global totals cover the explicit fixtures across all authorized workspaces');
        assert.deepEqual(globalTotalsIncludedBody.dashboard_totals,chromeTotals({open:114,scheduled:4,in_progress:6},['solarcell','cctv','smart_home']),
          'global include_archived adds the archived OPEN job to all three totals');
        for(const key of ['open','scheduled','in_progress'] as const)
          assert.equal(globalTotalsIncludedBody.dashboard_totals[key],globalTotalsDefaultBody.dashboard_totals[key]+1,
            `include_archived adds the archived OPEN fixture to global ${key} count`);
        const filtered=await req(base+`?page=1&page_size=10&q=not-a-fixture&status=OPEN`,{headers:{Authorization:office}});
        const filteredBody=await filtered.json() as {jobs:unknown[];page:number;page_size:number;total_count:number;total_pages:number;dashboard_totals:{open:number;scheduled:number;in_progress:number}};
        assert.deepEqual({jobs:filteredBody.jobs,page:filteredBody.page,page_size:filteredBody.page_size,total_count:filteredBody.total_count,total_pages:filteredBody.total_pages},
          {jobs:[],page:1,page_size:10,total_count:0,total_pages:0});
        assert.ok(filteredBody.dashboard_totals && ['open','scheduled','in_progress'].every(key=>Number.isInteger(filteredBody.dashboard_totals[key as keyof typeof filteredBody.dashboard_totals])));
        const invalidPage=await req(base+'?page=0&page_size=10',{headers:{Authorization:office}});
        assert.equal(invalidPage.status,422);
        await db.exec(`CREATE TABLE billing_contact_fixture(workspace_id TEXT NOT NULL,job_id TEXT NOT NULL,customer_id TEXT,brand_id TEXT,version INTEGER NOT NULL,state TEXT NOT NULL);
          CREATE VIEW accounting_job_billing_customer AS SELECT workspace_id,job_id,customer_id,brand_id,version,state FROM billing_contact_fixture;
          CREATE TABLE customers(workspace_id TEXT NOT NULL,id TEXT NOT NULL,name TEXT NOT NULL,contact_person TEXT,email TEXT,phone TEXT,PRIMARY KEY(workspace_id,id));
          CREATE TABLE accounting_invoices(workspace_id TEXT NOT NULL,job_id TEXT NOT NULL);`);
        await db.batch([
          db.prepare("INSERT INTO customers VALUES('solarcell','contact-customer','Synthetic Customer','Sam Contact','sam@example.test','+1-555-0100')"),
          db.prepare("INSERT INTO billing_contact_fixture VALUES('solarcell','pagination-job-000','contact-customer','solarcell',1,'LINKED')"),
        ]);
        const officeContact=await req(base+'/pagination-job-000',{headers:{Authorization:office}});
        assert.deepEqual((await officeContact.json() as {customer_contact:unknown}).customer_contact,{contact_person:'Sam Contact',email:'sam@example.test',phone:'+1-555-0100'});
        const technicianDetail=await req(base+'/pagination-job-000',{headers:{Authorization:technician}});
        assert.equal((await technicianDetail.json() as {customer_contact?:unknown}).customer_contact,null,'technician detail does not expose billing contact PII');
        await db.batch([
          db.prepare("INSERT INTO customers VALUES('cctv','foreign-contact','Foreign Workspace Customer','Foreign Contact','foreign@example.test','+1-555-0199')"),
          db.prepare("UPDATE billing_contact_fixture SET customer_id='foreign-contact' WHERE workspace_id='solarcell' AND job_id='pagination-job-000'"),
        ]);
        const foreignContact=await req(base+'/pagination-job-000',{headers:{Authorization:office}});
        assert.equal((await foreignContact.json() as {customer_contact?:unknown}).customer_contact,null,'customer row from another workspace is not joined or exposed');
        await db.prepare("DELETE FROM billing_contact_fixture WHERE workspace_id='solarcell' AND job_id='pagination-job-000'").run();
        const unlinked=await req(base+'/pagination-job-000',{headers:{Authorization:office}});
        assert.equal((await unlinked.json() as {customer_contact?:unknown}).customer_contact,null,'unlinked job has no contact');
        await assert.rejects(()=>api.list('cctv'),{status:403});
        assert.deepEqual((await jobsClient(async()=>superAdmin.slice(7)).list('cctv')).map(job=>job.id),
          ['global-pagination-cctv','global-pagination-cctv-office-tech']);
      }finally{resetApiBase();}
    });
  });
});
