import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLocalD1Database, type LocalD1Database } from '../backend/db/d1.ts';
import { initializePreOperationalDatabase } from './support/preOperationalMigrations.ts';
import { createWorker } from '../backend/index.ts';
import { createAuthenticationService } from '../backend/workers/auth.ts';
import { createFirebaseFixture } from './support/firebaseTokens.ts';
import { G01_TEST_AUTH, installG01TestAuthFixtures } from './support/g01SyntheticFixtures.ts';

const root = path.resolve(fileURLToPath(import.meta.url), '..', '..');
const sql = (name: string) => readFileSync(path.resolve(root, 'migrations', name), 'utf8');

test('signer grant administration scopes list/grant/revoke to current published revision and preserves signoffs', async t => {
 const db = createLocalD1Database() as LocalD1Database; t.after(() => db.getSqliteHandle().close());
 await initializePreOperationalDatabase(db);
 for (const name of ['0014_c1_null_safe_guards.sql','0015_persistent_job_compliance.sql','0016_compliance_visit_events.sql','0017_operational_job_details.sql','0037_protected_user_management.sql']) await db.exec(sql(name));
 await db.exec(sql('0050_signer_grant_audit.sql'));
 await installG01TestAuthFixtures(db);
 const fixture = await createFirebaseFixture(); const worker = createWorker(createAuthenticationService(fixture.transport));
 const env = { DB: db, ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test' };
 const token = async (user: typeof G01_TEST_AUTH[keyof typeof G01_TEST_AUTH]) => `Bearer ${await fixture.token(user.uid,user.email)}`;
 const owner = await token(G01_TEST_AUTH.ownerAdmin), superAdmin = await token(G01_TEST_AUTH.superAdmin), staff = await token(G01_TEST_AUTH.officeStaff), tech = await token(G01_TEST_AUTH.technician);
 const req = (path: string, auth: string, method='GET', body?: unknown, ws='solarcell') => worker.fetch(new Request(`http://localhost/api/v1/workspaces/${ws}/${path}`,{method,headers:{Authorization:auth,...(body===undefined?{}:{'Content-Type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})}),env);
 const schema={sections:[{title:'Inspection',fields:[{key:'result',label:'Result',type:'PASS_FAIL',required:true}]}]};
 const form = await req('form-definitions',staff,'POST',{title:'Synthetic Signer Test',code:'SIGNER-TEST',description:'synthetic',category:'Custom',brand_id:'solarcell',schema});
 assert.equal(form.status,201); const {id,revision_id:revision}=await form.json() as {id:string;revision_id:string};
 let detail=await (await req(`form-definitions/${id}`,staff)).json() as any; let updated=detail.revisions[0].updated_at;
 assert.equal((await req(`form-definitions/${id}/revisions/${revision}/review`,staff,'POST',{expected_updated_at:updated})).status,200);
 assert.equal((await req(`form-definitions/${id}/revisions/${revision}/approve`,owner,'POST')).status,200);
 const base=`form-definitions/${id}/revisions/${revision}/signer-grants`;
 assert.equal((await req(base,staff)).status,403,'staff cannot manage grants');
 assert.equal((await req(base,tech)).status,403,'technician cannot manage grants');
 const eligible=await req(`${base}?view=eligible`,owner);assert.equal(eligible.status,200);assert.ok((await eligible.json() as any[]).some(u=>u.user_id===G01_TEST_AUTH.officeStaff.userId));
 assert.equal((await req(base,owner,'POST',{user_id:G01_TEST_AUTH.officeStaff.userId})).status,403,'owner admin cannot grant');
 const grant=await req(base,superAdmin,'POST',{user_id:G01_TEST_AUTH.officeStaff.userId}); assert.equal(grant.status,201);
 const audit=await db.prepare("SELECT workspace_id,revision_id,target_user_id,actor_user_id,event_type,occurred_at FROM compliance_signer_grant_events WHERE workspace_id=? AND revision_id=? AND target_user_id=?").bind('solarcell',revision,G01_TEST_AUTH.officeStaff.userId).first<Record<string,string>>();
 assert.deepEqual({...audit},{workspace_id:'solarcell',revision_id:revision,target_user_id:G01_TEST_AUTH.officeStaff.userId,actor_user_id:G01_TEST_AUTH.superAdmin.userId,event_type:'GRANTED',occurred_at:audit?.occurred_at});
 assert.ok(audit?.occurred_at);
 await assert.rejects(db.exec("INSERT OR REPLACE INTO compliance_signer_grant_events SELECT * FROM compliance_signer_grant_events WHERE workspace_id='solarcell' AND revision_id='"+revision+"' AND target_user_id='"+G01_TEST_AUTH.officeStaff.userId+"'"),/SIGNER_GRANT_AUDIT_IMMUTABLE/,'replacement insert cannot overwrite an audit event');
 assert.equal((await req(base,superAdmin,'POST',{user_id:G01_TEST_AUTH.officeStaff.userId})).status,201,'grant is idempotent');
 assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM compliance_signer_grant_events WHERE workspace_id=? AND revision_id=? AND target_user_id=?").bind('solarcell',revision,G01_TEST_AUTH.officeStaff.userId).first<number>('n'),1,'idempotent grant does not create duplicate audit');
 await db.exec("CREATE TRIGGER test_fail_signer_audit BEFORE INSERT ON compliance_signer_grant_events WHEN NEW.target_user_id='"+G01_TEST_AUTH.technician.userId+"' BEGIN SELECT RAISE(ABORT,'forced audit failure'); END");
 assert.equal((await req(base,superAdmin,'POST',{user_id:G01_TEST_AUTH.technician.userId})).status,500,'audit failure rejects transaction');
 assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM compliance_signer_grants WHERE workspace_id=? AND revision_id=? AND user_id=?').bind('solarcell',revision,G01_TEST_AUTH.technician.userId).first<number>('n'),0,'grant rolls back when audit fails');
 await db.exec('DROP TRIGGER test_fail_signer_audit');
 let listed=await req(base,owner); assert.equal(listed.status,200); assert.equal((await listed.json() as any[]).length,1);
 assert.equal((await req(base,superAdmin,'POST',{user_id:'unknown-user'})).status,400);
 assert.equal((await req(`form-definitions/${id}/revisions/${revision}/signer-grants/a%2Fb`,superAdmin,'DELETE')).status,422);
 // Signoff snapshots are historical records and must survive revocation.
 // Seed one synthetic historical snapshot independently of job fixtures; only this
 // disposable DB's actor/FK constraints are relaxed for fixture insertion.
 await db.exec('DROP TRIGGER compliance_signoffs_actor');
 await db.exec('DROP TRIGGER compliance_signoff_guard');
 await db.exec('PRAGMA foreign_keys=OFF');
 await db.prepare("INSERT INTO compliance_signoffs VALUES('solarcell','synthetic-job','synthetic-occurrence',1,'{}',?,'synthetic-signoff')").bind('a'.repeat(64)).run();
 await db.exec('PRAGMA foreign_keys=ON');
 assert.equal((await req(`${base}/${encodeURIComponent(G01_TEST_AUTH.officeStaff.userId)}`,owner,'DELETE')).status,403,'owner admin cannot revoke');
 assert.equal((await req(`${base}/${encodeURIComponent(G01_TEST_AUTH.officeStaff.userId)}`,superAdmin,'DELETE')).status,200);
 listed=await req(base,owner); assert.deepEqual(await listed.json(),[]);
 assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM compliance_signoffs WHERE operation_id='synthetic-signoff'").first<number>('n'),1);
 const grantAgain=await req(base,superAdmin,'POST',{user_id:G01_TEST_AUTH.officeStaff.userId}); assert.equal(grantAgain.status,201);
 const staleBase=`form-definitions/${id}/revisions/unrelated-revision/signer-grants`;
 assert.notEqual((await req(staleBase,owner)).status,200,'stale revision is rejected');
 assert.notEqual((await req(staleBase,owner,'POST',{user_id:G01_TEST_AUTH.officeStaff.userId})).status,201,'stale revision cannot change grants');
 assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM compliance_signer_grants WHERE workspace_id=? AND revision_id=? AND user_id=?').bind('solarcell',revision,G01_TEST_AUTH.officeStaff.userId).first<number>('n'),1,'stale request had no side effect');
});

test('signer grant administration permits revoking and replacing signers on older published revisions after newer revision is published', async t => {
 const db = createLocalD1Database() as LocalD1Database; t.after(() => db.getSqliteHandle().close());
 await initializePreOperationalDatabase(db);
 for (const name of ['0014_c1_null_safe_guards.sql','0015_persistent_job_compliance.sql','0016_compliance_visit_events.sql','0017_operational_job_details.sql','0037_protected_user_management.sql']) await db.exec(sql(name));
 await db.exec(sql('0050_signer_grant_audit.sql'));
 await installG01TestAuthFixtures(db);
 const fixture = await createFirebaseFixture(); const worker = createWorker(createAuthenticationService(fixture.transport));
 const env = { DB: db, ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test' };
 const token = async (user: typeof G01_TEST_AUTH[keyof typeof G01_TEST_AUTH]) => `Bearer ${await fixture.token(user.uid,user.email)}`;
 const owner = await token(G01_TEST_AUTH.ownerAdmin), superAdmin = await token(G01_TEST_AUTH.superAdmin), staff = await token(G01_TEST_AUTH.officeStaff), tech = await token(G01_TEST_AUTH.technician);
 const req = (p: string, auth: string, method='GET', body?: unknown, ws='solarcell') => worker.fetch(new Request(`http://localhost/api/v1/workspaces/${ws}/${p}`,{method,headers:{Authorization:auth,...(body===undefined?{}:{'Content-Type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})}),env);
 const schema={sections:[{title:'Inspection',fields:[{key:'result',label:'Result',type:'PASS_FAIL',required:true}]}]};
 const form = await req('form-definitions',staff,'POST',{title:'Older Revision Signer Test',code:'OLD-REV-TEST',description:'synthetic',category:'Custom',brand_id:'solarcell',schema});
 assert.equal(form.status,201); const {id,revision_id:rev1}=await form.json() as {id:string;revision_id:string};
 let detail=await (await req(`form-definitions/${id}`,staff)).json() as any;
 assert.equal((await req(`form-definitions/${id}/revisions/${rev1}/review`,staff,'POST',{expected_updated_at:detail.revisions[0].updated_at})).status,200);
 assert.equal((await req(`form-definitions/${id}/revisions/${rev1}/approve`,owner,'POST')).status,200);
 const rev1Base=`form-definitions/${id}/revisions/${rev1}/signer-grants`;
 assert.equal((await req(rev1Base,superAdmin,'POST',{user_id:G01_TEST_AUTH.officeStaff.userId})).status,201);
 const rev2Res = await req(`form-definitions/${id}/revisions`,staff,'POST',{schema});
 assert.equal(rev2Res.status,201); const {revision_id:rev2}=await rev2Res.json() as {revision_id:string};
 detail=await (await req(`form-definitions/${id}`,staff)).json() as any;
 const rev2Row=detail.revisions.find((r:any)=>r.id===rev2);
 assert.equal((await req(`form-definitions/${id}/revisions/${rev2}/review`,staff,'POST',{expected_updated_at:rev2Row.updated_at})).status,200);
 assert.equal((await req(`form-definitions/${id}/revisions/${rev2}/approve`,owner,'POST')).status,200);
 const rev2Base=`form-definitions/${id}/revisions/${rev2}/signer-grants`;
 assert.equal((await req(rev2Base,superAdmin,'POST',{user_id:G01_TEST_AUTH.technician.userId})).status,201);
 // Revoke Revision 1 signer after Revision 2 is published
 assert.equal((await req(`${rev1Base}/${encodeURIComponent(G01_TEST_AUTH.officeStaff.userId)}`,owner,'DELETE')).status,403);
 assert.equal((await req(`${rev1Base}/${encodeURIComponent(G01_TEST_AUTH.officeStaff.userId)}`,superAdmin,'DELETE')).status,200);
 assert.deepEqual(await (await req(rev1Base,owner)).json(),[]);
 // Grant replacement signer on Revision 1 after Revision 2 is published
 assert.equal((await req(rev1Base,superAdmin,'POST',{user_id:G01_TEST_AUTH.technician.userId})).status,201);
 const rev1Grants = await (await req(rev1Base,owner)).json() as any[];
 assert.equal(rev1Grants.length,1);
 assert.equal(rev1Grants[0].user_id,G01_TEST_AUTH.technician.userId);
 // Revision 2 grants remain unaffected
 const rev2Grants = await (await req(rev2Base,owner)).json() as any[];
 assert.equal(rev2Grants.length,1);
 assert.equal(rev2Grants[0].user_id,G01_TEST_AUTH.technician.userId);
 // Unauthorized and cross-workspace mutations are denied
 assert.equal((await req(rev1Base,staff,'POST',{user_id:G01_TEST_AUTH.officeStaff.userId})).status,403);
 assert.equal((await req(`${rev1Base}/${encodeURIComponent(G01_TEST_AUTH.technician.userId)}`,tech,'DELETE')).status,403);
 assert.notEqual((await req(rev1Base,superAdmin,'POST',{user_id:G01_TEST_AUTH.officeStaff.userId},'smart_home')).status,201);
});
