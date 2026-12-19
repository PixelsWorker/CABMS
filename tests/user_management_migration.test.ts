import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createLocalD1Database } from '../backend/db/d1.ts';
import { runLocalMigrations } from '../backend/db/migrate.ts';

test('0037 installs pair, pending-enrollment, status and immutable audit schema on disposable D1', async () => {
  const db = createLocalD1Database() as ReturnType<typeof createLocalD1Database> & { getSqliteHandle(): { close(): void } };
  try {
    await runLocalMigrations(db, { disposableTest: true });
    const tables = await db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all<{name:string}>();
    const names = new Set(tables.results.map(row => row.name));
    for (const name of ['g01_environment_identity','g01_protected_admin_pair_operations','g01_protected_firebase_admins',
      'g01_protected_admin_pair_completions','user_enrollment_requests','user_management_audit_events']) assert.ok(names.has(name), name);
    const members = await db.prepare('PRAGMA table_info(workspace_memberships)').all<{name:string}>();
    assert.ok(members.results.some(column => column.name === 'membership_status'));
    assert.equal((await db.prepare('SELECT count(*) AS n FROM users').first<{n:number}>())?.n, 5);
    assert.equal((await db.prepare('SELECT count(*) AS n FROM user_enrollment_requests').first<{n:number}>())?.n, 0);
    assert.equal((await db.prepare('SELECT count(*) AS n FROM g01_protected_firebase_admins').first<{n:number}>())?.n, 0);
    await db.batch([
      db.prepare(`INSERT INTO users(id,email,display_name,created_at,updated_at,disabled) VALUES
        ('um_owner','um-owner@example.invalid','Owner','now','now',0),
        ('um_target','um-target@example.invalid','Target','now','now',0)`),
      db.prepare(`INSERT INTO user_identity_mappings(id,user_id,provider_id,provider_subject_id,created_at) VALUES
        ('um_map_owner','um_owner','firebase','um_uid_owner','now'),
        ('um_map_target','um_target','firebase','um_uid_target','now')`),
      db.prepare(`INSERT INTO workspace_memberships(id,workspace_id,user_id,role,created_at,updated_at,membership_status)
        VALUES('um_mem_owner','solarcell','um_owner','owner_admin','now','now','ACTIVE'),
          ('um_mem_target','solarcell','um_target','office_staff','now','now','ACTIVE')`),
      db.prepare(`INSERT INTO privileged_identity_approvals(id,user_id,provider_id,provider_subject_id,workspace_id,role,granted_at,granted_by)
        VALUES('um_approval_owner','um_owner','firebase','um_uid_owner','solarcell','owner_admin','now','fixture')`),
    ]);
    await assert.rejects(db.prepare(`INSERT INTO user_admin_membership_events(event_id,workspace_id,user_id,actor_user_id,operation,
      expected_role,next_role,expected_status,next_status,occurred_at) VALUES
      ('um_promote','solarcell','um_target','um_owner','ROLE_CHANGE','office_staff','owner_admin','ACTIVE','ACTIVE','now')`).run(),
      /USER_MEMBERSHIP_CHANGE_NOT_AUTHORIZED/);
    await assert.rejects(db.prepare(`UPDATE workspace_memberships SET membership_status='SUSPENDED' WHERE id='um_mem_target'`).run(),
      /WORKSPACE_MEMBERSHIP_CHANGE_REQUIRES_AUDIT_EVENT/);
  } finally {
    db.getSqliteHandle().close();
  }
});

test('pair completion rejects missing protected identities on a fresh disposable D1', async () => {
  const db = createLocalD1Database() as ReturnType<typeof createLocalD1Database> & { getSqliteHandle(): { close(): void } };
  try {
    await runLocalMigrations(db, { disposableTest: true });
    await db.batch([
      db.prepare(`INSERT INTO users(id,email,display_name,created_at,updated_at,disabled) VALUES
        ('incomplete_a','incomplete-a@example.invalid','A','now','now',0),('incomplete_b','incomplete-b@example.invalid','B','now','now',0)`),
    ]);
    const scope='["solarcell"]';
    const manifest=JSON.stringify({operation_id:'incomplete_op',nonce:'incomplete_nonce',audit_reference:'incomplete_owner_proof',
      permitted_action:'bootstrap_protected_admin_pair',generation:1,target_id:'isolated',firebase_project_id:'cabms-test',
      owner_authorization_reference:'incomplete_owner_proof',operator_uid:'offline-owner',slot_1_uid:'incomplete_uid_a',
      slot_1_user_id:'incomplete_a',slot_2_user_id:'incomplete_b',slot_2_uid:'incomplete_uid_b',workspace_scope:scope});
    await db.prepare(`INSERT INTO g01_protected_admin_pair_operations(operation_id,nonce,audit_reference,operation_kind,generation,
      target_database_id,firebase_project_id,owner_authorization_reference,slot_1_user_id,slot_1_firebase_uid,slot_2_user_id,
      slot_2_firebase_uid,workspace_scope_json,signature_algorithm,signing_key_id,signature_bytes,canonical_manifest_json,created_at)
      VALUES('incomplete_op','incomplete_nonce','incomplete_owner_proof','BOOTSTRAP',1,'isolated','cabms-test','incomplete_owner_proof',
      'incomplete_a','incomplete_uid_a','incomplete_b','incomplete_uid_b',?,'Ed25519','fixture-key','fixture-signature',?,'now')`)
      .bind(scope,manifest).run();
    await assert.rejects(db.prepare(`INSERT INTO g01_protected_admin_pair_completions(generation,operation_id,target_database_id,
      firebase_project_id,workspace_scope_json,completed_by,owner_authorization_reference,completed_at)
      VALUES(1,'incomplete_op','isolated','cabms-test',?,NULL,'incomplete_owner_proof','now')`).bind(scope).run(),
      /PROTECTED_ADMIN_PAIR_COMPLETION_INVALID/);
    assert.equal((await db.prepare(`SELECT count(*) AS n FROM g01_protected_admin_pair_completions`).first<{n:number}>())?.n,0);
  } finally { db.getSqliteHandle().close(); }
});

test('pair completion rejects disabled identities, missing scoped membership/approval and out-of-scope memberships', async () => {
  for (const scenario of ['disabled','missing-membership','missing-approval','extra-membership'] as const) {
    const db = createLocalD1Database() as ReturnType<typeof createLocalD1Database> & { getSqliteHandle(): { close(): void } };
    try {
      await runLocalMigrations(db,{disposableTest:true});
      await db.batch([
        db.prepare(`INSERT INTO users(id,email,display_name,created_at,updated_at,disabled) VALUES
          ('pair_case_a','case-a@example.invalid','A','now','now',0),('pair_case_b','case-b@example.invalid','B','now','now',${scenario==='disabled'?1:0})`),
      ]);
      const scope='["solarcell"]';
      const manifest=JSON.stringify({operation_id:`op_${scenario}`,nonce:`nonce_${scenario}`,audit_reference:`audit_${scenario}`,
        permitted_action:'bootstrap_protected_admin_pair',generation:1,target_id:'isolated',firebase_project_id:'cabms-test',
        owner_authorization_reference:`owner_${scenario}`,operator_uid:'offline-owner',slot_1_user_id:'pair_case_a',slot_1_uid:'uid_case_a',
        slot_2_user_id:'pair_case_b',slot_2_uid:'uid_case_b',workspace_scope:scope});
      const operationInsert = db.prepare(`INSERT INTO g01_protected_admin_pair_operations(operation_id,nonce,audit_reference,operation_kind,generation,
        target_database_id,firebase_project_id,owner_authorization_reference,slot_1_user_id,slot_1_firebase_uid,slot_2_user_id,
        slot_2_firebase_uid,workspace_scope_json,signature_algorithm,signing_key_id,signature_bytes,canonical_manifest_json,created_at)
        VALUES(?,?,?,'BOOTSTRAP',1,'isolated','cabms-test',?,'pair_case_a','uid_case_a','pair_case_b','uid_case_b',?,
        'Ed25519','fixture-key','synthetic-sql-guard-only',?,'now')`)
        .bind(`op_${scenario}`,`nonce_${scenario}`,`audit_${scenario}`,`owner_${scenario}`,scope,manifest);
      if (scenario==='disabled') {
        await assert.rejects(operationInsert.run(),/PROTECTED_ADMIN_PAIR_OPERATION_INVALID/);
        assert.equal((await db.prepare(`SELECT count(*) AS n FROM g01_protected_admin_pair_operations`).first<{n:number}>())?.n,0);
        continue;
      }
      await operationInsert.run();
      await db.batch([
        db.prepare(`INSERT INTO user_identity_mappings(id,user_id,provider_id,provider_subject_id,created_at,firebase_project_id) VALUES
          ('map_case_a','pair_case_a','firebase','uid_case_a','now','cabms-test'),
          ('map_case_b','pair_case_b','firebase','uid_case_b','now','cabms-test')`),
        db.prepare(`INSERT INTO g01_protected_firebase_admins(slot,generation,operation_id,user_id,provider_id,provider_subject_id,firebase_project_id,established_at) VALUES
          (1,1,?,'pair_case_a','firebase','uid_case_a','cabms-test','now'),
          (2,1,?,'pair_case_b','firebase','uid_case_b','cabms-test','now')`).bind(`op_${scenario}`,`op_${scenario}`),
      ]);
      await db.prepare(`INSERT INTO workspace_memberships(id,workspace_id,user_id,role,created_at,updated_at,membership_status) VALUES
        ('mem_case_a','solarcell','pair_case_a','super_admin','now','now','ACTIVE')`).run();
      if (scenario!=='missing-membership') await db.prepare(`INSERT INTO workspace_memberships(id,workspace_id,user_id,role,created_at,updated_at,membership_status)
        VALUES('mem_case_b','solarcell','pair_case_b','super_admin','now','now','ACTIVE')`).run();
      if (scenario==='extra-membership') await db.prepare(`INSERT INTO workspace_memberships(id,workspace_id,user_id,role,created_at,updated_at,membership_status)
        VALUES('mem_case_extra','smart_home','pair_case_a','office_staff','now','now','ACTIVE')`).run();
      await db.prepare(`INSERT INTO privileged_identity_approvals(id,user_id,provider_id,provider_subject_id,workspace_id,role,granted_at,granted_by) VALUES
        ('approval_case_a','pair_case_a','firebase','uid_case_a','solarcell','super_admin','now','fixture')`).run();
      if (scenario!=='missing-approval') await db.prepare(`INSERT INTO privileged_identity_approvals(id,user_id,provider_id,provider_subject_id,workspace_id,role,granted_at,granted_by)
        VALUES('approval_case_b','pair_case_b','firebase','uid_case_b','solarcell','super_admin','now','fixture')`).run();
      await assert.rejects(db.prepare(`INSERT INTO g01_protected_admin_pair_completions(generation,operation_id,target_database_id,firebase_project_id,
        workspace_scope_json,completed_by,owner_authorization_reference,completed_at) VALUES(1,?,'isolated','cabms-test',?,NULL,?,'now')`)
        .bind(`op_${scenario}`,scope,`owner_${scenario}`).run(),/PROTECTED_ADMIN_PAIR_COMPLETION_INVALID/,scenario);
      assert.equal((await db.prepare(`SELECT count(*) AS n FROM g01_protected_admin_pair_completions`).first<{n:number}>())?.n,0,scenario);
    } finally { db.getSqliteHandle().close(); }
  }
});
