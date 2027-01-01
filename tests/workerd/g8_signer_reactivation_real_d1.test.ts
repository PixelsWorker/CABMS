import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { loadVerifiedMigrations } from '../../backend/db/migrate.ts';
import { handleCrossCompanyJobParticipation } from '../../backend/workers/routes/crossCompanyJobs.ts';
import { handleComplianceJobs } from '../../backend/workers/routes/complianceJobs.ts';
import { handleSignComplete } from '../../backend/workers/routes/signComplete.ts';
import { G01_TEST_AUTH, installG01TestAuthFixtures, applyG01TestMembershipEvent } from '../support/g01SyntheticFixtures.ts';

const { createTestHarness } = createRequire(import.meta.url)('wrangler');

test('G8.09 reactivation does not restore old cross-business signer grants on disposable Workerd/D1', { timeout: 120_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cabms-g809-signing-d1-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const migrationsDir = join(dir, 'migrations'); mkdirSync(migrationsDir);
  for (const migration of loadVerifiedMigrations()) writeFileSync(join(migrationsDir, migration.name), migration.bytes);
  const fixture = await import('../support/firebaseTokens.ts').then(m => m.createFirebaseFixture());
  const name = `g809-signing-${randomUUID()}`, secret = randomUUID();
  const config = join(dir, 'wrangler.json');
  writeFileSync(config, JSON.stringify({ name, main: resolve('tests/support/worker.ts'), compatibility_date: '2026-10-28',
    compatibility_flags: ['nodejs_compat'], d1_databases: [{ binding: 'DB', database_name: 'g809-disposable', database_id: randomUUID(), migrations_dir: migrationsDir }],
    vars: { ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test', TEST_PUBLIC_JWKS: JSON.stringify(fixture.jwks()), TEST_RUN_ID: randomUUID(), TEST_SETUP_SECRET: secret } }));
  const harness = createTestHarness({ workers: [{ configPath: config }] });
  try {
    await harness.listen();
    const worker = harness.getWorker(name); await worker.applyD1Migrations('DB');
    const db = (await worker.getEnv()).DB;
    await installG01TestAuthFixtures(db);
    assert.equal(await db.prepare("SELECT count(*) FROM compliance_signing_sessions WHERE responsible_workspace_id=''").first('count(*)'),0,
      'migration leaves no ambiguous empty-attribution signing sessions');
    const primary = 'solarcell', participant = 'smart_home', participantB = 'cctv', job = 'g809-job';
    const admin = G01_TEST_AUTH.superAdmin, otherAdmin = G01_TEST_AUTH.superAdminSecond, tech = G01_TEST_AUTH.technician;
    const template = await db.prepare(`SELECT t.id AS job_type_id,p.id AS policy_id,t.brand_id FROM job_types t
      JOIN job_type_compliance_policies p ON p.job_type_id=t.id AND p.id=t.current_policy_version_id
      WHERE t.workspace_id=? AND t.status='ACTIVE' AND p.status='PUBLISHED'
        AND NOT EXISTS(SELECT 1 FROM job_type_required_forms l WHERE l.policy_version_id=p.id AND l.required=1) LIMIT 1`)
      .bind(primary).first() as {job_type_id:string;policy_id:string;brand_id:string}|null;
    assert.ok(template);
    await db.prepare(`INSERT INTO form_definitions(id,workspace_id,brand_id,code,title,status,created_at,updated_at,created_by)
      VALUES('g809-form',?,?, 'G809-TEST','Synthetic G8.09 Test Form','DRAFT','2026-12-31','2026-12-31',?)`)
      .bind(primary,template.brand_id,admin.userId).run();
    await db.prepare(`INSERT INTO form_revisions(id,workspace_id,form_definition_id,version,status,created_at,updated_at,created_by)
      VALUES('g809-rev',?,'g809-form','v1','DRAFT','2026-12-31','2026-12-31',?)`).bind(primary,admin.userId).run();
    await db.prepare(`UPDATE form_revisions SET status='REVIEW' WHERE id='g809-rev'`).run();
    await db.prepare(`UPDATE form_revisions SET status='PUBLISHED',approved_by=?,approved_at='2026-12-31' WHERE id='g809-rev'`).bind(admin.userId).run();
    await db.prepare(`UPDATE form_definitions SET status='ACTIVE',published_revision_id='g809-rev' WHERE id='g809-form'`).run();
    const rev = { id:'g809-rev' };
    const digest = createHash('sha256').update('g8.09-d1-fixture').digest('hex');
    await db.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint)
      VALUES('g809-create',?,?,'CREATE',?,0,?)`).bind(primary, admin.userId, job, digest).run();
    await db.prepare(`INSERT INTO compliance_jobs(id,workspace_id,job_type_id,policy_id,title,status,version,assignee_id,
      operation_id,customer_name,site_address,workflow_kind,brand_id) VALUES(?,?,?,?,'G8.09 synthetic job','OPEN',1,NULL,
      'g809-create','Synthetic customer','Synthetic site','TYPED',?)`)
      .bind(job, primary, template.job_type_id, template.policy_id, template.brand_id).run();
    const auth = (user: typeof G01_TEST_AUTH[keyof typeof G01_TEST_AUTH]) => ({ authenticateRequest: async () => ({ userId:user.userId, providerId:'firebase', providerSubjectId:user.uid }) }) as any;
    const participation = (actorWorkspace:string, action:'add'|'revoke'|'reactivate', version:number, key:string, actor=auth(admin), target=participant) =>
      handleCrossCompanyJobParticipation(new Request('https://local.invalid/participation', { method:'POST', headers:{'Content-Type':'application/json','Idempotency-Key':key,'If-Match':`"${version}"`}, body:'{}' }),
        { DB:db } as any, actorWorkspace, primary, job, target, action, `req-${key}`, actor);
    assert.equal((await participation(primary,'add',0,'g809-add')).status,201);
    await db.prepare(`INSERT INTO workspace_memberships(id,workspace_id,user_id,role,created_at,updated_at,membership_status)
      VALUES('g809-tech-membership',?,?,'technician',datetime('now'),datetime('now'),'ACTIVE')`).bind(participant,tech.userId).run();
    await db.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint)
      VALUES('g809-add-requirement',?,?,'ADD',?,1,?)`).bind(primary,admin.userId,job,createHash('sha256').update('g809-add-requirement').digest('hex')).run();
    await db.prepare(`INSERT INTO compliance_requirements(workspace_id,job_id,occurrence_key,revision_id,origin,required,reason,operation_id)
      VALUES(?,?, 'g809:slot',?,'ADDITIONAL',1,'G8.09 disposable test','g809-add-requirement')`).bind(primary,job,rev.id).run();

    const adminToken = await fixture.token(admin.uid,admin.email), techToken = await fixture.token(tech.uid,tech.email);
    await db.prepare(`INSERT INTO compliance_signer_grants(workspace_id,revision_id,user_id) VALUES(?,?,?)`).bind(primary,rev.id,admin.userId).run();
    const primarySession=await worker.fetch(`http://localhost/api/v1/workspaces/${primary}/compliance-jobs/${job}/signing-sessions`,{method:'POST',headers:{Authorization:`Bearer ${adminToken}`,'Content-Type':'application/json','Idempotency-Key':'g809-primary-session'},body:JSON.stringify({session_secret:randomUUID().replaceAll('-','')+randomUUID().replaceAll('-',''),occurrence_key:'g809:slot'})});
    assert.equal(primarySession.status,201,`primary workspace signer can create session: ${await primarySession.clone().text()}`);
    const assignmentUrl = `http://localhost/api/v1/workspaces/${primary}/compliance-jobs/${job}?view=compliance-responsibility`;
    await db.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint)
      SELECT 'g809-add-spaced',workspace_id,?,'ADD',id,version,? FROM compliance_jobs WHERE workspace_id=? AND id=?`).bind(admin.userId,createHash('sha256').update('g809-add-spaced').digest('hex'),primary,job).run();
    await db.prepare(`INSERT INTO compliance_requirements(workspace_id,job_id,occurrence_key,revision_id,origin,required,reason,operation_id)
      VALUES(?,?, 'follow up',?,'ADDITIONAL',1,'Occurrence validation regression','g809-add-spaced')`).bind(primary,job,rev.id).run();
    const invalidPerformer=await worker.fetch(assignmentUrl,{method:'POST',headers:{Authorization:`Bearer ${adminToken}`,'Content-Type':'application/json','Idempotency-Key':'g809-invalid-performer','If-Match':'"0"'},body:JSON.stringify({occurrence_key:'follow up',responsible_workspace_id:participant,performing_technician_user_id:'nonexistent-technician',user_ids:[]})});
    assert.notEqual(invalidPerformer.status,201,'ineligible performer cannot be assigned');
    assert.equal(await db.prepare(`SELECT count(*) AS n FROM cross_company_compliance_assignments WHERE primary_workspace_id=? AND job_id=? AND occurrence_key='follow up'`).bind(primary,job).first('n'),0,'failed performer insert rolls back responsibility assignment');
    const spacedAssignment=await worker.fetch(assignmentUrl,{method:'POST',headers:{Authorization:`Bearer ${adminToken}`,'Content-Type':'application/json','Idempotency-Key':'g809-spaced-assignment','If-Match':'"0"'},body:JSON.stringify({occurrence_key:'follow up',responsible_workspace_id:participant,performing_technician_user_id:tech.userId,user_ids:[]})});
    assert.equal(spacedAssignment.status,201,`existing ADD occurrence keys remain assignable: ${await spacedAssignment.clone().text()}`);
    const assign = (version:number,key:string) => worker.fetch(assignmentUrl,{method:'POST',headers:{Authorization:`Bearer ${adminToken}`,'Content-Type':'application/json','Idempotency-Key':key,'If-Match':`"${version}"`},body:JSON.stringify({occurrence_key:'g809:slot',responsible_workspace_id:participant,performing_technician_user_id:tech.userId,user_ids:[tech.userId]})});
    const discover = () => worker.fetch(`http://localhost/api/v1/compliance-jobs?view=participation&acting_workspace_id=${participant}`,{headers:{Authorization:`Bearer ${techToken}`}});
    const beforeGrant=await discover(); assert.equal(beforeGrant.status,200,await beforeGrant.clone().text());
    assert.equal((await beforeGrant.json() as {participations:unknown[]}).participations.length,0,'ungranted participant cannot discover the job');
    const initialAssignment = await assign(0,'g809-grant-initial'); assert.equal(initialAssignment.status,201,await initialAssignment.clone().text());
    assert.equal((await initialAssignment.json() as {share_version:number}).share_version,1);
    const performer=await db.prepare(`SELECT p.assignment_id,p.technician_user_id FROM cross_company_compliance_performing_technicians p JOIN cross_company_compliance_assignment_current a ON a.assignment_id=p.assignment_id WHERE a.primary_workspace_id=? AND a.job_id=? AND a.occurrence_key='g809:slot'`).bind(primary,job).first() as {assignment_id:string;technician_user_id:string}|null;
    assert.equal(performer?.technician_user_id,tech.userId,'performing technician is persisted separately from signer grant');
    await assert.rejects(()=>db.prepare(`UPDATE cross_company_compliance_performing_technicians SET technician_user_id=? WHERE assignment_id=?`).bind(admin.userId,performer!.assignment_id).run(),/CROSS_COMPANY_COMPLIANCE_PERFORMER_IMMUTABLE/);
    await assert.rejects(()=>db.prepare(`DELETE FROM cross_company_compliance_performing_technicians WHERE assignment_id=?`).bind(performer!.assignment_id).run(),/CROSS_COMPANY_COMPLIANCE_PERFORMER_IMMUTABLE/);
    const afterGrant=await discover(); assert.equal(afterGrant.status,200,await afterGrant.clone().text());
    assert.equal((await afterGrant.json() as {participations:unknown[]}).participations.length,1,'granted participant discovers one shared job');
    const sessionUrl = `http://localhost/api/v1/workspaces/${primary}/compliance-jobs/${job}/signing-sessions?acting_workspace_id=${participant}`;
    const oldSessionSecret=randomUUID().replaceAll('-','')+randomUUID().replaceAll('-','');
    const issue = (key:string,sessionSecret=randomUUID().replaceAll('-','')+randomUUID().replaceAll('-','')) => worker.fetch(sessionUrl,{method:'POST',headers:{Authorization:`Bearer ${techToken}`,'Content-Type':'application/json','Idempotency-Key':key},
      body:JSON.stringify({session_secret:sessionSecret,occurrence_key:'g809:slot'})});
    const firstSession = await issue('g809-sign-before-revoke',oldSessionSecret);
    assert.equal(firstSession.status,201,'fresh owner-admin grant authorizes while share generation matches');
    const oldSessionHash=createHash('sha256').update(oldSessionSecret).digest('hex');
    await assert.rejects(()=>db.prepare(`UPDATE compliance_signing_sessions SET responsible_workspace_id=? WHERE session_id_hash=?`)
      .bind(participantB,oldSessionHash).run(),/SIGNING_SESSION_IMMUTABLE/,
      'an issued unrevoked D1 session cannot have its responsible workspace rewritten');
    assert.equal(await db.prepare(`SELECT responsible_workspace_id FROM compliance_signing_sessions WHERE session_id_hash=?`)
      .bind(oldSessionHash).first('responsible_workspace_id'),participant,
      'a rejected scope rewrite preserves the original session attribution');
    const sameKeyReplay = await issue('g809-sign-before-revoke',oldSessionSecret);
    assert.equal(sameKeyReplay.status,200,'same idempotency key and session secret replay the original scoped session');
    assert.equal((await sameKeyReplay.json() as {replay:boolean}).replay,true);
    // Pause after the route's initial participation read, then revoke and
    // reactivate before it attempts the assignment INSERT. This is a real D1
    // interleaving, not a mocked SQL result.
    let releaseBatch!: () => void;
    let batchPaused!: () => void;
    const resumeBatch = new Promise<void>(resolve => { releaseBatch = resolve; });
    const didPause = new Promise<void>(resolve => { batchPaused = resolve; });
    let pauseBatch = true;
    const interleavingDb = new Proxy(db as any, { get(target, property) {
      if (property === 'batch') return async (statements: unknown[]) => {
        if (pauseBatch) { pauseBatch = false; batchPaused(); await resumeBatch; }
        return target.batch(statements);
      };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    const raceRequest = new Request(assignmentUrl,{method:'POST',headers:{Authorization:`Bearer ${adminToken}`,'Content-Type':'application/json','Idempotency-Key':'g809-race-stale','If-Match':'"1"'},body:JSON.stringify({occurrence_key:'g809:slot',responsible_workspace_id:participant,performing_technician_user_id:tech.userId,user_ids:[tech.userId]})});
    const raceAssignment = handleComplianceJobs(raceRequest,{DB:interleavingDb} as any,primary,job,'req-g809-race',auth(admin) as any);
    await didPause;
    assert.equal((await participation(participant,'revoke',1,'g809-race-revoke',auth(otherAdmin))).status,201);
    const afterRevoke=await discover(); assert.equal((await afterRevoke.json() as {participations:unknown[]}).participations.length,0,'revocation blocks participant discovery');
    const revokedSignPath=`/api/v1/workspaces/${primary}/compliance-jobs/${job}/forms/g809:slot/sign`;
    const signWhileRevoked = await handleSignComplete(new Request(`https://local.invalid${revokedSignPath}?acting_workspace_id=${participant}`,{
      method:'POST',headers:{Authorization:`Bearer ${techToken}`,'Content-Type':'application/json','Idempotency-Key':'g809-denied-sign'},
      body:JSON.stringify({expected_job_version:1,answer_version:1,intent_version:'cabms-form-attestation-v1',evidence_by_field:{}}),
    }),{DB:db} as any,auth(tech) as any,'req-g809-denied-sign',/^\/api\/v1\/workspaces\/([^/]+)\/compliance-jobs\/([^/]+)\/forms\/(.+)\/sign$/.exec(revokedSignPath)!);
    assert.equal(signWhileRevoked.status,404,'sign completion is denied while the canonical share is revoked');
    assert.equal((await signWhileRevoked.json() as {code:string}).code,'RESOURCE_NOT_FOUND');
    assert.equal(await db.prepare(`SELECT count(*) FROM compliance_signoffs WHERE workspace_id=? AND job_id=? AND occurrence_key='g809:slot'`)
      .bind(primary,job).first('count(*)'),0,'revoked signer leaves this new fixture occurrence unsigned');
    assert.equal((await participation(participant,'reactivate',2,'g809-race-reactivate',auth(otherAdmin))).status,201);
    const afterReactivate=await discover(); assert.equal((await afterReactivate.json() as {participations:unknown[]}).participations.length,0,'reactivation does not restore old grant discovery');
    releaseBatch();
    const racedResponse = await raceAssignment;
    assert.equal(racedResponse.status,412,'pre-revocation assignment is denied cleanly after reactivation');
    assert.equal(await db.prepare(`SELECT count(*) FROM cross_company_compliance_assignments WHERE primary_workspace_id=? AND job_id=? AND assignment_version=2`)
      .bind(primary,job).first('count(*)'),0,'denied stale assignment leaves no immutable grant snapshot');
    const revokedGrantSession = await issue('g809-sign-after-reactivate');
    assert.equal(revokedGrantSession.status,403,'reactivation does not revive the old grant');
    const staleSql = await db.prepare(`INSERT INTO cross_company_compliance_assignments
      (assignment_id,primary_workspace_id,job_id,occurrence_key,revision_id,assignment_version,share_version,responsible_workspace_id,signer_grant_user_ids_json,state,assigned_by_user_id,assigned_at_ms)
      VALUES('g809-stale-direct-sql',?,?, 'g809:slot',?,2,1,?,'[]','ASSIGNED',?,?)`)
      .bind(primary,job,rev.id,participant,admin.userId,Date.now()).run().then(()=>null,(error:unknown)=>error);
    assert.ok(staleSql,'direct SQL cannot create a current assignment bound to a revoked share generation');
    const renewalRace = await Promise.all([assign(1,'g809-grant-fresh-a'),assign(1,'g809-grant-fresh-b')]);
    assert.deepEqual(renewalRace.map(response=>response.status).sort(),[201,412],
      'concurrent owner-admin regrants against one expected assignment version have exactly one winner');
    const renewed = renewalRace.find(response=>response.status===201)!;
    assert.equal((await renewed.json() as {share_version:number}).share_version,3);
    assert.equal((await issue('g809-sign-after-explicit-regrant')).status,201,'a fresh explicit admin grant works for the new generation');
    const staleReplay = await issue('g809-sign-before-revoke',oldSessionSecret);
    assert.equal(staleReplay.status,409,'pre-revocation idempotency record is not replayed after a later explicit grant');
    assert.equal((await staleReplay.json() as {code:string}).code,'IDEMPOTENCY_CONFLICT');
    // A separate participant starts at share_version=1 too. The prior A session
    // must not become a B session merely because the numeric epoch collides.
    assert.equal((await participation(primary,'add',0,'g809-add-b',auth(admin),participantB)).status,201);
    await db.prepare(`INSERT INTO workspace_memberships(id,workspace_id,user_id,role,created_at,updated_at,membership_status)
      VALUES('g809-tech-b-membership',?,?,'technician',datetime('now'),datetime('now'),'ACTIVE')`).bind(participantB,tech.userId).run();
    const assignB = (version:number,key:string) => worker.fetch(assignmentUrl,{method:'POST',headers:{Authorization:`Bearer ${adminToken}`,'Content-Type':'application/json','Idempotency-Key':key,'If-Match':`"${version}"`},body:JSON.stringify({occurrence_key:'g809:slot',responsible_workspace_id:participantB,performing_technician_user_id:tech.userId,user_ids:[tech.userId]})});
    const bAssignment=await assignB(2,'g809-grant-b'); assert.equal(bAssignment.status,201,await bAssignment.clone().text());
    assert.equal((await bAssignment.json() as {share_version:number}).share_version,1,'participant B independently has numeric share version 1');
    const bSessionUrl=`http://localhost/api/v1/workspaces/${primary}/compliance-jobs/${job}/signing-sessions?acting_workspace_id=${participantB}`;
    // Two currently assigned businesses for the same actor cause multiple rows
    // in the historical pending-operation view. Confirm the real result rather
    // than assuming the view is unique; the guard consumers use EXISTS.
    await db.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint)
      VALUES('g809-pending-duplicate',?,?,'SIGN',?,1,?)`).bind(primary,tech.userId,job,createHash('sha256').update('pending-duplicate').digest('hex')).run();
    const pendingRows=await db.prepare(`SELECT id,role FROM compliance_pending_operations WHERE id='g809-pending-duplicate'`).all();
    assert.equal(pendingRows.results.length,2,'two current assignments yield two pending-view rows for one operation');
    assert.ok(pendingRows.results.every((row:{id:string})=>row.id==='g809-pending-duplicate'),'both view rows identify the same operation');
    const bSecret=randomUUID().replaceAll('-','')+randomUUID().replaceAll('-','');
    const bSession=await worker.fetch(bSessionUrl,{method:'POST',headers:{Authorization:`Bearer ${techToken}`,'Content-Type':'application/json','Idempotency-Key':'g809-sign-b'},body:JSON.stringify({session_secret:bSecret,occurrence_key:'g809:slot'})});
    assert.equal(bSession.status,201,'participant B receives its own fresh session at the colliding numeric version');
    const replayB=await worker.fetch(bSessionUrl,{method:'POST',headers:{Authorization:`Bearer ${techToken}`,'Content-Type':'application/json','Idempotency-Key':'g809-replay-a-session-in-b'},body:JSON.stringify({session_secret:oldSessionSecret,occurrence_key:'g809:slot'})});
    assert.equal(replayB.status,409,'participant A session cannot be replayed in participant B at the same numeric share version');
    const replaySign=await worker.fetch(`http://localhost${revokedSignPath}?acting_workspace_id=${participantB}`,{method:'POST',headers:{Authorization:`Bearer ${techToken}`,'Content-Type':'application/json','Idempotency-Key':'g809-use-a-session-in-b','X-CABMS-Signing-Session':oldSessionSecret},body:JSON.stringify({expected_job_version:1,answer_version:1,intent_version:'cabms-form-attestation-v1',evidence_by_field:{}})});
    assert.equal(replaySign.status,409,'completion rejects actual use of participant A session in participant B');
    const replaySignBody = await replaySign.json() as {code:string;blockers:{code:string}[]};
    assert.equal(replaySignBody.code,'SIGNOFF_BLOCKED');
    assert.equal(replaySignBody.blockers[0]?.code,'RECENT_SIGN_IN_REQUIRED');
    assert.equal(await db.prepare(`SELECT count(*) FROM compliance_signoffs WHERE workspace_id=? AND job_id=? AND occurrence_key='g809:slot'`).bind(primary,job).first('count(*)'),0,'cross-participant session replay creates no signed record');
    // A signing request that passed preflight must not use an earlier session
    // when the same occurrence assignment is replaced before its D1 batch.
    await db.batch([
      db.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint)
        VALUES('g809-race-save',?,?,'SAVE',?,1,?)`).bind(primary,admin.userId,job,createHash('sha256').update('g809-race-save').digest('hex')),
      db.prepare(`INSERT INTO compliance_answers(workspace_id,job_id,occurrence_key,version,answers_json,operation_id)
        VALUES(?,?,'g809:slot',1,'{}','g809-race-save')`).bind(primary,job),
    ]);
    const bHash=createHash('sha256').update(bSecret).digest('hex');
    const bAuthTime=await db.prepare('SELECT firebase_auth_time FROM compliance_signing_sessions WHERE session_id_hash=?').bind(bHash).first('firebase_auth_time');
    assert.ok(bAuthTime,'the issued B session is persisted');
    let releaseSign!:()=>void, pausedSign!:()=>void;
    const signReady=new Promise<void>(resolve=>{pausedSign=resolve;});
    const continueSign=new Promise<void>(resolve=>{releaseSign=resolve;});
    let signBatchError:unknown;
    const signDb=new Proxy(db as any,{get(target,property){
      if(property==='batch') return async (statements:unknown[])=>{pausedSign(); await continueSign; try { return await target.batch(statements); } catch(error) { signBatchError=error; throw error; }};
      const value=Reflect.get(target,property,target); return typeof value==='function'?value.bind(target):value;
    }});
    const signAuth={...auth(tech),decodeAndValidateToken:async()=>({authTime:bAuthTime})};
    const signRace=handleSignComplete(new Request(`https://local.invalid${revokedSignPath}?acting_workspace_id=${participantB}`,{
      method:'POST',headers:{Authorization:`Bearer ${techToken}`,'Content-Type':'application/json','Idempotency-Key':'g809-assignment-replaced-race','X-CABMS-Signing-Session':bSecret},
      body:JSON.stringify({expected_job_version:1,answer_version:1,intent_version:'cabms-form-attestation-v1',evidence_by_field:{}}),
    }),{DB:signDb} as any,signAuth as any,'req-g809-sign-race',/^\/api\/v1\/workspaces\/([^/]+)\/compliance-jobs\/([^/]+)\/forms\/(.+)\/sign$/.exec(revokedSignPath)!);
    await Promise.race([signReady,new Promise<never>((_,reject)=>setTimeout(()=>reject(new Error('sign did not reach guarded D1 batch')),15_000))]);
    const replace=await assignB(3,'g809-b-replacement');
    assert.equal(replace.status,201,`assignment replacement occurs after signing preflight: ${await replace.clone().text()}`);
    releaseSign();
    const raceResult=await signRace;
    assert.equal(raceResult.status,500,'a trigger-shaped D1 error is not treated as authoritative proof that the batch rolled back');
    assert.equal((await raceResult.json() as {code:string}).code,'OPERATION_UNCONFIRMED',
      'without structured rollback or a securely accessible receipt, the stale-assignment outcome remains uncertain');
    assert.match(String(signBatchError),/SQLITE_CONSTRAINT_TRIGGER/,'the local D1 error text is recorded but not used as rollback proof');
    assert.equal(await db.prepare(`SELECT count(*) FROM compliance_signoffs WHERE workspace_id=? AND job_id=? AND occurrence_key='g809:slot'`).bind(primary,job).first('count(*)'),0,'replacement race commits no signoff');
    assert.equal(await db.prepare(`SELECT count(*) FROM compliance_signing_session_uses WHERE session_id_hash=?`).bind(bHash).first('count(*)'),0,'replacement race consumes no stale session');
    assert.equal(await db.prepare(`SELECT count(*) FROM cross_company_compliance_assignments WHERE primary_workspace_id=? AND job_id=? AND occurrence_key='g809:slot'`)
      .bind(primary,job).first('count(*)'),4,'revoked A and later A/B assignment history remains immutable');

    const uncertainSecret=randomUUID().replaceAll('-','')+randomUUID().replaceAll('-','');
    const currentSession=await worker.fetch(bSessionUrl,{method:'POST',headers:{Authorization:`Bearer ${techToken}`,'Content-Type':'application/json','Idempotency-Key':'g809-current-session-for-uncertainty'},
      body:JSON.stringify({session_secret:uncertainSecret,occurrence_key:'g809:slot'})});
    assert.equal(currentSession.status,201,'a fresh session is issued for the current replacement assignment');
    const uncertainDb=new Proxy(db as any,{get(target,property){
      if(property==='batch')return async()=>{throw new Error('synthetic unknown D1 completion result');};
      const value=Reflect.get(target,property,target);return typeof value==='function'?value.bind(target):value;
    }});
    const uncertainResult=await handleSignComplete(new Request(`https://local.invalid${revokedSignPath}?acting_workspace_id=${participantB}`,{
      method:'POST',headers:{Authorization:`Bearer ${techToken}`,'Content-Type':'application/json','Idempotency-Key':'g809-unknown-batch-outcome',
        'X-CABMS-Signing-Session':uncertainSecret},
      body:JSON.stringify({expected_job_version:1,answer_version:1,intent_version:'cabms-form-attestation-v1',evidence_by_field:{}}),
    }),{DB:uncertainDb} as any,signAuth as any,'req-g809-unknown-batch',/^\/api\/v1\/workspaces\/([^/]+)\/compliance-jobs\/([^/]+)\/forms\/(.+)\/sign$/.exec(revokedSignPath)!);
    assert.equal(uncertainResult.status,500,'unclassified batch failure with assignment/session still current remains uncertain');
    assert.equal((await uncertainResult.json() as {code:string}).code,'OPERATION_UNCONFIRMED');
    const uncertainHash=createHash('sha256').update(uncertainSecret).digest('hex');
    assert.equal(await db.prepare(`SELECT count(*) FROM compliance_signoffs WHERE workspace_id=? AND job_id=? AND occurrence_key='g809:slot'`).bind(primary,job).first('count(*)'),0,
      'uncertain batch did not persist a signoff');
    assert.equal(await db.prepare(`SELECT count(*) FROM compliance_signing_session_uses WHERE session_id_hash=?`).bind(uncertainHash).first('count(*)'),0,
      'uncertain batch did not consume the fresh session');

    const lostReplySecret=randomUUID().replaceAll('-','')+randomUUID().replaceAll('-','');
    const lostReplySession=await worker.fetch(bSessionUrl,{method:'POST',headers:{Authorization:`Bearer ${techToken}`,'Content-Type':'application/json','Idempotency-Key':'g809-session-lost-reply'},
      body:JSON.stringify({session_secret:lostReplySecret,occurrence_key:'g809:slot'})});
    assert.equal(lostReplySession.status,201,'a second current session is available for the commit-then-throw case');
    const commitThenThrowDb=new Proxy(db as any,{get(target,property){
      if(property==='batch')return async(statements:unknown[])=>{
        await target.batch(statements);
        await applyG01TestMembershipEvent(db,{actorUserId:admin.userId,userId:tech.userId,workspaceId:participantB,
          operation:'REVOKE',expectedRole:'technician',nextRole:'technician',expectedStatus:'ACTIVE',nextStatus:'REVOKED'});
        throw new Error('synthetic response loss after committed signing batch SQLITE_CONSTRAINT_TRIGGER');
      };
      const value=Reflect.get(target,property,target);return typeof value==='function'?value.bind(target):value;
    }});
    const lostReplyResult=await handleSignComplete(new Request(`https://local.invalid${revokedSignPath}?acting_workspace_id=${participantB}`,{
      method:'POST',headers:{Authorization:`Bearer ${techToken}`,'Content-Type':'application/json','Idempotency-Key':'g809-commit-then-throw',
        'X-CABMS-Signing-Session':lostReplySecret},
      body:JSON.stringify({expected_job_version:1,answer_version:1,intent_version:'cabms-form-attestation-v1',evidence_by_field:{}}),
    }),{DB:commitThenThrowDb} as any,signAuth as any,'req-g809-commit-then-throw',/^\/api\/v1\/workspaces\/([^/]+)\/compliance-jobs\/([^/]+)\/forms\/(.+)\/sign$/.exec(revokedSignPath)!);
    assert.equal(lostReplyResult.status,500,'a lost response after commit plus revoked access stays unconfirmed');
    assert.equal((await lostReplyResult.json() as {code:string}).code,'OPERATION_UNCONFIRMED',
      'the route does not turn a possibly committed operation into an access-denied or stale-session result');
    const lostReplyHash=createHash('sha256').update(lostReplySecret).digest('hex');
    assert.equal(await db.prepare(`SELECT count(*) FROM compliance_signoffs WHERE workspace_id=? AND job_id=? AND occurrence_key='g809:slot'`).bind(primary,job).first('count(*)'),1,
      'the synthetic batch committed exactly one signoff before the response was lost');
    assert.equal(await db.prepare(`SELECT count(*) FROM compliance_signing_session_uses WHERE session_id_hash=?`).bind(lostReplyHash).first('count(*)'),1,
      'the committed session use remains durable even though its response was lost');
    assert.equal(await db.prepare(`SELECT membership_status FROM workspace_memberships WHERE workspace_id=? AND user_id=?`).bind(participantB,tech.userId).first('membership_status'),
      'REVOKED','access was revoked after commit before the synthetic response loss');
  } finally { await harness.close(); }
});
