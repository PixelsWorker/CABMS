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
    let db = env.DB as D1Database;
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
      slot_1_uid:'uid_pair_a',slot_1_role:'super_admin' as const,slot_2_user_id:'pair_b',
      slot_2_uid:'uid_pair_b',slot_2_role:'owner_admin' as const,workspace_scope:scope,
      permitted_action:'bootstrap_protected_admin_pair' as const,issued_at:new Date(Date.now()-1000).toISOString(),
      expires_at:new Date(Date.now()+5*60_000).toISOString(),signing_key_id:'workerd-fixture-key' };
    const signed=signProtectedAdminPairManifest(manifest,keys.privateKey);
    const enroll = () => bootstrapProtectedAdminPair(db,signed,{ 'workerd-fixture-key':keys.publicKey },
      {targetId:'workerd-disposable-target',firebaseProjectId:'cabms-test',operatorUid:'offline-owner'});
    const snapshot = async () => Promise.all([
      'users', 'user_identity_mappings', 'workspace_memberships', 'privileged_identity_approvals',
      'g01_protected_admin_pair_operations', 'g01_protected_firebase_admins',
      'g01_protected_admin_pair_completions', 'g01_environment_identity',
    ].map(async table => (await db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()).results));
    const before = await snapshot();
    await assert.rejects(db.batch([
      db.prepare(`UPDATE users SET display_name='Must roll back' WHERE id='pair_a'`),
      db.prepare(`INSERT INTO g01_protected_admin_pair_operations(
        operation_id,nonce,audit_reference,operation_kind,generation,target_database_id,firebase_project_id,
        owner_authorization_reference,slot_1_user_id,slot_1_firebase_uid,slot_2_user_id,slot_2_firebase_uid,
        workspace_scope_json,signature_algorithm,signing_key_id,signature_bytes,canonical_manifest_json,
        created_at,slot_1_role,slot_2_role
      ) VALUES(?,?,?,'BOOTSTRAP',1,?,?,?,?,?,?,?,?,'Ed25519',?,?,?,?,'super_admin','super_admin')`)
        .bind(manifest.operation_id,manifest.nonce,manifest.audit_reference,manifest.target_id,manifest.firebase_project_id,
          manifest.owner_authorization_reference,manifest.slot_1_user_id,manifest.slot_1_uid,manifest.slot_2_user_id,
          manifest.slot_2_uid,manifest.workspace_scope,signed.signing_key_id,signed.signature_bytes,
          signed.canonical_manifest_json,new Date().toISOString()),
    ]), /PROTECTED_ADMIN_PAIR_MANIFEST_ROLE_INVALID/);
    assert.deepEqual(await snapshot(), before);

    await db.prepare(`CREATE TRIGGER test_late_enrollment_failure BEFORE INSERT ON g01_environment_identity
      BEGIN SELECT CASE WHEN EXISTS (
        SELECT 1 FROM g01_protected_admin_pair_completions WHERE operation_id=NEW.operation_id
      ) THEN RAISE(ABORT,'TEST_LATE_ENROLLMENT_FAILURE') ELSE RAISE(ABORT,'TEST_ENROLLMENT_NOT_COMPLETED') END; END`).run();
    await assert.rejects(enroll(), /TEST_LATE_ENROLLMENT_FAILURE/);
    assert.deepEqual(await snapshot(), before);
    await db.prepare('DROP TRIGGER test_late_enrollment_failure').run();
    await enroll();
    assert.equal((await db.prepare(`SELECT count(*) AS n FROM user_identity_mappings WHERE provider_subject_id='legacy_uid_retained' AND firebase_project_id IS NULL`).first<{n:number}>())?.n,1);

    const slot1Token = await firebase.token('uid_pair_a','pair-a@fixture.invalid');
    const slot2Token = await firebase.token('uid_pair_b','pair-b@fixture.invalid');
    const authHeaders = (token: string) => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' });
    const verifyRoles = async (activeWorker: typeof worker) => {
      for (const [token, role] of [[slot1Token,'super_admin'],[slot2Token,'owner_admin']]) {
        const me = await activeWorker.fetch('http://localhost/api/v1/auth/me', { headers: authHeaders(token) });
        assert.equal(me.status,200);
        const profile = await me.json() as { memberships: { workspace_id: string; role: string }[] };
        assert.deepEqual(profile.memberships.map(row => [row.workspace_id,row.role]), [['solarcell',role]]);
        const denied = await activeWorker.fetch('http://localhost/api/v1/workspaces/smart_home/user-management/audit',
          { headers: authHeaders(token) });
        assert.equal(denied.status,403);
      }
    };
    await verifyRoles(worker);
    const activeState = await snapshot();
    await assert.rejects(db.prepare(`INSERT INTO privileged_identity_approvals
      (id,user_id,provider_id,provider_subject_id,workspace_id,role,granted_at,granted_by)
      VALUES('elevate-pair-b','pair_b','firebase','uid_pair_b','solarcell','super_admin','now','fixture')`).run(),
    /SUPER_ADMIN_MUST_MATCH_VERIFIED_PAIR/);
    for (const [sql, rejection] of [
      ["UPDATE workspace_memberships SET role='owner_admin' WHERE user_id='pair_a' AND workspace_id='solarcell'",
        /WORKSPACE_MEMBERSHIP_CHANGE_REQUIRES_AUDIT_EVENT/],
      ["UPDATE workspace_memberships SET membership_status='REVOKED' WHERE user_id='pair_a' AND workspace_id='solarcell'",
        /WORKSPACE_MEMBERSHIP_CHANGE_REQUIRES_AUDIT_EVENT/],
      ["UPDATE users SET disabled=1 WHERE id='pair_a'", /SOLE_SUPER_ADMIN_LOCKOUT_PREVENTED/],
      ["UPDATE privileged_identity_approvals SET revoked_at='now',revoked_by='fixture' WHERE user_id='pair_a'",
        /SOLE_SUPER_ADMIN_LOCKOUT_PREVENTED/],
    ] as const) {
      await assert.rejects(db.prepare(sql).run(), rejection);
    }
    assert.deepEqual(await snapshot(), activeState);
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
    const beforeReload = await snapshot();
    await server.update({ workers: [{ configPath: config, vars: { TEST_RUNTIME_RELOAD: '1' } }] });
    const reloadedWorker = server.getWorker('cabms-user-management-workerd-test');
    const reloadedEnv = await reloadedWorker.getEnv();
    assert.equal(reloadedEnv.TEST_RUNTIME_RELOAD, '1');
    db = reloadedEnv.DB as D1Database;
    assert.deepEqual(await snapshot(), beforeReload);
    await verifyRoles(reloadedWorker);
  } finally {
    await server.close();
    const tempRoot=fs.realpathSync(os.tmpdir());
    const realTarget=fs.realpathSync(isolation);
    const relative=path.relative(tempRoot,realTarget);
    if (!relative || path.isAbsolute(relative) || relative==='..' || relative.startsWith('..'+path.sep)) throw new Error('Unsafe Workerd test cleanup target');
    fs.rmSync(realTarget,{recursive:true,force:true});
  }
});
