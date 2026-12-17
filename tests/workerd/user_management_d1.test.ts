import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { loadVerifiedMigrations } from '../../backend/db/migrate.ts';
import type { D1Database } from '../../backend/db/d1.ts';
import { signProtectedAdminPairManifest } from '../../scripts/p0/approvalManifest.ts';
import { bootstrapProtectedAdminPair } from '../../scripts/p0/protectedAdminPairEnrollment.ts';
import { createFirebaseFixture } from '../support/firebaseTokens.ts';

const require = createRequire(import.meta.url);
const { createTestHarness } = require('wrangler');

test('Workerd and Miniflare D1 enforce signed pair bootstrap and workspace enrollment/audit routes', { timeout: 90_000 }, async () => {
  const isolation = fs.mkdtempSync(path.join(os.tmpdir(), 'cabms-user-management-workerd-'));
  const migrationsDir = path.join(isolation, 'migrations');
  fs.mkdirSync(migrationsDir);
  for (const migration of loadVerifiedMigrations()) fs.writeFileSync(path.join(migrationsDir, migration.name), migration.bytes);
  const firebase = await createFirebaseFixture();
  const config = path.join(isolation, 'wrangler.json');
  fs.writeFileSync(config, JSON.stringify({
    name: 'cabms-user-management-workerd-test', main: path.resolve('tests/support/userManagementWorker.ts'),
    compatibility_date: '2026-10-28', compatibility_flags: ['nodejs_compat'],
    d1_databases: [{ binding: 'DB', database_name: 'cabms-user-management-workerd-test', database_id: crypto.randomUUID(), migrations_dir: migrationsDir }],
    vars: { ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test', TEST_PUBLIC_JWKS: JSON.stringify(firebase.jwks()) },
  }));
  const server = createTestHarness({ workers: [{ configPath: config }] });
  try {
    await server.listen();
    const worker = server.getWorker('cabms-user-management-workerd-test');
    await worker.applyD1Migrations('DB');
    const env = await worker.getEnv();
    const db = env.DB as D1Database;
    await db.batch([
      db.prepare(`INSERT INTO users(id,email,display_name,created_at,updated_at,disabled) VALUES
        ('pair_a','pair-a@fixture.invalid','Pair A','now','now',0),('pair_b','pair-b@fixture.invalid','Pair B','now','now',0),
        ('owner','owner@fixture.invalid','Owner','now','now',0)`),
      db.prepare(`INSERT INTO user_identity_mappings(id,user_id,provider_id,provider_subject_id,created_at) VALUES
        ('legacy_pair_a','pair_a','firebase','legacy_uid_retained','now')`),
    ]);
    await db.prepare(`INSERT INTO workspace_memberships(id,workspace_id,user_id,role,created_at,updated_at,membership_status)
      VALUES('owner_mem','solarcell','owner','owner_admin','now','now','ACTIVE')`).run();
    await db.prepare(`INSERT INTO user_identity_mappings(id,user_id,provider_id,provider_subject_id,created_at,firebase_project_id)
      VALUES('owner_map','owner','firebase','uid_owner','now','cabms-test')`).run();
    await db.prepare(`INSERT INTO privileged_identity_approvals(id,user_id,provider_id,provider_subject_id,workspace_id,role,granted_at,granted_by)
      VALUES('owner_approval','owner','firebase','uid_owner','solarcell','owner_admin','now','fixture')`).run();
    const keys = crypto.generateKeyPairSync('ed25519');
    const scope = '["solarcell"]';
    const manifest = { operation_id:'workerd_pair_op',nonce:'workerd_pair_nonce',audit_reference:'workerd_pair_audit',
      operation_kind:'BOOTSTRAP' as const,generation:1 as const,target_id:'workerd-disposable-target',firebase_project_id:'cabms-test',
      owner_authorization_reference:'owner-approved-workerd-fixture',operator_uid:'offline-owner',slot_1_user_id:'pair_a',
      slot_1_uid:'uid_pair_a',slot_2_user_id:'pair_b',slot_2_uid:'uid_pair_b',workspace_scope:scope,
      permitted_action:'bootstrap_protected_admin_pair' as const,issued_at:new Date(Date.now()-1000).toISOString(),
      expires_at:new Date(Date.now()+5*60_000).toISOString(),signing_key_id:'workerd-fixture-key' };
    const signed=signProtectedAdminPairManifest(manifest,keys.privateKey);
    await bootstrapProtectedAdminPair(db,signed,{ 'workerd-fixture-key':keys.publicKey },
      {targetId:'workerd-disposable-target',firebaseProjectId:'cabms-test',operatorUid:'offline-owner'});
    assert.equal((await db.prepare(`SELECT count(*) AS n FROM user_identity_mappings WHERE provider_subject_id='legacy_uid_retained' AND firebase_project_id IS NULL`).first<{n:number}>())?.n,1);

    const requesterToken=await firebase.token('uid_requester','new-person@fixture.invalid');
    const request=await worker.fetch('http://localhost/api/v1/access-requests',{method:'POST',headers:{Authorization:`Bearer ${requesterToken}`,'Content-Type':'application/json'},
      body:JSON.stringify({workspace_id:'solarcell',requested_role:'office_staff'})});
    assert.equal(request.status,202,await request.text());
    const pendingIdentity=await worker.fetch('http://localhost/api/v1/auth/me',{headers:{Authorization:`Bearer ${requesterToken}`}});
    assert.equal(pendingIdentity.status,401,'a pending requester receives no authenticated CABMS profile');
    const pendingWorkspace=await worker.fetch('http://localhost/api/v1/workspaces/solarcell/settings',{headers:{Authorization:`Bearer ${requesterToken}`}});
    assert.equal(pendingWorkspace.status,401,'a pending requester cannot read workspace data before approval');
    const pending=await db.prepare(`SELECT request_id FROM user_enrollment_requests WHERE provider_subject_id='uid_requester'`).first<{request_id:string}>();
    assert.ok(pending?.request_id);
    assert.equal((await db.prepare(`SELECT count(*) AS n FROM user_management_audit_events WHERE event_type='ACCESS_REQUESTED'`).first<{n:number}>())?.n,1);
    assert.equal((await db.prepare(`SELECT count(*) AS n FROM users WHERE lower(email)='new-person@fixture.invalid'`).first<{n:number}>())?.n,0);

    const ownerToken=await firebase.token('uid_owner','owner@fixture.invalid');
    const review=await worker.fetch(`http://localhost/api/v1/workspaces/solarcell/user-management/requests/${pending!.request_id}`,
      {method:'POST',headers:{Authorization:`Bearer ${ownerToken}`,'Content-Type':'application/json'},body:JSON.stringify({decision:'approve',role:'office_staff'})});
    assert.equal(review.status,200,await review.text());
    const approvedIdentity=await worker.fetch('http://localhost/api/v1/auth/me',{headers:{Authorization:`Bearer ${requesterToken}`}});
    assert.equal(approvedIdentity.status,200,'approved enrollment creates the scoped CABMS identity');
    assert.equal((await db.prepare(`SELECT count(*) AS n FROM user_management_audit_events WHERE event_type='ACCESS_APPROVED'`).first<{n:number}>())?.n,1);
    const unscoped=await worker.fetch(`http://localhost/api/v1/workspaces/smart_home/user-management/requests/${pending!.request_id}`,
      {method:'POST',headers:{Authorization:`Bearer ${ownerToken}`,'Content-Type':'application/json'},body:JSON.stringify({decision:'reject'})});
    assert.equal(unscoped.status,403);
    const events=await worker.fetch('http://localhost/api/v1/workspaces/solarcell/user-management/audit',{headers:{Authorization:`Bearer ${ownerToken}`}});
    assert.equal(events.status,200);
    assert.ok((await events.json() as {events:unknown[]}).events.length>=2);
  } finally {
    await server.close();
    const tempRoot=fs.realpathSync(os.tmpdir());
    const realTarget=fs.realpathSync(isolation);
    const relative=path.relative(tempRoot,realTarget);
    if (!relative || path.isAbsolute(relative) || relative==='..' || relative.startsWith('..'+path.sep)) throw new Error('Unsafe Workerd test cleanup target');
    fs.rmSync(realTarget,{recursive:true,force:true});
  }
});
