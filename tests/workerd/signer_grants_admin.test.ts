import {describe,it,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {resolve,dirname,join,basename} from 'node:path';
import {mkdtempSync,mkdirSync,writeFileSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {createFirebaseFixture} from '../support/firebaseTokens.ts';
import {G01_TEST_AUTH,installG01TestAuthFixtures} from '../support/g01SyntheticFixtures.ts';
import type {D1Database} from '../../backend/db/d1.ts';
import {loadVerifiedMigrations} from '../../backend/db/migrate.ts';

type TestHarness={
 listen():Promise<{url:string}>;
 getWorker(name:string):{applyD1Migrations(binding:string):Promise<void>;getEnv():Promise<{DB:D1Database}>};
 close():Promise<void>;
};
const {createTestHarness}=createRequire(import.meta.url)('wrangler') as {createTestHarness(input:{workers:Array<{configPath:string}>}):TestHarness};
const root=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
describe('signer grant administration — isolated local workerd and disposable D1',()=>{
 let harness:TestHarness|undefined,fixture:Awaited<ReturnType<typeof createFirebaseFixture>>,owner='',staff='',tech='',superAdmin='',base='',directory='',db!:D1Database;
 const queryAudit=async(revision:string,user:string)=>JSON.stringify((await db.prepare('SELECT event_type,actor_user_id,target_user_id FROM compliance_signer_grant_events WHERE revision_id=? AND target_user_id=? ORDER BY rowid').bind(revision,user).all()).results);
 const queryMutationRows=async(workspace:string,revision:string,user:string)=>({
  grants:(await db.prepare('SELECT * FROM compliance_signer_grants WHERE workspace_id=? AND revision_id=? AND user_id=? ORDER BY rowid').bind(workspace,revision,user).all<Record<string,unknown>>()).results,
  audits:(await db.prepare('SELECT * FROM compliance_signer_grant_events WHERE workspace_id=? AND revision_id=? AND target_user_id=? ORDER BY rowid').bind(workspace,revision,user).all<Record<string,unknown>>()).results
 });
 const queryTriggerCount=async(name:string)=>Number((await db.prepare("SELECT count(*) AS trigger_count FROM sqlite_master WHERE type='trigger' AND name=?").bind(name).first<{trigger_count:number}>())?.trigger_count??0);
 const call=(path:string,token:string,method='GET',body?:unknown,workspace='solarcell')=>fetch(new URL(`/api/v1/workspaces/${workspace}/${path}`,base),{method,headers:{Authorization:`Bearer ${token}`,...(body===undefined?{}:{'Content-Type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})});
 before(async()=>{
  const temp=realpathSync(tmpdir());directory=mkdtempSync(join(temp,'cabms-signer-grants-'));const actual=realpathSync(directory);
  if(dirname(actual)!==temp||!basename(actual).startsWith('cabms-signer-grants-'))throw new Error('Unsafe disposable workerd directory');
  const config=join(actual,'wrangler.json'),migrationCopy=join(actual,'migrations');mkdirSync(migrationCopy);
  const verified=loadVerifiedMigrations();const migrations=verified.slice(0,17).concat(verified.filter(m=>m.name==='0037_protected_user_management.sql'||m.name==='0050_signer_grant_audit.sql'));
  if(migrations[16]?.name!=='0017_operational_job_details.sql'||!migrations.some(m=>m.name==='0037_protected_user_management.sql'))throw new Error('Expected verified signer-grant fixture migrations');
  for(const migration of migrations)writeFileSync(join(migrationCopy,migration.name),migration.bytes);
  fixture=await createFirebaseFixture();owner=await fixture.token(G01_TEST_AUTH.ownerAdmin.uid,G01_TEST_AUTH.ownerAdmin.email);staff=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email);tech=await fixture.token(G01_TEST_AUTH.technician.uid,G01_TEST_AUTH.technician.email);superAdmin=await fixture.token(G01_TEST_AUTH.superAdmin.uid,G01_TEST_AUTH.superAdmin.email);
  const runId=randomUUID(),workerName=`cabms-signer-grants-${runId}`;
  writeFileSync(config,JSON.stringify({name:workerName,main:resolve(root,'tests/support/worker.ts'),compatibility_date:'2026-10-28',compatibility_flags:['nodejs_compat'],d1_databases:[{binding:'DB',database_name:workerName,database_id:runId,migrations_dir:migrationCopy}],vars:{ENVIRONMENT:'test',FIREBASE_PROJECT_ID:'cabms-test',TEST_PUBLIC_JWKS:JSON.stringify(fixture.jwks()),TEST_RUN_ID:runId,TEST_SETUP_SECRET:randomUUID()}}));
  const workerHarness=createTestHarness({workers:[{configPath:config}]});harness=workerHarness;
  base=(await workerHarness.listen()).url;
  const worker=workerHarness.getWorker(workerName);await worker.applyD1Migrations('DB');db=(await worker.getEnv()).DB;
  await installG01TestAuthFixtures(db);
 });
 after(async()=>{if(harness)await harness.close();if(directory){const temp=realpathSync(tmpdir()),actual=realpathSync(directory);assert.equal(dirname(actual),temp,'disposable directory stays directly under the system temp directory');assert.ok(basename(actual).startsWith('cabms-signer-grants-'),'disposable directory name is test-owned');rmSync(actual,{recursive:true,force:true,maxRetries:8,retryDelay:100});}});
 it('enforces admin role, exact published revision and CRUD semantics over HTTP',async()=>{
  const schema={sections:[{title:'Inspection',fields:[{key:'result',label:'Result',type:'PASS_FAIL',required:true}]}]};
  const created=await call('form-definitions',staff,'POST',{title:'Workerd Signer Test',code:'WORKERD-SIGNER',description:'Synthetic only',category:'Custom',brand_id:'solarcell',schema});assert.equal(created.status,201,await created.clone().text());const form=await created.json() as {id:string;revision_id:string};
  const detail=await (await call(`form-definitions/${form.id}`,staff)).json() as any;const rev=detail.revisions.find((r:any)=>r.id===form.revision_id);assert.ok(rev);
  assert.equal((await call(`form-definitions/${form.id}/revisions/${form.revision_id}/review`,staff,'POST',{expected_updated_at:rev.updated_at})).status,200);
  assert.equal((await call(`form-definitions/${form.id}/revisions/${form.revision_id}/approve`,owner,'POST')).status,200);
  const grants=`form-definitions/${form.id}/revisions/${form.revision_id}/signer-grants`;
  assert.equal((await call(grants,staff)).status,403);assert.equal((await call(grants,tech)).status,403);
  assert.equal((await call(grants,owner,'POST',{user_id:G01_TEST_AUTH.officeStaff.userId})).status,403,'owner admin cannot grant');
  assert.equal((await call(grants,superAdmin,'POST',{user_id:G01_TEST_AUTH.officeStaff.userId})).status,201);
  const grantAudit=await queryAudit(form.revision_id,G01_TEST_AUTH.officeStaff.userId);assert.match(grantAudit,/GRANTED/);assert.ok(grantAudit.includes(G01_TEST_AUTH.superAdmin.userId));assert.ok(grantAudit.includes(G01_TEST_AUTH.officeStaff.userId));
  assert.equal((await call(grants,superAdmin,'POST',{user_id:G01_TEST_AUTH.officeStaff.userId})).status,201,'duplicate grant is a successful no-op');
  const noOpAudit=await queryAudit(form.revision_id,G01_TEST_AUTH.officeStaff.userId);assert.equal((noOpAudit.match(/GRANTED/g)||[]).length,(grantAudit.match(/GRANTED/g)||[]).length,'no-op grant creates no audit event');
  const eligible=await (await call(`${grants}?view=eligible`,owner)).json() as any[];assert.ok(eligible.some(row=>row.user_id===G01_TEST_AUTH.officeStaff.userId));
  let rows=await (await call(grants,owner)).json() as any[];assert.equal(rows.length,1);assert.equal(rows[0].user_id,G01_TEST_AUTH.officeStaff.userId);
  assert.equal((await call(`${grants}/a%2Fb`,superAdmin,'DELETE')).status,422);
  const stale=`form-definitions/${form.id}/revisions/not-the-published-revision/signer-grants`;
  assert.equal((await call(stale,owner)).status,404);assert.equal((await call(stale,superAdmin,'POST',{user_id:G01_TEST_AUTH.officeStaff.userId})).status,404);
  rows=await (await call(grants,owner)).json() as any[];assert.equal(rows.length,1,'stale and malformed requests do not mutate current grants');
  assert.equal((await call(`${grants}/${encodeURIComponent(G01_TEST_AUTH.officeStaff.userId)}`,owner,'DELETE')).status,403,'owner admin cannot revoke');
  assert.equal((await call(`${grants}/${encodeURIComponent(G01_TEST_AUTH.officeStaff.userId)}`,superAdmin,'DELETE')).status,200);
  const revokeAudit=await queryAudit(form.revision_id,G01_TEST_AUTH.officeStaff.userId);assert.match(revokeAudit,/REVOKED/);assert.ok(revokeAudit.includes(G01_TEST_AUTH.superAdmin.userId));assert.ok(revokeAudit.includes(G01_TEST_AUTH.officeStaff.userId));
  assert.deepEqual(await (await call(grants,owner)).json(),[]);
  // Seed a real source grant, then use valid member-specific mutations with the
  // source form/revision under another workspace. Neither workspace may change.
  assert.equal((await call(grants,superAdmin,'POST',{user_id:G01_TEST_AUTH.officeStaff.userId})).status,201);
  const foreign=`form-definitions/${form.id}/revisions/${form.revision_id}/signer-grants`;
  assert.equal((await call(foreign,superAdmin,'POST',{user_id:G01_TEST_AUTH.technician.userId},'smart_home')).status,404);
  assert.equal((await call(`${foreign}/${encodeURIComponent(G01_TEST_AUTH.officeStaff.userId)}`,superAdmin,'DELETE',undefined,'smart_home')).status,404);
  assert.deepEqual((await (await call(grants,owner)).json() as any[]).map(r=>r.user_id),[G01_TEST_AUTH.officeStaff.userId],'source workspace grant is unchanged');
  assert.equal((await call(foreign,superAdmin,'GET',undefined,'smart_home')).status,404,'authorized destination admin cannot access a foreign revision');
 });
 it('allows grant replacement and revocation on an older published revision after a newer revision is published',async()=>{
  const schema={sections:[{title:'Inspection',fields:[{key:'result',label:'Result',type:'PASS_FAIL',required:true}]}]};
  const created=await call('form-definitions',staff,'POST',{title:'Workerd Older Revision Grant Test',code:'WORKERD-OLD-GRANT',description:'Synthetic only',category:'Custom',brand_id:'solarcell',schema});assert.equal(created.status,201,await created.clone().text());const form=await created.json() as {id:string;revision_id:string};
  let detail=await (await call(`form-definitions/${form.id}`,staff)).json() as any;let old=detail.revisions.find((r:any)=>r.id===form.revision_id);assert.ok(old);
  assert.equal((await call(`form-definitions/${form.id}/revisions/${form.revision_id}/review`,staff,'POST',{expected_updated_at:old.updated_at})).status,200);
  assert.equal((await call(`form-definitions/${form.id}/revisions/${form.revision_id}/approve`,owner,'POST')).status,200);
  const oldGrants=`form-definitions/${form.id}/revisions/${form.revision_id}/signer-grants`;
  assert.equal((await call(oldGrants,owner,'POST',{user_id:G01_TEST_AUTH.officeStaff.userId})).status,403);
  assert.equal((await call(oldGrants,superAdmin,'POST',{user_id:G01_TEST_AUTH.officeStaff.userId})).status,201);
  const draft=await call(`form-definitions/${form.id}/revisions`,staff,'POST',{schema});assert.equal(draft.status,201);const newer=await draft.json() as {revision_id:string};
  detail=await (await call(`form-definitions/${form.id}`,staff)).json() as any;const next=detail.revisions.find((r:any)=>r.id===newer.revision_id);assert.ok(next);
  assert.equal((await call(`form-definitions/${form.id}/revisions/${newer.revision_id}/review`,staff,'POST',{expected_updated_at:next.updated_at})).status,200);
  assert.equal((await call(`form-definitions/${form.id}/revisions/${newer.revision_id}/approve`,owner,'POST')).status,200);
  const newGrants=`form-definitions/${form.id}/revisions/${newer.revision_id}/signer-grants`;
  assert.equal((await call(newGrants,superAdmin,'POST',{user_id:G01_TEST_AUTH.technician.userId})).status,201);
  assert.equal((await call(`${oldGrants}/${encodeURIComponent(G01_TEST_AUTH.officeStaff.userId)}`,owner,'DELETE')).status,403);
  assert.equal((await call(`${oldGrants}/${encodeURIComponent(G01_TEST_AUTH.officeStaff.userId)}`,superAdmin,'DELETE')).status,200);
  assert.deepEqual(await (await call(oldGrants,owner)).json(),[]);
  assert.equal((await call(oldGrants,superAdmin,'POST',{user_id:G01_TEST_AUTH.technician.userId})).status,201);
  const oldRows=await (await call(oldGrants,owner)).json() as any[];assert.deepEqual(oldRows.map(r=>r.user_id),[G01_TEST_AUTH.technician.userId]);
  const newRows=await (await call(newGrants,owner)).json() as any[];assert.deepEqual(newRows.map(r=>r.user_id),[G01_TEST_AUTH.technician.userId]);
  await assert.rejects(()=>db.prepare("INSERT OR REPLACE INTO compliance_signer_grant_events SELECT * FROM compliance_signer_grant_events WHERE event_type='GRANTED' LIMIT 1").run(),/SIGNER_GRANT_AUDIT_IMMUTABLE/,'D1 rejects replacement insert for an existing event_id');
 });
 it('rolls back grant and revoke when audit insertion is forced to fail',async()=>{
  const schema={sections:[{title:'Inspection',fields:[{key:'result',label:'Result',type:'PASS_FAIL',required:true}]}]};
  const created=await call('form-definitions',staff,'POST',{title:'Workerd Audit Rollback Test',code:'WORKERD-AUDIT-ROLLBACK',description:'Synthetic only',category:'Custom',brand_id:'solarcell',schema});assert.equal(created.status,201,await created.clone().text());const form=await created.json() as {id:string;revision_id:string};
  const detail=await (await call(`form-definitions/${form.id}`,staff)).json() as any;const rev=detail.revisions.find((r:any)=>r.id===form.revision_id);assert.ok(rev);
  assert.equal((await call(`form-definitions/${form.id}/revisions/${form.revision_id}/review`,staff,'POST',{expected_updated_at:rev.updated_at})).status,200);
  assert.equal((await call(`form-definitions/${form.id}/revisions/${form.revision_id}/approve`,owner,'POST')).status,200);
  const grants=`form-definitions/${form.id}/revisions/${form.revision_id}/signer-grants`,target=G01_TEST_AUTH.officeStaff.userId;
  await db.exec("CREATE TRIGGER force_grant_audit_failure BEFORE INSERT ON compliance_signer_grant_events WHEN NEW.event_type='GRANTED' BEGIN SELECT RAISE(ABORT,'FORCED_GRANT_AUDIT_INSERT_FAILURE'); END");
  assert.equal(await queryTriggerCount('force_grant_audit_failure'),1,'grant-failure trigger is installed in disposable D1');
  const beforeGrant=await queryMutationRows('solarcell',form.revision_id,target);
  await assert.rejects(
   ()=>db.prepare('INSERT INTO compliance_signer_grant_events (event_id,workspace_id,revision_id,target_user_id,actor_user_id,event_type,occurred_at) VALUES(?,?,?,?,?,?,?)')
    .bind(`forced-grant-probe-${randomUUID()}`,'solarcell',form.revision_id,target,G01_TEST_AUTH.superAdmin.userId,'GRANTED',new Date().toISOString()).run(),
   /FORCED_GRANT_AUDIT_INSERT_FAILURE/,
   'the grant trigger rejects a direct audit insert with its specific injected failure'
  );
  assert.deepEqual(await queryMutationRows('solarcell',form.revision_id,target),beforeGrant,'the forced grant audit insert leaves all persisted rows unchanged');
  const grantFailure=await call(grants,superAdmin,'POST',{user_id:target});
  assert.equal(grantFailure.status,500,'forced grant audit insertion failure reaches the Worker error response');
  assert.deepEqual(await queryMutationRows('solarcell',form.revision_id,target),beforeGrant,'failed grant preserves every persisted grant and audit row');
  await db.exec('DROP TRIGGER force_grant_audit_failure');
  assert.equal(await queryTriggerCount('force_grant_audit_failure'),0,'grant-failure trigger is removed before the revoke case');
  assert.equal((await call(grants,superAdmin,'POST',{user_id:target})).status,201,'seed grant for revoke rollback case');
  await db.exec("CREATE TRIGGER force_revoke_audit_failure BEFORE INSERT ON compliance_signer_grant_events WHEN NEW.event_type='REVOKED' BEGIN SELECT RAISE(ABORT,'FORCED_REVOKE_AUDIT_INSERT_FAILURE'); END");
  assert.equal(await queryTriggerCount('force_revoke_audit_failure'),1,'revoke-failure trigger is installed in disposable D1');
  const beforeRevoke=await queryMutationRows('solarcell',form.revision_id,target);
  await assert.rejects(
   ()=>db.prepare('INSERT INTO compliance_signer_grant_events (event_id,workspace_id,revision_id,target_user_id,actor_user_id,event_type,occurred_at) VALUES(?,?,?,?,?,?,?)')
    .bind(`forced-revoke-probe-${randomUUID()}`,'solarcell',form.revision_id,target,G01_TEST_AUTH.superAdmin.userId,'REVOKED',new Date().toISOString()).run(),
   /FORCED_REVOKE_AUDIT_INSERT_FAILURE/,
   'the revoke trigger rejects a direct audit insert with its specific injected failure'
  );
  assert.deepEqual(await queryMutationRows('solarcell',form.revision_id,target),beforeRevoke,'the forced revoke audit insert leaves all persisted rows unchanged');
  const revokeFailure=await call(`${grants}/${encodeURIComponent(target)}`,superAdmin,'DELETE');
  assert.equal(revokeFailure.status,500,'forced revoke audit insertion failure reaches the Worker error response');
  assert.deepEqual(await queryMutationRows('solarcell',form.revision_id,target),beforeRevoke,'failed revoke preserves every persisted grant and audit row');
  await db.exec('DROP TRIGGER force_revoke_audit_failure');
  assert.equal(await queryTriggerCount('force_revoke_audit_failure'),0,'revoke-failure trigger is removed before the success control');
  assert.equal((await call(`${grants}/${encodeURIComponent(target)}`,superAdmin,'DELETE')).status,200,'revoke succeeds once the forced audit failure is removed');
 });
});
