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
import { G01_TEST_AUTH, installG01TestAuthFixtures } from '../support/g01SyntheticFixtures.ts';

const { createTestHarness } = createRequire(import.meta.url)('wrangler');

test('participant scoped form save and reload on disposable Workerd/D1', { timeout: 120_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cabms-g809-signing-d1-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const migrationsDir = join(dir, 'migrations'); mkdirSync(migrationsDir);
  for (const migration of loadVerifiedMigrations()) writeFileSync(join(migrationsDir, migration.name), migration.bytes);
  const fixture = await import('../support/firebaseTokens.ts').then(m => m.createFirebaseFixture());
  const name = `g809-signing-${randomUUID()}`, secret = randomUUID();
  const config = join(dir, 'wrangler.json');
  writeFileSync(config, JSON.stringify({ name, main: resolve('tests/support/worker.ts'), compatibility_date: '2026-10-28',
    compatibility_flags: ['nodejs_compat'], r2_buckets:[{binding:'PRIVATE_EVIDENCE',bucket_name:'participant-evidence-disposable'}], d1_databases: [{ binding: 'DB', database_name: 'g809-disposable', database_id: randomUUID(), migrations_dir: migrationsDir }],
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
    await db.prepare(`INSERT INTO compliance_photo_limits(workspace_id,max_bytes,validated_at,validated_by) VALUES(?,614400,'2027-01-01',?)`).bind(primary,admin.userId).run();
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
    await db.prepare(`INSERT INTO form_sections(id,workspace_id,revision_id,title,display_order) VALUES('participant-test-section',?,'g809-rev','Checks',0)`).bind(primary).run();
    await db.prepare(`INSERT INTO form_fields(id,workspace_id,section_id,field_key,label,field_type,required,display_order,autofill_source) VALUES('participant-business',?,'participant-test-section','business','Business','READONLY_AUTOFILL',1,0,'business.name')`).bind(primary).run();
    await db.prepare(`INSERT INTO form_fields(id,workspace_id,section_id,field_key,label,field_type,required,display_order,autofill_source) VALUES('participant-tech',?,'participant-test-section','technician','Technician','READONLY_AUTOFILL',1,1,'technician.name')`).bind(primary).run();
    await db.prepare(`INSERT INTO form_fields(id,workspace_id,section_id,field_key,label,field_type,required,display_order) VALUES('participant-photo',?,'participant-test-section','proof','Proof','PHOTO',1,2)`).bind(primary).run();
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
    await db.prepare(`INSERT INTO workspace_memberships(id,workspace_id,user_id,role,created_at,updated_at,membership_status) VALUES('participant-signing-member',?,?,'technician',datetime('now'),datetime('now'),'ACTIVE')`).bind(participant,G01_TEST_AUTH.officeStaff.userId).run();
    await db.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint)
      VALUES('g809-add-requirement',?,?,'ADD',?,1,?)`).bind(primary,admin.userId,job,createHash('sha256').update('g809-add-requirement').digest('hex')).run();
    await db.prepare(`INSERT INTO compliance_requirements(workspace_id,job_id,occurrence_key,revision_id,origin,required,reason,operation_id)
      VALUES(?,?, 'g809:slot',?,'ADDITIONAL',1,'G8.09 disposable test','g809-add-requirement')`).bind(primary,job,rev.id).run();

    const adminToken = await fixture.token(admin.uid,admin.email), techToken = await fixture.token(tech.uid,tech.email);
    await db.prepare(`INSERT INTO compliance_signer_grants(workspace_id,revision_id,user_id) VALUES(?,?,?)`).bind(primary,rev.id,admin.userId).run();
    const primarySession=await worker.fetch(`http://localhost/api/v1/workspaces/${primary}/compliance-jobs/${job}/signing-sessions`,{method:'POST',headers:{Authorization:`Bearer ${adminToken}`,'Content-Type':'application/json','Idempotency-Key':'g809-primary-session'},body:JSON.stringify({session_secret:randomUUID().replaceAll('-','')+randomUUID().replaceAll('-',''),occurrence_key:'g809:slot'})});
    assert.equal(primarySession.status,201,`primary workspace signer can create session: ${await primarySession.clone().text()}`);
    const assignmentUrl = `http://localhost/api/v1/workspaces/${primary}/compliance-jobs/${job}?view=compliance-responsibility`;
    const assign = (version:number,key:string) => worker.fetch(assignmentUrl,{method:'POST',headers:{Authorization:`Bearer ${adminToken}`,'Content-Type':'application/json','Idempotency-Key':key,'If-Match':`"${version}"`},body:JSON.stringify({occurrence_key:'g809:slot',responsible_workspace_id:participant,performing_technician_user_id:tech.userId,user_ids:[tech.userId,G01_TEST_AUTH.officeStaff.userId]})});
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
    const url=`http://localhost/api/v1/workspaces/${primary}/compliance-jobs/${job}?view=participant-compliance&acting_workspace_id=${participant}&occurrence_key=g809%3Aslot`;
    const outsiderToken=await fixture.token(G01_TEST_AUTH.ownerAdmin.uid,G01_TEST_AUTH.ownerAdmin.email);
    const denied=await worker.fetch(url,{headers:{Authorization:`Bearer ${outsiderToken}`}});
    assert.equal(denied.status,404,'actor without responsible-business membership cannot read participant form');
    const initial=await worker.fetch(url,{headers:{Authorization:`Bearer ${techToken}`}});
    assert.equal(initial.status,200,`participant scoped read: ${await initial.clone().text()}`);
    const data=await initial.json() as {requirement:{job_version:number;answer_version:number;autofill?:{business?:string;technician?:string}}};
    const business=await db.prepare('SELECT name FROM workspaces WHERE id=?').bind(participant).first('name');
    const technician=await db.prepare(`SELECT COALESCE(NULLIF(TRIM(tp.display_name),''),NULLIF(TRIM(u.display_name),''),NULLIF(TRIM(u.email),'')) AS name FROM users u LEFT JOIN workspace_technician_profiles tp ON tp.workspace_id=? AND tp.user_id=u.id AND tp.active=1 WHERE u.id=?`).bind(participant,tech.userId).first('name');
    assert.equal(data.requirement.autofill?.business,business,'initial participant preview includes responsible business name');
    assert.equal(data.requirement.autofill?.technician,technician,'initial participant preview includes performing technician name');
    const deniedWrite=await worker.fetch(url,{method:'PATCH',headers:{Authorization:`Bearer ${outsiderToken}`,'Content-Type':'application/json','Idempotency-Key':'outsider-save','If-Match':`"${data.requirement.job_version}"`},body:JSON.stringify({expected_answer_version:data.requirement.answer_version,answers:{}})});
    assert.equal(deniedWrite.status,404,'nonparticipant cannot save');
    assert.equal(await db.prepare(`SELECT count(*) FROM compliance_answers WHERE workspace_id=? AND job_id=? AND occurrence_key='g809:slot'`).bind(primary,job).first('count(*)'),0,'denied save creates no answer');
    const save=await worker.fetch(url,{method:'PATCH',headers:{Authorization:`Bearer ${techToken}`,'Content-Type':'application/json','Idempotency-Key':'participant-save','If-Match':`"${data.requirement.job_version}"`},body:JSON.stringify({expected_answer_version:data.requirement.answer_version,answers:{}})});
    assert.equal(save.status,200,`participant save: ${await save.clone().text()}`);
    const reload=await worker.fetch(url,{headers:{Authorization:`Bearer ${techToken}`}});
    assert.equal(reload.status,200,await reload.clone().text());
    const reloaded=await reload.json() as {requirement:{answer_version:number;answers:{business:string;technician:string}}};
    assert.equal(reloaded.requirement.answer_version,data.requirement.answer_version+1);
    assert.equal(reloaded.requirement.answers.business,business,'responsible business, not primary, supplies trusted name');
    assert.equal(reloaded.requirement.answers.technician,technician,'performer supplies trusted name');
    const signerToken=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email);
    const noSession=await worker.fetch(`http://localhost/api/v1/workspaces/${primary}/compliance-jobs/${job}/forms/g809:slot/sign?acting_workspace_id=${participant}`,{method:'POST',headers:{Authorization:`Bearer ${signerToken}`,'Content-Type':'application/json','Idempotency-Key':'participant-no-session'},body:JSON.stringify({expected_job_version:data.requirement.job_version,answer_version:reloaded.requirement.answer_version,intent_version:'cabms-form-attestation-v1',evidence_by_field:{}})});
    assert.equal(noSession.status,409,'participant must use assignment-bound signing session');
    assert.equal((await noSession.json() as {blockers:{code:string}[]}).blockers[0]?.code,'RECENT_SIGN_IN_REQUIRED');
    assert.equal(await db.prepare(`SELECT count(*) FROM compliance_signoffs WHERE workspace_id=? AND job_id=?`).bind(primary,job).first('count(*)'),0,'no session produces no signoff');
    const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4z8AAAAMBAQCc479ZAAAAAElFTkSuQmCC','base64');
    const evidenceUrl=`http://localhost/api/v1/workspaces/${primary}/compliance-jobs/${job}/forms/g809:slot/evidence`;
    const deniedPhoto=await worker.fetch(`${evidenceUrl}?acting_workspace_id=${participant}`,{method:'POST',headers:{Authorization:`Bearer ${signerToken}`,'Content-Type':'image/png','If-Match':`"${data.requirement.job_version}"`,'X-Answer-Version':String(reloaded.requirement.answer_version),'Idempotency-Key':'signer-photo-denied'},body:png});
    assert.equal(deniedPhoto.status,404,'separately granted signer cannot upload as performer');
    const outsiderPhoto=await worker.fetch(`${evidenceUrl}?acting_workspace_id=${participant}`,{method:'POST',headers:{Authorization:`Bearer ${outsiderToken}`,'Content-Type':'image/png','If-Match':`"${data.requirement.job_version}"`,'X-Answer-Version':String(reloaded.requirement.answer_version),'Idempotency-Key':'outsider-photo-denied'},body:png});
    assert.equal(outsiderPhoto.status,403,'nonparticipant cannot upload evidence');
    assert.equal((await outsiderPhoto.json() as {code:string}).code,'ACTION_DENIED');
    const photo=await worker.fetch(`${evidenceUrl}?acting_workspace_id=${participant}`,{method:'POST',headers:{Authorization:`Bearer ${techToken}`,'Content-Type':'image/png','If-Match':`"${data.requirement.job_version}"`,'X-Answer-Version':String(reloaded.requirement.answer_version),'Idempotency-Key':'participant-photo'},body:png});
    assert.equal(photo.status,201,`participant evidence stage: ${await photo.clone().text()}`);
    const evidenceId=(await photo.json() as {upload_id:string}).upload_id;
    const finalized=await worker.fetch(`${evidenceUrl}/${evidenceId}/finalize?acting_workspace_id=${participant}`,{method:'POST',headers:{Authorization:`Bearer ${techToken}`,'Content-Type':'application/json','Idempotency-Key':'participant-finalize'}});
    assert.equal(finalized.status,200,`participant evidence finalize: ${await finalized.clone().text()}`);
    const save2Headers={Authorization:`Bearer ${techToken}`,'Content-Type':'application/json','Idempotency-Key':'participant-save-2','If-Match':`"${data.requirement.job_version}"`};
    const save2=await worker.fetch(url,{method:'PATCH',headers:save2Headers,body:JSON.stringify({expected_answer_version:reloaded.requirement.answer_version,answers:{}})});
    assert.equal(save2.status,200,`participant save v2: ${await save2.clone().text()}`);
    const save2Replay=await worker.fetch(url,{method:'PATCH',headers:save2Headers,body:JSON.stringify({expected_answer_version:reloaded.requirement.answer_version,answers:{}})});
    assert.equal(save2Replay.status,200,'idempotent replay of save v2 succeeds');
    const evidenceListing=await worker.fetch(url,{headers:{Authorization:`Bearer ${signerToken}`}});assert.equal(evidenceListing.status,200);
    const listedBody=await evidenceListing.json() as {requirement:{answer_version:number;evidence:{id:string;media_type?:string;storage_key?:string}[]}};
    assert.equal(listedBody.requirement.answer_version,reloaded.requirement.answer_version+1,'save v2 increments answer_version');
    const listed=listedBody.requirement.evidence;
    assert.equal(listed.length,1,'carry-forward retains exactly one evidence row for v2');
    const carriedId=listed[0]?.id!;
    assert.ok(carriedId&&carriedId!==evidenceId,'carry-forward assigns a fresh evidence ID for v2');
    assert.equal(listed[0]?.media_type,'image/png','carry-forward preserves media_type');
    assert.equal(listed[0]?.storage_key,undefined,'private storage key is not disclosed');
    const signerContent=await worker.fetch(`${evidenceUrl}/${carriedId}/content?acting_workspace_id=${participant}`,{headers:{Authorization:`Bearer ${signerToken}`}});
    assert.equal(signerContent.status,200,'current signer may read carried-forward evidence for occurrence');
    assert.equal(signerContent.headers.get('content-type'),'image/png');
    assert.deepEqual(Buffer.from(await signerContent.arrayBuffer()),png,'carried-forward evidence bytes match uploaded photo');
    const outsiderContent=await worker.fetch(`${evidenceUrl}/${carriedId}/content?acting_workspace_id=${participant}`,{headers:{Authorization:`Bearer ${outsiderToken}`}});
    assert.equal(outsiderContent.status,403,'nonparticipant cannot read private carried-forward evidence');
    assert.equal((await outsiderContent.json() as {code:string}).code,'ACTION_DENIED');

    const signingSecret=randomUUID().replaceAll('-','')+randomUUID().replaceAll('-','');
    const session=await worker.fetch(`http://localhost/api/v1/workspaces/${primary}/compliance-jobs/${job}/signing-sessions?acting_workspace_id=${participant}`,{method:'POST',headers:{Authorization:`Bearer ${signerToken}`,'Content-Type':'application/json','Idempotency-Key':'participant-signing-session'},body:JSON.stringify({session_secret:signingSecret,occurrence_key:'g809:slot'})});
    assert.equal(session.status,201,`issue participant signing session: ${await session.clone().text()}`);
    const sessionHash=createHash('sha256').update(signingSecret).digest('hex');
    const authTime=await db.prepare('SELECT firebase_auth_time FROM compliance_signing_sessions WHERE session_id_hash=?').bind(sessionHash).first('firebase_auth_time');
    let resume!:()=>void,paused!:()=>void;
    const ready=new Promise<void>(resolve=>{paused=resolve;});
    const wait=new Promise<void>(resolve=>{resume=resolve;});
    const proxied=new Proxy(db as any,{get(target,property){if(property==='batch')return async (statements:unknown[])=>{paused();await wait;return target.batch(statements);};const value=Reflect.get(target,property,target);return typeof value==='function'?value.bind(target):value;}});
    const signerAuth={...auth(G01_TEST_AUTH.officeStaff),decodeAndValidateToken:async()=>({authTime})};
    const path=`/api/v1/workspaces/${primary}/compliance-jobs/${job}/forms/g809:slot/sign`;
    const racing=handleSignComplete(new Request(`http://localhost${path}?acting_workspace_id=${participant}`,{method:'POST',headers:{Authorization:`Bearer ${signerToken}`,'Content-Type':'application/json','Idempotency-Key':'participant-rename-race','X-CABMS-Signing-Session':signingSecret},body:JSON.stringify({expected_job_version:data.requirement.job_version,answer_version:listedBody.requirement.answer_version,intent_version:'cabms-form-attestation-v1',evidence_by_field:{proof:[carriedId]}})}),{DB:proxied,PRIVATE_EVIDENCE:(await worker.getEnv()).PRIVATE_EVIDENCE} as any,signerAuth as any,'rename-race',/^\/api\/v1\/workspaces\/([^/]+)\/compliance-jobs\/([^/]+)\/forms\/(.+)\/sign$/.exec(path)!);
    await Promise.race([ready,new Promise<never>((_,reject)=>setTimeout(()=>reject(new Error('sign did not reach D1 batch')),15000))]);
    const oldName=await db.prepare('SELECT name FROM workspaces WHERE id=?').bind(participant).first('name');
    await db.prepare('UPDATE workspaces SET name=? WHERE id=?').bind('Changed responsible business',participant).run();
    resume();const raceResponse=await racing;
    assert.notEqual(raceResponse.status,200,'business rename between preflight and write must not sign stale trusted value');
    assert.equal(await db.prepare(`SELECT count(*) FROM compliance_signoffs WHERE workspace_id=? AND job_id=?`).bind(primary,job).first('count(*)'),0);
    await db.prepare('UPDATE workspaces SET name=? WHERE id=?').bind(oldName,participant).run();
    let resumeTech!:()=>void,pausedTech!:()=>void;
    const readyTech=new Promise<void>(resolve=>{pausedTech=resolve;});
    const waitTech=new Promise<void>(resolve=>{resumeTech=resolve;});
    const proxiedTech=new Proxy(db as any,{get(target,property){if(property==='batch')return async (statements:unknown[])=>{pausedTech();await waitTech;return target.batch(statements);};const value=Reflect.get(target,property,target);return typeof value==='function'?value.bind(target):value;}});
    const signerAuthTech={...auth(G01_TEST_AUTH.officeStaff),decodeAndValidateToken:async()=>({authTime})};
    const pathTech=`/api/v1/workspaces/${primary}/compliance-jobs/${job}/forms/g809:slot/sign`;
    const racingTech=handleSignComplete(new Request(`http://localhost${pathTech}?acting_workspace_id=${participant}`,{method:'POST',headers:{Authorization:`Bearer ${signerToken}`,'Content-Type':'application/json','Idempotency-Key':'participant-tech-rename-race','X-CABMS-Signing-Session':signingSecret},body:JSON.stringify({expected_job_version:data.requirement.job_version,answer_version:listedBody.requirement.answer_version,intent_version:'cabms-form-attestation-v1',evidence_by_field:{proof:[carriedId]}})}),{DB:proxiedTech,PRIVATE_EVIDENCE:(await worker.getEnv()).PRIVATE_EVIDENCE} as any,signerAuthTech as any,'tech-rename-race',/^\/api\/v1\/workspaces\/([^/]+)\/compliance-jobs\/([^/]+)\/forms\/(.+)\/sign$/.exec(pathTech)!);
    await Promise.race([readyTech,new Promise<never>((_,reject)=>setTimeout(()=>reject(new Error('sign did not reach D1 batch')),15000))]);
    const oldTechName=await db.prepare('SELECT display_name FROM users WHERE id=?').bind(tech.userId).first('display_name');
    await db.prepare('UPDATE users SET display_name=? WHERE id=?').bind('Changed performer identity',tech.userId).run();
    resumeTech();const raceResponseTech=await racingTech;
    assert.notEqual(raceResponseTech.status,200,'performer rename between preflight and write must not sign stale trusted value');
    assert.equal(await db.prepare(`SELECT count(*) FROM compliance_signoffs WHERE workspace_id=? AND job_id=?`).bind(primary,job).first('count(*)'),0);
    await db.prepare('UPDATE users SET display_name=? WHERE id=?').bind(oldTechName,tech.userId).run();
    const sign=await worker.fetch(`http://localhost/api/v1/workspaces/${primary}/compliance-jobs/${job}/forms/g809:slot/sign?acting_workspace_id=${participant}`,{method:'POST',headers:{Authorization:`Bearer ${signerToken}`,'Content-Type':'application/json','Idempotency-Key':'participant-sign','X-CABMS-Signing-Session':signingSecret},body:JSON.stringify({expected_job_version:data.requirement.job_version,answer_version:listedBody.requirement.answer_version,intent_version:'cabms-form-attestation-v1',evidence_by_field:{proof:[carriedId]}})});
    assert.equal(sign.status,200,`participant sign: ${await sign.clone().text()}`);
    const snapshotJson=await db.prepare(`SELECT snapshot_json FROM compliance_signoffs WHERE workspace_id=? AND job_id=? AND occurrence_key='g809:slot'`).bind(primary,job).first('snapshot_json') as string;
    const signed=JSON.parse(snapshotJson) as {signer:string;technician_name:string;answers:{business:string;technician:string}};
    assert.equal(signed.signer,G01_TEST_AUTH.officeStaff.userId,'signer distinct from performer');
    assert.equal(signed.technician_name,technician,'snapshot identifies performer, not signer');
    assert.equal(signed.answers.business,business,'snapshot preserves responsible business');
    await assert.rejects(()=>db.prepare(`UPDATE compliance_signoffs SET snapshot_json='{}' WHERE workspace_id=? AND job_id=? AND occurrence_key='g809:slot'`).bind(primary,job).run());
    assert.equal(await db.prepare(`SELECT snapshot_json FROM compliance_signoffs WHERE workspace_id=? AND job_id=? AND occurrence_key='g809:slot'`).bind(primary,job).first('snapshot_json'),snapshotJson,'rejected historical mutation retains snapshot bytes');

    const complete=await worker.fetch(`http://localhost/api/v1/workspaces/${primary}/compliance-jobs/${job}/complete`,{method:'POST',headers:{Authorization:`Bearer ${adminToken}`,'Content-Type':'application/json','Idempotency-Key':'participant-complete'},body:JSON.stringify({expected_job_version:data.requirement.job_version})});
    assert.equal(complete.status,200,`primary business completes participant-signed requirement: ${await complete.clone().text()}`);
    assert.equal((await complete.json() as {status:string}).status,'COMPLETED');


  } finally { await harness.close(); }
});
