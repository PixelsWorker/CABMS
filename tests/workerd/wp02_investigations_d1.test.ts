import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync,mkdtempSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadVerifiedMigrations } from '../../backend/db/migrate.ts';
import { createFirebaseFixture } from '../support/firebaseTokens.ts';
import { G01_TEST_AUTH,installG01TestAuthFixtures } from '../support/g01SyntheticFixtures.ts';
import type { D1Database } from '../../backend/db/d1.ts';

const {createTestHarness}=createRequire(import.meta.url)('wrangler');
for(const mode of ['fresh','upgrade'] as const) test(`customer investigation migration on disposable Workerd D1: ${mode}`,{timeout:90000},async()=>{
  const dir=mkdtempSync(join(tmpdir(),'cabms-wp02-d1-')); const migrationDir=join(dir,'migrations'); mkdirSync(migrationDir);
  const migrations=loadVerifiedMigrations();
  for(const m of migrations) if(mode==='fresh' || !m.name.startsWith('0025_')) writeFileSync(join(migrationDir,m.name),m.bytes);
  const fixture=await createFirebaseFixture(); const config=join(dir,'wrangler.json'); const workerName=`wp02-${randomUUID()}`;
  writeFileSync(config,JSON.stringify({name:workerName,main:resolve('tests/support/worker.ts'),compatibility_date:'2026-10-28',compatibility_flags:['nodejs_compat'],
    d1_databases:[{binding:'DB',database_name:'wp02-disposable',database_id:`wp02-${mode}`,migrations_dir:migrationDir}],
    vars:{ENVIRONMENT:'test',FIREBASE_PROJECT_ID:'cabms-test',TEST_PUBLIC_JWKS:JSON.stringify(fixture.jwks()),TEST_RUN_ID:randomUUID(),TEST_SETUP_SECRET:randomUUID()}}));
  const harness=createTestHarness({workers:[{configPath:config}]});
  try {
    await harness.listen(); const worker=harness.getWorker(workerName);
    await worker.applyD1Migrations('DB'); const db:D1Database=(await worker.getEnv()).DB;
    await installG01TestAuthFixtures(db);
    const staff=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email);
    const admin=await fixture.token(G01_TEST_AUTH.ownerAdmin.uid,G01_TEST_AUTH.ownerAdmin.email);
    const call=(path:string,token:string,method='GET',body?:unknown)=>worker.fetch(`http://localhost${path}`,{method,headers:{Authorization:`Bearer ${token}`,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
    const created=await call('/api/v1/workspaces/solarcell/customers',staff,'POST',{name:`Fixture ${mode}`,email:`${mode}@example.invalid`,brand_affiliations:['solarcell'],simulated_outcome:'UNCERTAIN'});
    assert.equal(created.status,201); const id=((await created.json()) as {customer:{id:string}}).customer.id;
    const log=await db.prepare("SELECT id FROM customer_myob_sync_log WHERE customer_id=? AND operation='CREATE'").bind(id).first<{id:string}>(); assert.ok(log);
    await db.prepare("UPDATE customers SET sync_status='PENDING' WHERE id=?").bind(id).run();
    if(mode==='upgrade') { const m=migrations.find(x=>x.name.startsWith('0025_'))!; writeFileSync(join(migrationDir,m.name),m.bytes); await worker.applyD1Migrations('DB'); }
    assert.equal((await db.prepare('SELECT sync_status FROM customers WHERE id=?').bind(id).first<{sync_status:string}>())?.sync_status,'PENDING');
    assert.equal((await db.prepare('SELECT outcome FROM customer_myob_sync_log WHERE id=?').bind(log.id).first<{outcome:string}>())?.outcome,'UNCERTAIN');
    const path=`/api/v1/workspaces/solarcell/customers/${id}/investigations`;
    assert.equal((await call(path,staff,'POST',{sync_log_id:log.id,evidence_reference:'CASE-D1-1'})).status,403);
    assert.equal((await call(path,admin,'POST',{sync_log_id:log.id,evidence_reference:'CASE-PASSWORD-SECRET'})).status,422);
    await db.prepare("UPDATE workspace_memberships SET role='office_staff' WHERE workspace_id='solarcell' AND user_id=?").bind(G01_TEST_AUTH.ownerAdmin.userId).run();
    assert.equal((await call(path,admin,'POST',{sync_log_id:log.id,evidence_reference:'CASE-D1-1'})).status,403);
    await db.prepare("UPDATE workspace_memberships SET role='owner_admin' WHERE workspace_id='solarcell' AND user_id=?").bind(G01_TEST_AUTH.ownerAdmin.userId).run();
    assert.equal((await call(path,admin,'POST',{sync_log_id:log.id,evidence_reference:'CASE-D1-1'})).status,201);
    const history=await call(path,admin); assert.equal(history.status,200);
    const body=await history.json() as {investigations:Array<{id:string;outcome:string}>}; assert.equal(body.investigations.length,1); assert.equal(body.investigations[0].outcome,'UNRESOLVED');
    const audit=body.investigations[0].id;
    await assert.rejects(db.prepare("UPDATE customers SET workspace_id='cctv' WHERE id=?").bind(id).run());
    await assert.rejects(db.prepare("UPDATE customer_myob_sync_log SET workspace_id='cctv' WHERE id=?").bind(log.id).run());
    await assert.rejects(db.prepare('INSERT OR REPLACE INTO customer_sync_investigations SELECT * FROM customer_sync_investigations WHERE id=?').bind(audit).run());
    await assert.rejects(db.prepare('INSERT OR REPLACE INTO customers SELECT * FROM customers WHERE id=?').bind(id).run());
    await assert.rejects(db.prepare(`INSERT OR REPLACE INTO customer_myob_sync_log SELECT 'replacement-log',workspace_id,customer_id,idempotency_key,operation,outcome,myob_card_id,is_sandbox,actor_user_id,request_id,detail,created_at FROM customer_myob_sync_log WHERE id=?`).bind(log.id).run());
    await assert.rejects(db.prepare("UPDATE customer_myob_sync_log SET detail='changed' WHERE id=?").bind(log.id).run());
    await assert.rejects(db.prepare('DELETE FROM customer_myob_sync_log WHERE id=?').bind(log.id).run());
    await assert.rejects(db.prepare('DELETE FROM users WHERE id=?').bind(G01_TEST_AUTH.ownerAdmin.userId).run());
    await assert.rejects(db.prepare("UPDATE workspaces SET id='other-workspace' WHERE id='solarcell'").run());
    await assert.rejects(db.prepare('DELETE FROM customers WHERE id=?').bind(id).run());
    await assert.rejects(db.prepare("DELETE FROM workspaces WHERE id='solarcell'").run());
    assert.equal((await call(`/api/v1/workspaces/cctv/customers/${id}/investigations`,admin)).status,403);
  } finally { await harness.close(); }
});
