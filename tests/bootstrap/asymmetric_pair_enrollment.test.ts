import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createLocalD1Database } from '../../backend/db/d1.ts';
import { loadVerifiedMigrations } from '../../backend/db/migrate.ts';
import {
  signProtectedAdminPairManifest,
  type ProtectedAdminPairManifest,
} from '../../scripts/p0/approvalManifest.ts';
import { bootstrapProtectedAdminPair } from '../../scripts/p0/protectedAdminPairEnrollment.ts';
import { approvedMembership } from '../../backend/workers/privilegedApproval.ts';

import type { Env } from '../../backend/types.ts';
import type { AuthenticationService } from '../../backend/workers/auth.ts';
import { handleWorkspaceUserManagement } from '../../backend/workers/routes/userManagement.ts';

const MIGRATIONS_DIR = path.resolve(import.meta.dirname, '../../migrations');

function makeManifest(overrides: Partial<ProtectedAdminPairManifest> = {}): ProtectedAdminPairManifest {
  const now = new Date('2026-12-21T03:00:00.000Z');
  const exp = new Date(now.getTime() + 10 * 60_000);
  return {
    operation_id: 'op_11111111-1111-4111-8111-111111111111',
    nonce: 'nonce-asym-01',
    audit_reference: 'AUDIT-P02A-01',
    operation_kind: 'BOOTSTRAP',
    generation: 1,
    target_id: 'cabms-d1-prod',
    firebase_project_id: 'cabms-prod',
    owner_authorization_reference: 'SYN-OWNER-AUTH-01',
    operator_uid: 'operator-1',
    slot_1_user_id: 'usr_syn_super_admin',
    slot_1_uid: 'syn-super-admin-uid',
    slot_1_role: 'super_admin',
    slot_2_user_id: 'usr_syn_owner_admin',
    slot_2_uid: 'syn-owner-admin-uid',
    slot_2_role: 'owner_admin',
    workspace_scope: JSON.stringify(['cctv', 'smart_home', 'solarcell']),
    permitted_action: 'bootstrap_protected_admin_pair',
    issued_at: now.toISOString(),
    expires_at: exp.toISOString(),
    signing_key_id: 'key-1',
    ...overrides,
  };
}

async function seedSyntheticUsers(db: ReturnType<typeof createLocalD1Database>) {
  await db.prepare(`INSERT INTO users(id,email,display_name,disabled,created_at,updated_at) VALUES
    ('usr_syn_super_admin','syn-super@example.invalid','Synthetic Super Admin',0,'2026-12-21T00:00:00.000Z','2026-12-21T00:00:00.000Z'),
    ('usr_syn_owner_admin','syn-owner@example.invalid','Synthetic Owner Admin',0,'2026-12-21T00:00:00.000Z','2026-12-21T00:00:00.000Z')`).run();
}

describe('P02-A Asymmetric Protected-Pair Enrollment', () => {
  it('enrolls super_admin + owner_admin atomically, blocks elevation, sole super_admin lockout (demote/revoke/disable), and asymmetric recovery', async () => {
    const db = createLocalD1Database(':memory:');
    for (const m of loadVerifiedMigrations()) await db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, m.name), 'utf8'));
    await seedSyntheticUsers(db);
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
    const signed = signProtectedAdminPairManifest(makeManifest(), privateKey);

    const res = await bootstrapProtectedAdminPair(
      db,
      signed,
      { 'key-1': publicKey },
      { targetId: 'cabms-d1-prod', firebaseProjectId: 'cabms-prod', operatorUid: 'operator-1', nowMs: Date.parse('2026-12-21T03:05:00.000Z') },
      '2026-12-21T03:05:00.000Z',
    );
    assert.deepEqual(res.workspaceScope, ['cctv', 'smart_home', 'solarcell']);

    const slot2Runtime = await db.prepare(`SELECT wm.role FROM workspace_memberships wm
      JOIN user_identity_mappings im ON im.user_id = wm.user_id
      WHERE wm.user_id = ? AND wm.workspace_id = ? AND im.provider_id = 'firebase' AND im.provider_subject_id = ? AND ${approvedMembership}`)
      .bind('usr_syn_owner_admin', 'solarcell', 'syn-owner-admin-uid').first<{ role: string }>();
    assert.equal(slot2Runtime?.role, 'owner_admin');

    const ownerAuth = {
      authenticateRequest: async () => ({
        userId: 'usr_syn_owner_admin',
        email: 'syn-owner@example.invalid',
        displayName: 'Synthetic Owner Admin',
        providerId: 'firebase',
        providerSubjectId: 'syn-owner-admin-uid',
      }),
    } as unknown as AuthenticationService;
    for (const change of [
      { operation: 'ROLE_CHANGE', next_role: 'office_staff', next_status: 'ACTIVE' },
      { operation: 'REVOKE', next_role: 'super_admin', next_status: 'REVOKED' },
    ]) {
      const request = new Request('https://cabms.invalid/api/v1/workspaces/solarcell/user-management/members/usr_syn_super_admin', {
        method: 'POST',
        body: JSON.stringify({ ...change, expected_role: 'super_admin', expected_status: 'ACTIVE' }),
      });
      const response = await handleWorkspaceUserManagement(request, { DB: db } as Env,
        ownerAuth, 'solarcell', 'membership-event', 'test-protected-membership', 'usr_syn_super_admin');
      assert.equal(response.status, 422);
      assert.equal((await response.json() as { code: string }).code, 'VALIDATION_FAILED');

      await assert.rejects(db.prepare(`INSERT INTO user_admin_membership_events
        (event_id,workspace_id,user_id,actor_user_id,operation,expected_role,next_role,expected_status,next_status,occurred_at)
        VALUES(?,'solarcell','usr_syn_super_admin','usr_syn_owner_admin',?,'super_admin',?,'ACTIVE',?,?)`)
        .bind(`protected-${change.operation}`, change.operation, change.next_role, change.next_status, '2026-12-21T03:06:00.000Z').run(),
      { message: 'USER_MEMBERSHIP_CHANGE_NOT_AUTHORIZED' });
    }
    assert.equal(await db.prepare('SELECT count(*) AS count FROM user_admin_membership_events').first('count'), 0);
    await assert.rejects(db.prepare(`DELETE FROM workspace_memberships
      WHERE workspace_id='solarcell' AND user_id='usr_syn_super_admin'`).run(),
    { message: 'WORKSPACE_MEMBERSHIP_MUST_BE_REVOKED_WITH_AUDIT' });

    // Asymmetric recovery fails closed.
    await assert.rejects(
      db.prepare(`INSERT INTO g01_protected_admin_pair_change_requests(
        request_id,generation,slot,prior_user_id,proposed_user_id,proposed_firebase_uid,firebase_project_id,
        authorized_workspace_id,requested_by,reason,status,expires_at,created_at)
        VALUES('req-asym-1',2,2,'usr_syn_owner_admin','usr_syn_super_admin','syn-uid-2','cabms-prod',
        'solarcell','usr_syn_super_admin','Asymmetric recovery test reason','PENDING','2026-12-21T04:06:00.000Z','2026-12-21T03:06:00.000Z')`).run(),
      /PAIR_CHANGE_ASYMMETRIC_RECOVERY_DISABLED/,
    );

    // Sole super_admin cannot be demoted, revoked, or disabled.
    await assert.rejects(
      db.prepare(`UPDATE workspace_memberships SET role='owner_admin' WHERE workspace_id='solarcell' AND user_id='usr_syn_super_admin'`).run(),
      /WORKSPACE_MEMBERSHIP_CHANGE_REQUIRES_AUDIT_EVENT/,
    );
    await assert.rejects(
      db.prepare(`UPDATE workspace_memberships SET membership_status='REVOKED' WHERE workspace_id='solarcell' AND user_id='usr_syn_super_admin'`).run(),
      /WORKSPACE_MEMBERSHIP_CHANGE_REQUIRES_AUDIT_EVENT/,
    );
    await assert.rejects(
      db.prepare(`UPDATE users SET disabled=1 WHERE id='usr_syn_super_admin'`).run(),
      /SOLE_SUPER_ADMIN_LOCKOUT_PREVENTED/,
    );
  });

  it('rejects reverse asymmetric (owner_admin/super_admin), two owner_admin slots, and elevation during an active generation', async () => {
    const { privateKey } = crypto.generateKeyPairSync('ed25519');
    assert.throws(
      () => signProtectedAdminPairManifest(makeManifest({ slot_1_role: 'owner_admin', slot_2_role: 'super_admin' }), privateKey),
      /only supports super_admin\/super_admin or super_admin\/owner_admin/i,
    );
    assert.throws(
      () => signProtectedAdminPairManifest(makeManifest({ slot_1_role: 'owner_admin', slot_2_role: 'owner_admin' }), privateKey),
      /only supports super_admin\/super_admin or super_admin\/owner_admin/i,
    );

    // Elevation denied DURING an otherwise valid generation (generation=1 before completion).
    const db = createLocalD1Database(':memory:');
    for (const m of loadVerifiedMigrations()) await db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, m.name), 'utf8'));
    await seedSyntheticUsers(db);
    const signed = signProtectedAdminPairManifest(makeManifest(), privateKey);
    await db.prepare(`INSERT INTO g01_protected_admin_pair_operations(
      operation_id,nonce,audit_reference,operation_kind,generation,target_database_id,firebase_project_id,authorized_workspace_id,
      authorized_by,owner_authorization_reference,slot_1_user_id,slot_1_firebase_uid,slot_1_role,slot_2_user_id,slot_2_firebase_uid,slot_2_role,
      workspace_scope_json,signature_algorithm,signing_key_id,signature_bytes,canonical_manifest_json,created_at)
      VALUES(?,?,?,'BOOTSTRAP',1,'cabms-d1-prod','cabms-prod',NULL,NULL,'SYN-OWNER-AUTH-01',
      'usr_syn_super_admin','syn-super-admin-uid','super_admin','usr_syn_owner_admin','syn-owner-admin-uid','owner_admin',
      ?,'Ed25519','key-1',?,?,'2026-12-21T03:05:00.000Z')`)
      .bind(signed.manifest.operation_id, signed.manifest.nonce, signed.manifest.audit_reference, signed.manifest.workspace_scope, signed.signature_bytes, signed.canonical_manifest_json).run();
    await db.prepare(`DELETE FROM user_identity_mappings WHERE user_id IN ('usr_syn_super_admin','usr_syn_owner_admin')`).run();
    await db.prepare(`INSERT INTO user_identity_mappings(id,user_id,provider_id,provider_subject_id,created_at,firebase_project_id) VALUES
      ('map-1','usr_syn_super_admin','firebase','syn-super-admin-uid','2026-12-21T03:05:00.000Z','cabms-prod'),
      ('map-2','usr_syn_owner_admin','firebase','syn-owner-admin-uid','2026-12-21T03:05:00.000Z','cabms-prod')`).run();
    await db.prepare(`INSERT INTO g01_protected_firebase_admins(slot,generation,operation_id,user_id,provider_id,provider_subject_id,firebase_project_id,established_at)
      VALUES(1,1,?,'usr_syn_super_admin','firebase','syn-super-admin-uid','cabms-prod','2026-12-21T03:05:00.000Z')`)
      .bind(signed.manifest.operation_id).run();
    await db.prepare(`DELETE FROM user_identity_mappings WHERE user_id IN ('usr_syn_super_admin','usr_syn_owner_admin')`).run();
    await db.prepare(`INSERT INTO user_identity_mappings(id,user_id,provider_id,provider_subject_id,created_at,firebase_project_id) VALUES
      ('map-1','usr_syn_super_admin','firebase','syn-super-admin-uid','2026-12-21T03:05:00.000Z','cabms-prod'),
      ('map-2','usr_syn_owner_admin','firebase','syn-owner-admin-uid','2026-12-21T03:05:00.000Z','cabms-prod')`).run();
    await db.prepare(`INSERT INTO g01_protected_firebase_admins(slot,generation,operation_id,user_id,provider_id,provider_subject_id,firebase_project_id,established_at)
      VALUES(2,1,?,'usr_syn_owner_admin','firebase','syn-owner-admin-uid','cabms-prod','2026-12-21T03:05:00.000Z')`)
      .bind(signed.manifest.operation_id).run();

    await assert.rejects(
      db.prepare(`INSERT INTO privileged_identity_approvals(id,user_id,provider_id,provider_subject_id,workspace_id,role,granted_at,granted_by)
        VALUES('elevate-gen1','usr_syn_owner_admin','firebase','syn-owner-admin-uid','solarcell','super_admin','2026-12-21T03:05:00.000Z','test')`).run(),
      /SUPER_ADMIN_MUST_MATCH_VERIFIED_PAIR/,
    );
  });

  it('supports migration 0044 on an already-enrolled symmetric database', async () => {
    // Genuine pre-0044 symmetric protected pair using verified migration inventory.
    const db = createLocalD1Database(':memory:');
    const verified = loadVerifiedMigrations();
    for (const m of verified.filter(x => x.name !== '0044_asymmetric_pair_bootstrap_roles.sql')) {
      await db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, m.name), 'utf8'));
    }
    await seedSyntheticUsers(db);
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
    const symManifest = makeManifest();
    delete symManifest.slot_1_role;
    delete symManifest.slot_2_role;
    const base = 'd7664143282ba7c1991de1ab861290bfb748dbed';
    const worktree = path.dirname(MIGRATIONS_DIR);
    const historicalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cabms-historical-bootstrap-'));
    try {
      for (const file of ['approvalManifest.ts', 'protectedAdminPairEnrollment.ts']) {
        const source = execFileSync('git', ['-c', `safe.directory=${worktree}`, 'show', `${base}:scripts/p0/${file}`], {
          cwd: worktree,
        });
        fs.writeFileSync(path.join(historicalDir, file), source);
      }
      const historicalManifest: typeof import('../../scripts/p0/approvalManifest.ts') =
        await import(pathToFileURL(path.join(historicalDir, 'approvalManifest.ts')).href);
      const historicalEnrollment: typeof import('../../scripts/p0/protectedAdminPairEnrollment.ts') =
        await import(pathToFileURL(path.join(historicalDir, 'protectedAdminPairEnrollment.ts')).href);
      const signed = historicalManifest.signProtectedAdminPairManifest(symManifest, privateKey);
      await historicalEnrollment.bootstrapProtectedAdminPair(db, signed, { 'key-1': publicKey }, {
        targetId: symManifest.target_id,
        firebaseProjectId: symManifest.firebase_project_id,
        operatorUid: symManifest.operator_uid,
        nowMs: Date.parse('2026-12-21T03:05:00.000Z'),
      }, '2026-12-21T03:05:00.000Z');
    } finally {
      fs.rmSync(historicalDir, { recursive: true, force: true });
    }
    assert.deepEqual(
      { ...await db.prepare('SELECT generation, operation_id FROM g01_protected_admin_pair_completions').first<{ generation: number; operation_id: string }>() },
      { generation: 1, operation_id: symManifest.operation_id },
    );
    const historicalMemberships = await db.prepare(`SELECT role, membership_status FROM workspace_memberships
      WHERE user_id IN (?,?)`).bind(symManifest.slot_1_user_id, symManifest.slot_2_user_id).all<{ role: string; membership_status: string }>();
    assert.deepEqual(historicalMemberships.results.map(row => ({ ...row })),
      Array.from({ length: 6 }, () => ({ role: 'super_admin', membership_status: 'ACTIVE' })));

    const environmentIdentity = await db.prepare('SELECT * FROM g01_environment_identity').first();
    const verifyRecoveryExecutionBlocker = async () => {
      const requestTime = '2026-12-21T03:06:00.000Z';
      await db.prepare(`INSERT INTO users(id,email,display_name,disabled,created_at,updated_at)
        VALUES('usr_syn_replacement','replacement@example.invalid','Synthetic Replacement',0,?,?)`)
        .bind(requestTime, requestTime).run();
      await db.prepare(`INSERT INTO user_identity_mappings
        (id,user_id,provider_id,provider_subject_id,created_at,firebase_project_id)
        VALUES('replacement-map','usr_syn_replacement','firebase','replacement-uid',?,?)`)
        .bind(requestTime, symManifest.firebase_project_id).run();
      await db.prepare(`INSERT INTO g01_protected_admin_pair_change_requests
        (request_id,generation,slot,prior_user_id,proposed_user_id,proposed_firebase_uid,firebase_project_id,
         authorized_workspace_id,requested_by,reason,status,expires_at,created_at)
        VALUES('sym-recovery',2,2,?,'usr_syn_replacement','replacement-uid',?,'solarcell',?,
          'Synthetic replacement verification','PENDING','2026-12-21T04:00:00.000Z',?)`)
        .bind(symManifest.slot_2_user_id, symManifest.firebase_project_id, symManifest.slot_1_user_id, requestTime).run();
      for (const user of [symManifest.slot_1_user_id, symManifest.slot_2_user_id]) {
        await db.prepare(`INSERT INTO g01_protected_admin_pair_change_approvals
          (request_id,approver_user_id,approved_at) VALUES('sym-recovery',?,?)`).bind(user, requestTime).run();
      }
      await db.prepare(`UPDATE g01_protected_admin_pair_change_requests SET status='APPROVED',decided_at=?
        WHERE request_id='sym-recovery'`).bind(requestTime).run();
      assert.equal(await db.prepare(`SELECT status FROM g01_protected_admin_pair_change_requests
        WHERE request_id='sym-recovery'`).first('status'), 'APPROVED');

      await db.prepare(`INSERT INTO users(id,email,display_name,disabled,created_at,updated_at)
        VALUES('usr_syn_executor','executor@example.invalid','Synthetic Executor',0,?,?)`)
        .bind(requestTime, requestTime).run();
      await db.prepare(`INSERT INTO user_identity_mappings
        (id,user_id,provider_id,provider_subject_id,created_at,firebase_project_id)
        VALUES('executor-map','usr_syn_executor','firebase','executor-uid',?,?)`)
        .bind(requestTime, symManifest.firebase_project_id).run();
      await db.prepare(`INSERT INTO workspace_memberships
        (id,workspace_id,user_id,role,created_at,updated_at,membership_status)
        VALUES('executor-mem','solarcell','usr_syn_executor','owner_admin',?,?,'ACTIVE')`)
        .bind(requestTime, requestTime).run();
      await db.prepare(`INSERT INTO privileged_identity_approvals
        (id,user_id,provider_id,provider_subject_id,workspace_id,role,granted_at,granted_by)
        VALUES('executor-approval','usr_syn_executor','firebase','executor-uid','solarcell','owner_admin',?,'test')`)
        .bind(requestTime).run();

      const replacement = {
        ...symManifest, operation_id: 'op-symmetric-recovery', nonce: 'nonce-symmetric-recovery',
        audit_reference: 'sym-recovery', operation_kind: 'REPLACE', generation: 2,
        operator_uid: 'executor-uid', slot_2_user_id: 'usr_syn_replacement', slot_2_uid: 'replacement-uid',
      };
      const canonical = JSON.stringify(replacement);
      const signature = crypto.sign(null, Buffer.from(canonical), privateKey).toString('base64');
      await assert.rejects(db.prepare(`INSERT INTO g01_protected_admin_pair_operations
        (operation_id,nonce,audit_reference,operation_kind,generation,target_database_id,firebase_project_id,
         authorized_workspace_id,authorized_by,owner_authorization_reference,slot_1_user_id,slot_1_firebase_uid,
         slot_2_user_id,slot_2_firebase_uid,workspace_scope_json,signature_algorithm,signing_key_id,
         signature_bytes,canonical_manifest_json,created_at)
        VALUES(?,?,?,'REPLACE',2,?,?,'solarcell','usr_syn_executor',?,?,?,?,?,?,'Ed25519',?,?,?,?)`)
        .bind(replacement.operation_id, replacement.nonce, replacement.audit_reference, replacement.target_id,
          replacement.firebase_project_id, replacement.owner_authorization_reference, replacement.slot_1_user_id,
          replacement.slot_1_uid, replacement.slot_2_user_id, replacement.slot_2_uid, replacement.workspace_scope,
          replacement.signing_key_id, signature, canonical, requestTime).run(),
      { message: 'PROTECTED_ADMIN_PAIR_OPERATION_INVALID' });
      assert.equal(await db.prepare('SELECT max(generation) AS generation FROM g01_protected_admin_pair_completions')
        .first('generation'), 1);
      assert.deepEqual(await db.prepare('SELECT * FROM g01_environment_identity').first(), environmentIdentity);
    };

    await db.exec('SAVEPOINT baseline_recovery');
    try {
      await verifyRecoveryExecutionBlocker();
    } finally {
      await db.exec('ROLLBACK TO baseline_recovery; RELEASE baseline_recovery');
    }

    // Apply 0044 AFTERWARDS on the already-enrolled symmetric database.
    const mig44 = verified.find(x => x.name === '0044_asymmetric_pair_bootstrap_roles.sql')!;
    await db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, mig44.name), 'utf8'));

    const row = await db.prepare('SELECT slot_1_role, slot_2_role FROM g01_protected_admin_pair_operations WHERE operation_id=?')
      .bind(symManifest.operation_id).first<{ slot_1_role: string; slot_2_role: string }>();
    assert.equal(row?.slot_1_role, 'super_admin');
    assert.equal(row?.slot_2_role, 'super_admin');

    await verifyRecoveryExecutionBlocker();
  });

  for (const unavailable of ['disabled', 'revoked approval'] as const) {
    it(`protects the sole effective Super Admin when the other identity is unavailable (${unavailable})`, async () => {
      const db = createLocalD1Database(':memory:');
      for (const { name } of loadVerifiedMigrations()) {
        await db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, name), 'utf8'));
      }
      await seedSyntheticUsers(db);
      const manifest = makeManifest({ slot_2_role: 'super_admin' });
      const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
      const now = '2026-12-21T03:05:00.000Z';
      await bootstrapProtectedAdminPair(db, signProtectedAdminPairManifest(manifest, privateKey), {
        'key-1': publicKey,
      }, {
        targetId: manifest.target_id, firebaseProjectId: manifest.firebase_project_id,
        operatorUid: manifest.operator_uid, nowMs: Date.parse(now),
      }, now);
      const effective = async () => (await db.prepare(`SELECT wm.user_id FROM workspace_memberships wm
        JOIN users u ON u.id=wm.user_id AND u.disabled=0
        JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
        WHERE wm.workspace_id='solarcell' AND wm.role='super_admin' AND ${approvedMembership}
        ORDER BY wm.user_id`).all<{ user_id: string }>()).results.map(row => row.user_id);
      const disable = (user: string) => db.prepare('UPDATE users SET disabled=1 WHERE id=?').bind(user).run();
      const revokeApproval = (user: string) => db.prepare(`UPDATE privileged_identity_approvals
        SET revoked_at=?,revoked_by='test' WHERE user_id=? AND workspace_id='solarcell' AND role='super_admin'`)
        .bind(now, user).run();
      assert.deepEqual(await effective(), [manifest.slot_2_user_id, manifest.slot_1_user_id]);
      if (unavailable === 'disabled') {
        // Model a database arriving with a disabled peer. The current audited workflow
        // intentionally refuses to disable protected identities.
        const guard = await db.prepare(`SELECT sql FROM sqlite_schema
          WHERE name='user_disabled_update_audit_guard'`).first<{ sql: string }>();
        assert.ok(guard);
        await db.exec('DROP TRIGGER user_disabled_update_audit_guard');
        await disable(manifest.slot_2_user_id);
        await db.exec(guard.sql);
      } else {
        await revokeApproval(manifest.slot_2_user_id);
      }
      assert.deepEqual(await effective(), [manifest.slot_1_user_id]);
      await assert.rejects(revokeApproval(manifest.slot_1_user_id), { message: 'SOLE_SUPER_ADMIN_LOCKOUT_PREVENTED' });
      assert.deepEqual(await effective(), [manifest.slot_1_user_id]);
    });
  }

  it('binds stored roles to the canonical manifest and rolls back rejected inserts', async () => {
    const db = createLocalD1Database(':memory:');
    for (const migration of loadVerifiedMigrations()) await db.exec(new TextDecoder().decode(migration.bytes));
    await seedSyntheticUsers(db);
    const { privateKey } = crypto.generateKeyPairSync('ed25519');
    const signed = signProtectedAdminPairManifest(makeManifest(), privateKey);
    const { manifest } = signed;
    const snapshot = async () => Promise.all([
      'users', 'user_identity_mappings', 'workspace_memberships', 'privileged_identity_approvals',
      'g01_protected_admin_pair_operations', 'g01_protected_firebase_admins',
      'g01_protected_admin_pair_completions', 'g01_environment_identity',
    ].map(async table => (await db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()).results));
    const before = await snapshot();
    const insert = (canonical: string, slot2: string) => db.prepare(`INSERT INTO g01_protected_admin_pair_operations(
      operation_id,nonce,audit_reference,operation_kind,generation,target_database_id,firebase_project_id,
      owner_authorization_reference,slot_1_user_id,slot_1_firebase_uid,slot_2_user_id,slot_2_firebase_uid,
      workspace_scope_json,signature_algorithm,signing_key_id,signature_bytes,canonical_manifest_json,
      created_at,slot_1_role,slot_2_role
    ) VALUES(?,?,?,'BOOTSTRAP',1,?,?,?,?,?,?,?,?,'Ed25519',?,?,?,?,'super_admin',?)`)
      .bind(manifest.operation_id, manifest.nonce, manifest.audit_reference, manifest.target_id,
        manifest.firebase_project_id, manifest.owner_authorization_reference, manifest.slot_1_user_id,
        manifest.slot_1_uid, manifest.slot_2_user_id, manifest.slot_2_uid, manifest.workspace_scope,
        signed.signing_key_id, signed.signature_bytes, canonical, '2026-12-21T03:05:00.000Z', slot2);

    const withRoles = (roles: object) => JSON.stringify({ ...manifest, ...roles });
    const cases = [
      ['signed Owner Admin stored as Super Admin', signed.canonical_manifest_json, 'super_admin'],
      ['canonical Super Admin stored as Owner Admin', withRoles({ slot_2_role: 'super_admin' }), 'owner_admin'],
      ['canonical slot 1 differs', withRoles({ slot_1_role: 'owner_admin' }), 'owner_admin'],
      ['omitted slot defaults to Super Admin', withRoles({ slot_2_role: undefined }), 'owner_admin'],
      ['explicit null', withRoles({ slot_2_role: null }), 'owner_admin'],
      ['invalid role', withRoles({ slot_2_role: 'technician' }), 'owner_admin'],
      ['non-string role', withRoles({ slot_2_role: ['owner_admin'] }), 'owner_admin'],
      ['conflicting duplicate role', `{"slot_2_role":"owner_admin",${withRoles({ slot_2_role: 'super_admin' }).slice(1)}`, 'owner_admin'],
    ];
    for (const [label, canonical, stored] of cases) {
      await assert.rejects(db.batch([
        db.prepare(`UPDATE users SET display_name='Must roll back' WHERE id=?`).bind(manifest.slot_1_user_id),
        insert(canonical, stored),
      ]), { message: 'PROTECTED_ADMIN_PAIR_MANIFEST_ROLE_INVALID' }, label);
      assert.deepEqual(await snapshot(), before, label);
    }
  });

  it('rejects conflicting active approvals at pair completion', async () => {
    const db = createLocalD1Database(':memory:');
    for (const { name } of loadVerifiedMigrations()) {
      await db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, name), 'utf8'));
    }
    await seedSyntheticUsers(db);
    await db.exec(`CREATE TEMP TRIGGER inject_conflicting_approval AFTER INSERT ON privileged_identity_approvals
      WHEN NEW.role = 'super_admin' AND NEW.workspace_id = 'solarcell'
      BEGIN
        INSERT INTO privileged_identity_approvals (
          id, user_id, provider_id, provider_subject_id, workspace_id, role, granted_at, granted_by
        ) VALUES ('test-conflict', NEW.user_id, NEW.provider_id, NEW.provider_subject_id,
          NEW.workspace_id, 'owner_admin', NEW.granted_at, 'test');
      END`);
    const manifest = makeManifest();
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
    const signed = signProtectedAdminPairManifest(manifest, privateKey);
    await assert.rejects(bootstrapProtectedAdminPair(db, signed, { 'key-1': publicKey }, {
      targetId: manifest.target_id,
      firebaseProjectId: manifest.firebase_project_id,
      operatorUid: manifest.operator_uid,
      nowMs: Date.parse('2026-12-21T03:05:00.000Z'),
    }, '2026-12-21T03:05:00.000Z'), { message: 'PROTECTED_ADMIN_PAIR_COMPLETION_INVALID' });
  });

  it('rolls back all enrollment writes on an injected late failure', async () => {
    const db = createLocalD1Database(':memory:');
    for (const { name } of loadVerifiedMigrations()) {
      await db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, name), 'utf8'));
    }
    await seedSyntheticUsers(db);
    const tables = [
      'users', 'user_identity_mappings', 'workspace_memberships', 'privileged_identity_approvals',
      'g01_protected_admin_pair_operations', 'g01_protected_firebase_admins',
      'g01_protected_admin_pair_completions', 'g01_environment_identity',
    ];
    const snapshot = async () => Promise.all(tables.map(async table =>
      (await db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()).results));
    const before = await snapshot();
    await db.exec(`CREATE TEMP TRIGGER inject_enrollment_failure BEFORE INSERT ON g01_environment_identity
      BEGIN
        SELECT CASE WHEN EXISTS (
          SELECT 1 FROM g01_protected_admin_pair_completions WHERE operation_id = NEW.operation_id
        ) THEN RAISE(ABORT, 'TEST_LATE_ENROLLMENT_FAILURE')
        ELSE RAISE(ABORT, 'TEST_ENROLLMENT_NOT_COMPLETED') END;
      END`);
    const manifest = makeManifest();
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
    const signed = signProtectedAdminPairManifest(manifest, privateKey);
    await assert.rejects(bootstrapProtectedAdminPair(db, signed, { 'key-1': publicKey }, {
      targetId: manifest.target_id,
      firebaseProjectId: manifest.firebase_project_id,
      operatorUid: manifest.operator_uid,
      nowMs: Date.parse('2026-12-21T03:05:00.000Z'),
    }, '2026-12-21T03:05:00.000Z'), { message: 'TEST_LATE_ENROLLMENT_FAILURE' });
    assert.deepEqual(await snapshot(), before);
  });
});
