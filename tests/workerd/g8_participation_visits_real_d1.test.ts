import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import type { D1Database } from '../../backend/db/d1.ts';
import { loadVerifiedMigrations } from '../../backend/db/migrate.ts';
import { handleCrossCompanyJobParticipation } from '../../backend/workers/routes/crossCompanyJobs.ts';
import { handleVisits } from '../../backend/workers/routes/visits.ts';
import { G01_TEST_AUTH, installG01TestAuthFixtures } from '../support/g01SyntheticFixtures.ts';

const { createTestHarness } = createRequire(import.meta.url)('wrangler');

test('G8 participation and participant visits enforce capacity, dual-admin revocation, and access boundary on disposable Workerd/D1', { timeout: 90_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cabms-g8-participation-d1-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const migrationsDir = join(dir, 'migrations'); mkdirSync(migrationsDir);
  for (const migration of loadVerifiedMigrations()) writeFileSync(join(migrationsDir, migration.name), migration.bytes);
  const fixture = await import('../support/firebaseTokens.ts').then(m => m.createFirebaseFixture());
  const name = `g8-participation-${randomUUID()}`;
  const secret = randomUUID();
  const config = join(dir, 'wrangler.json');
  writeFileSync(config, JSON.stringify({
    name, main: resolve('tests/support/worker.ts'), compatibility_date: '2026-10-28', compatibility_flags: ['nodejs_compat'],
    d1_databases: [{ binding: 'DB', database_name: 'g8-disposable', database_id: randomUUID(), migrations_dir: migrationsDir }],
    vars: { ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test', TEST_PUBLIC_JWKS: JSON.stringify(fixture.jwks()),
      TEST_RUN_ID: randomUUID(), TEST_SETUP_SECRET: secret },
  }));
  const harness = createTestHarness({ workers: [{ configPath: config }] });
  try {
    await harness.listen();
    const worker = harness.getWorker(name); await worker.applyD1Migrations('DB');
    const db: D1Database = (await worker.getEnv()).DB;
    await installG01TestAuthFixtures(db);
    const primary = 'solarcell';
    const p1 = 'smart_home';
    const p2 = 'cctv';
    const admin = G01_TEST_AUTH.superAdmin;
    const adminAuth = { authenticateRequest: async () => ({ userId: admin.userId, providerId: 'firebase', providerSubjectId: admin.uid }) } as any;
    const secondAdmin = G01_TEST_AUTH.superAdminSecond;
    const secondAdminAuth = { authenticateRequest: async () => ({ userId: secondAdmin.userId, providerId: 'firebase', providerSubjectId: secondAdmin.uid }) } as any;
    const env = { DB: db } as any;
    const participation = (acting: string, participant: string, action: 'add'|'revoke', version: number, key: string, auth=adminAuth) =>
      handleCrossCompanyJobParticipation(new Request('https://local.invalid/participation', { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key, 'If-Match': `"${version}"` }, body: '{}' }),
      env, acting, primary, 'g8-job', participant, action, `req-${key}`, auth);

    const template = await db.prepare(`SELECT t.id AS job_type_id,p.id AS policy_id,t.brand_id FROM job_types t
      JOIN job_type_compliance_policies p ON p.job_type_id=t.id AND p.id=t.current_policy_version_id
      WHERE t.workspace_id=? AND t.status='ACTIVE' AND p.status='PUBLISHED'
        AND NOT EXISTS(SELECT 1 FROM job_type_required_forms l WHERE l.policy_version_id=p.id AND l.required=1) LIMIT 1`)
      .bind(primary).first<{job_type_id:string;policy_id:string;brand_id:string}>();
    assert.ok(template, 'a published no-required-form job policy exists in the disposable migration chain');
    const digest = createHash('sha256').update('g8-d1-fixture').digest('hex');
    await db.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint)
      VALUES('g8-create',?,?,'CREATE','g8-job',0,?)`).bind(primary, admin.userId, digest).run();
    await db.prepare(`INSERT INTO compliance_jobs(id,workspace_id,job_type_id,policy_id,title,status,version,assignee_id,
      operation_id,customer_name,site_address,workflow_kind,brand_id) VALUES('g8-job',?,?,?,
      'G8 synthetic job','OPEN',1,NULL,'g8-create','Synthetic customer','Synthetic site','TYPED',?)`)
      .bind(primary, template.job_type_id, template.policy_id, template.brand_id).run();

    assert.equal((await participation(primary, p1, 'add', 0, 'g8-add-1')).status, 201, 'primary + one participant is two businesses');
    const adminToken = await fixture.token(admin.uid, admin.email);
    const publicAdd = await worker.fetch(
      `http://localhost/api/v1/workspaces/${primary}/compliance-jobs/g8-job?view=participation&action=add&participant_workspace_id=${p2}`,
      { method:'POST', headers:{ Authorization:`Bearer ${adminToken}`, 'Content-Type':'application/json',
        'Idempotency-Key':'g8-public-add-2', 'If-Match':'"0"' }, body:'{}' });
    assert.equal(publicAdd.status, 201, 'public compliance-jobs route reaches participation handler on Workerd/D1');
    const officeToken = await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);
    const publicDenied = await worker.fetch(
      `http://localhost/api/v1/workspaces/${primary}/compliance-jobs/g8-job?view=participation&action=add&participant_workspace_id=missing_participant`,
      { method:'POST', headers:{ Authorization:`Bearer ${officeToken}`, 'Content-Type':'application/json',
        'Idempotency-Key':'g8-public-denied', 'If-Match':'"0"' }, body:'{}' });
    assert.equal(publicDenied.status, 404, 'public route authenticates synthetic identity and denies a non-admin');
    assert.equal(await db.prepare(`SELECT count(*) FROM cross_company_participation WHERE primary_workspace_id=? AND job_id=? AND state='ACTIVE'`)
      .bind(primary, 'g8-job').first('count(*)'), 2);
    const deniedAuth = { authenticateRequest: async () => ({ userId: G01_TEST_AUTH.officeStaff.userId, providerId: 'firebase', providerSubjectId: 'test_g01_uid_office_staff' }) } as any;
    assert.equal((await participation(primary, 'missing_participant', 'add', 0, 'g8-add-denied', deniedAuth)).status, 404,
      'an authenticated non-admin cannot add a business');
    assert.equal((await participation(primary, 'missing_participant', 'add', 0, 'g8-add-capacity')).status, 409,
      'a fourth business is blocked by the two-participant capacity');

    // Revocation is authorized only while the same authenticated admin retains approved admin membership in both businesses.
    const wrongSubjectAuth = { authenticateRequest: async () => ({ userId: admin.userId, providerId: 'firebase', providerSubjectId: 'wrong-subject' }) } as any;
    assert.notEqual((await participation(primary, p1, 'revoke', 1, 'g8-revoke-denied', wrongSubjectAuth)).status, 201,
      'revocation fails closed when the actor lacks current approval in the participant business');
    assert.equal((await participation(p1, p1, 'revoke', 1, 'g8-revoke-ok', secondAdminAuth)).status, 201,
      'the dual-approved participant administrator can revoke');

    // Make the participant technician eligible and create one canonical visit via the HTTP handler contract.
    await db.prepare(`INSERT INTO workspace_memberships(id,workspace_id,user_id,role,created_at,updated_at)
      VALUES('g8-participant-tech',?,?, 'technician',datetime('now'),datetime('now'))`).bind(p1, G01_TEST_AUTH.technician.userId).run();
    const visitBody = { primary_workspace_id: primary, visit_id: 'g8-visit', job_id: 'g8-job', version: 1,
      technician_id: G01_TEST_AUTH.technician.userId, starts_at: '2027-01-05T02:00:00.000Z', duration_minutes: 60,
      status: 'SCHEDULED', reason: '' };
    // Re-add after revocation so the participant can create a visit, then revoke and prove read/write access is removed.
    assert.equal((await participation(primary, p1, 'add', 2, 'g8-reactivation-setup')).status, 409,
      'a revoked share requires REACTIVATE rather than ADD');
    const reactivate = (version: number, key: string) => handleCrossCompanyJobParticipation(new Request('https://local.invalid/participation', {
      method:'POST', headers:{'Content-Type':'application/json','Idempotency-Key':key,'If-Match':`"${version}"`}, body:'{}' }),
      env, primary, primary, 'g8-job', p1, 'reactivate', `req-${key}`, secondAdminAuth);
    assert.equal((await reactivate(2, 'g8-reactivate')).status, 201);
    const visitCall = (body: unknown, key: string, auth=secondAdminAuth) => handleVisits(new Request('https://local.invalid/visits', {
      method:'POST', headers:{'Content-Type':'application/json','Idempotency-Key':key}, body:JSON.stringify(body) }), env, p1, `req-${key}`, auth);
    assert.equal((await visitCall(visitBody, 'g8-visit-create')).status, 200, 'active participant can create canonical visit');
    assert.equal(await db.prepare(`SELECT count(*) FROM compliance_visit_events WHERE workspace_id=? AND visit_id='g8-visit'`)
      .bind(primary).first('count(*)'), 1, 'participant visit is stored under the canonical primary workspace');
    assert.equal((await participation(p1, p1, 'revoke', 3, 'g8-revoke-after-visit', secondAdminAuth)).status, 201);
    const listed = await handleVisits(new Request('https://local.invalid/visits'), env, p1, 'req-g8-list-after-revoke', secondAdminAuth);
    assert.deepEqual(await listed.json(), [], 'revocation removes participant visibility of prior visits');
    assert.equal((await visitCall({ ...visitBody, visit_id: 'g8-after-revoke' }, 'g8-visit-after-revoke')).status, 412,
      'revocation blocks new participant visits');
    assert.equal(await db.prepare(`SELECT count(*) FROM compliance_visit_events WHERE workspace_id=? AND visit_id IN ('g8-visit','g8-after-revoke')`)
      .bind(primary).first('count(*)'), 1, 'revocation preserves the old canonical record and creates no new record');
  } finally { await harness.close(); }
});
