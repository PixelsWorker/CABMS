import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { G01_MIGRATION_MANIFEST } from '../../backend/db/migrate.ts';
import type { D1Database } from '../../backend/db/d1.ts';
import { G01_TEST_AUTH, installG01TestAuthFixtures, applyG01TestMembershipEvent, setG01TestAccountDisabled } from '../support/g01SyntheticFixtures.ts';
import { createFirebaseFixture } from '../support/firebaseTokens.ts';

const { createTestHarness } = createRequire(import.meta.url)('wrangler');
const singlePersonMigration = readFileSync('migrations/0038_single_person_visit_assignment.sql', 'utf8');

test('proposed 0038 allows a sole authorized admin to be own assignee and rejects ineligible assignments on disposable D1', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cabms-single-person-d1-'));
  const sqlDir = path.join(dir, 'migrations');
  mkdirSync(sqlDir);
  for (const [name] of G01_MIGRATION_MANIFEST) writeFileSync(path.join(sqlDir, name), readFileSync(path.resolve('migrations', name)));
  writeFileSync(path.join(sqlDir, '0038_single_person_visit_assignment.sql'), singlePersonMigration);

  const identity = await createFirebaseFixture();
  const runId = randomUUID();
  const setupSecret = randomUUID();
  const configPath = path.join(dir, 'wrangler.json');
  writeFileSync(configPath, JSON.stringify({
    name: 'cabms-single-person-proposal-disposable', main: path.resolve('tests/support/worker.ts'),
    compatibility_date: '2026-10-28', compatibility_flags: ['nodejs_compat'],
    vars: { ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test', TEST_PUBLIC_JWKS: JSON.stringify(identity.jwks()), TEST_RUN_ID: runId, TEST_SETUP_SECRET: setupSecret },
    d1_databases: [{ binding: 'DB', database_name: `cabms-single-person-${runId}`, database_id: `cabms-single-person-${runId}`, migrations_dir: sqlDir }],
  }));

  const harness = createTestHarness({ workers: [{ configPath }] });
  t.after(async () => {
    await harness.close();
    const resolved = realpathSync(dir);
    assert.equal(path.dirname(resolved), realpathSync(tmpdir()));
    assert.match(path.basename(resolved), /^cabms-single-person-d1-/);
    rmSync(resolved, { recursive: true, force: true });
  });
  await harness.listen();
  const worker = harness.getWorker('cabms-single-person-proposal-disposable');
  await worker.applyD1Migrations('DB');
  const db = (await worker.getEnv()).DB as D1Database;
  await installG01TestAuthFixtures(db);

  const base = 'http://localhost/api/v1/workspaces/solarcell';
  const ownerToken = `Bearer ${await identity.token(G01_TEST_AUTH.ownerAdmin.uid,G01_TEST_AUTH.ownerAdmin.email)}`;
  const superAdminToken = `Bearer ${await identity.token(G01_TEST_AUTH.superAdmin.uid,G01_TEST_AUTH.superAdmin.email)}`;
  const officeToken = `Bearer ${await identity.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email)}`;
  const ownerRosterResponse = await worker.fetch(`${base}/compliance-jobs?view=technicians`, { headers: { Authorization: ownerToken } });
  assert.equal(ownerRosterResponse.status, 200);
  const ownerRoster = await ownerRosterResponse.json() as Array<{id:string;display_name:string}>;
  assert.ok(ownerRoster.some(person=>person.id===G01_TEST_AUTH.ownerAdmin.userId), 'admin roster includes the current admin only for self-operation');
  assert.ok(ownerRoster.some(person=>person.id===G01_TEST_AUTH.technician.userId), 'active technicians remain available');
  assert.ok(!ownerRoster.some(person=>person.id===G01_TEST_AUTH.superAdmin.userId), 'owner cannot assign a different admin');
  const otherWorkspaceRosterResponse = await worker.fetch('http://localhost/api/v1/workspaces/smart_home/compliance-jobs?view=technicians', { headers: { Authorization: superAdminToken } });
  assert.equal(otherWorkspaceRosterResponse.status,200);
  const otherWorkspaceRoster=await otherWorkspaceRosterResponse.json() as Array<{id:string;display_name:string}>;
  assert.ok(!otherWorkspaceRoster.some(person=>person.id===G01_TEST_AUTH.ownerAdmin.userId), 'admins from another workspace are not exposed in this roster');
  const officeRosterResponse = await worker.fetch(`${base}/compliance-jobs?view=technicians`, { headers: { Authorization: officeToken } });
  assert.equal(officeRosterResponse.status, 200);
  const officeRoster = await officeRosterResponse.json() as Array<{id:string;display_name:string}>;
  assert.ok(!officeRoster.some(person=>person.id===G01_TEST_AUTH.ownerAdmin.userId), 'office users cannot assign an admin as field operator');

  const customerId = randomUUID();
  const now = new Date().toISOString();
  await db.batch([
    db.prepare(`INSERT INTO customers(id,workspace_id,myob_customer_id,name,contact_person,email,billing_address,sync_status,created_at,updated_at)
      VALUES(?,'solarcell',?,'Proposal Customer','Proposal Customer','proposal@example.invalid','','SYNCED',?,?)`)
      .bind(customerId,`SYNTHETIC-${customerId}`,now,now),
    db.prepare("INSERT INTO customer_brand_affiliations(customer_id,workspace_id,brand_id,created_at) VALUES(?,'solarcell','solarcell',?)").bind(customerId,now),
  ]);
  const createdResponse = await worker.fetch(base+'/compliance-jobs', {
    method:'POST', headers:{Authorization:ownerToken,'Content-Type':'application/json','Idempotency-Key':randomUUID()},
    body:JSON.stringify({title:'Admin self-operation proposal job',job_type_id:'jt-solar-service',expected_policy_id:'pol-solar-service-v1',
      assignee_id:G01_TEST_AUTH.ownerAdmin.userId,customer_name:'Proposal Customer',site_address:'1 Synthetic Street',billing_customer_id:customerId}),
  });
  assert.equal(createdResponse.status,201,await createdResponse.clone().text());
  const createdJob=await createdResponse.json() as {job_id:string};

  const unassignedResponse=await worker.fetch(base+'/compliance-jobs', {
    method:'POST', headers:{Authorization:ownerToken,'Content-Type':'application/json','Idempotency-Key':randomUUID()},
    body:JSON.stringify({title:'Admin self-assignment after creation',job_type_id:'jt-solar-service',expected_policy_id:'pol-solar-service-v1',
      assignee_id:null,customer_name:'Proposal Customer',site_address:'1 Synthetic Street',billing_customer_id:customerId}),
  });
  assert.equal(unassignedResponse.status,201,await unassignedResponse.clone().text());
  const unassignedJob=await unassignedResponse.json() as {job_id:string};
  const assignmentResponse=await worker.fetch(`${base}/compliance-jobs/${unassignedJob.job_id}?operation=ASSIGN`, {
    method:'POST', headers:{Authorization:ownerToken,'Content-Type':'application/json','If-Match':'"1"','Idempotency-Key':randomUUID()},
    body:JSON.stringify({assignee_id:G01_TEST_AUTH.ownerAdmin.userId}),
  });
  assert.equal(assignmentResponse.status,200,await assignmentResponse.clone().text());
  const visitResponse=await worker.fetch(base+'/visits', {
    method:'POST', headers:{Authorization:ownerToken,'Content-Type':'application/json','Idempotency-Key':randomUUID()},
    body:JSON.stringify({visit_id:randomUUID(),job_id:createdJob.job_id,version:1,technician_id:G01_TEST_AUTH.ownerAdmin.userId,
      starts_at:'2026-12-17T02:00:00.000Z',duration_minutes:60,status:'SCHEDULED',reason:''}),
  });
  assert.equal(visitResponse.status,200,await visitResponse.clone().text());

  const officeCreateAttempt = await worker.fetch(base+'/compliance-jobs', {
    method:'POST', headers:{Authorization:officeToken,'Content-Type':'application/json','Idempotency-Key':randomUUID()},
    body:JSON.stringify({title:'Rejected admin assignment',job_type_id:'jt-solar-service',expected_policy_id:'pol-solar-service-v1',
      assignee_id:G01_TEST_AUTH.ownerAdmin.userId,customer_name:'Proposal Customer',site_address:'1 Synthetic Street',billing_customer_id:customerId}),
  });
  assert.equal(officeCreateAttempt.status,422);
  assert.equal((await officeCreateAttempt.json() as {code:string}).code,'ASSIGNEE_INELIGIBLE');

  const insertOperation = async (input: { actor: string; action: 'CREATE' | 'ASSIGN'; target: string; version: number }) => {
    const id = randomUUID();
    await db.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint)
      VALUES(?,'solarcell',?,?,?,?,?)`).bind(id, input.actor, input.action, input.target, input.version, 'a'.repeat(64)).run();
    return id;
  };
  const createJob = async (input: { actor: string; assignee: string | null; workspace?: string; type?: string; policy?: string }) => {
    const workspace = input.workspace ?? 'solarcell';
    const id = randomUUID();
    const operationId = randomUUID();
    const operation = await db.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint)
      VALUES(?,?,?,'CREATE',?,0,?)`).bind(operationId, workspace, input.actor, id, 'b'.repeat(64)).run();
    assert.equal(operation.meta.changes, 1);
    await db.prepare(`INSERT INTO compliance_jobs(id,workspace_id,job_type_id,policy_id,title,assignee_id,operation_id,customer_name,site_address)
      VALUES(?,?,?,?,?,?,?,'Synthetic Customer','1 Synthetic Test Street')`).bind(id, workspace,
      input.type ?? 'jt-solar-service', input.policy ?? 'pol-solar-service-v1', 'Synthetic single-operator job', input.assignee, operationId).run();
    return id;
  };

  // Active technician assignment remains valid.
  const technicianJob = await createJob({ actor: G01_TEST_AUTH.officeStaff.userId, assignee: G01_TEST_AUTH.technician.userId });
  assert.ok(technicianJob);

  // Owner Admin may be self-assigned during job creation and may be scheduled as the assignee.
  const ownerJob = await createJob({ actor: G01_TEST_AUTH.ownerAdmin.userId, assignee: G01_TEST_AUTH.ownerAdmin.userId });
  await db.prepare(`INSERT INTO compliance_visit_events(workspace_id,visit_id,version,job_id,technician_id,starts_at,duration_minutes,status,reason,actor_id,operation_key)
    VALUES('solarcell',?,1,?,?,?,60,'SCHEDULED','',?,'single-owner-visit')`)
    .bind(randomUUID(), ownerJob, G01_TEST_AUTH.ownerAdmin.userId, '2026-12-16T04:00:00.000Z', G01_TEST_AUTH.ownerAdmin.userId).run();

  // An admin cannot assign a different admin, even when both identities have workspace membership.
  const unassigned = await createJob({ actor: G01_TEST_AUTH.ownerAdmin.userId, assignee: null });
  const assignOtherAdmin = await insertOperation({ actor: G01_TEST_AUTH.ownerAdmin.userId, action: 'ASSIGN', target: unassigned, version: 1 });
  await assert.rejects(() => db.prepare(`UPDATE compliance_jobs SET operation_id=?,version=version+1,assignee_id=? WHERE workspace_id='solarcell' AND id=?`)
    .bind(assignOtherAdmin, G01_TEST_AUTH.superAdmin.userId, unassigned).run(), /ASSIGNEE_INELIGIBLE/);

  // Suspension and account disablement make a formerly valid Technician ineligible.
  await applyG01TestMembershipEvent(db, { actorUserId: G01_TEST_AUTH.superAdmin.userId,
    userId: G01_TEST_AUTH.technician.userId, workspaceId: 'solarcell', operation: 'SUSPEND',
    expectedRole: 'technician', nextRole: 'technician', expectedStatus: 'ACTIVE', nextStatus: 'SUSPENDED' });
  await assert.rejects(() => createJob({ actor: G01_TEST_AUTH.officeStaff.userId, assignee: G01_TEST_AUTH.technician.userId }), /ASSIGNEE_INELIGIBLE/);
  const suspendedRosterResponse=await worker.fetch(`${base}/compliance-jobs?view=technicians`,{headers:{Authorization:ownerToken}});
  assert.equal(suspendedRosterResponse.status,200);
  const suspendedRoster=await suspendedRosterResponse.json() as Array<{id:string;display_name:string}>;
  assert.ok(!suspendedRoster.some(person=>person.id===G01_TEST_AUTH.technician.userId),'suspended members are absent from the assignment roster');
  await applyG01TestMembershipEvent(db, { actorUserId: G01_TEST_AUTH.superAdmin.userId,
    userId: G01_TEST_AUTH.technician.userId, workspaceId: 'solarcell', operation: 'REACTIVATE',
    expectedRole: 'technician', nextRole: 'technician', expectedStatus: 'SUSPENDED', nextStatus: 'ACTIVE' });
  await setG01TestAccountDisabled(db, { userId: G01_TEST_AUTH.technician.userId, disabled: 1 });
  await assert.rejects(() => createJob({ actor: G01_TEST_AUTH.officeStaff.userId, assignee: G01_TEST_AUTH.technician.userId }), /ASSIGNEE_INELIGIBLE/);
});
