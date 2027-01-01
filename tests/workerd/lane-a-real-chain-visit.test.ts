import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createLocalD1Database, type LocalD1Database } from '../../backend/db/d1.ts';
import { loadVerifiedMigrations, planLocalMigrations, runLocalMigrations } from '../../backend/db/migrate.ts';
import { installG01TestAuthFixtures, G01_TEST_AUTH } from '../support/g01SyntheticFixtures.ts';

async function applyVerifiedPrefix(db: LocalD1Database, through: string) {
  const verified = loadVerifiedMigrations();
  const split = planLocalMigrations(verified);
  const ordered = [...split.before, ...split.pair, ...split.after];
  const end = ordered.findIndex(item => item.name === through);
  assert.notEqual(end, -1, `verified migration exists: ${through}`);
  assert.equal(ordered[end].name, '0051_cross_company_participation.sql');
  for (const migration of ordered.slice(0, split.before.length)) await db.exec(migration.bytes.toString('utf8'));
  await db.exec(`BEGIN TRANSACTION;\n${split.pair[0].bytes.toString('utf8')}\n${split.pair[1].bytes.toString('utf8')}\nCOMMIT;`);
  const afterPair = ordered.slice(split.before.length + split.pair.length, end + 1);
  for (const migration of afterPair) await db.exec(migration.bytes.toString('utf8'));
  return verified;
}

async function seedPreUpgradeVisit(db: LocalD1Database) {
  await installG01TestAuthFixtures(db);
  await db.exec(`INSERT INTO workspaces(id,name,slug,created_at,updated_at)
    VALUES('participant','Synthetic Participant','participant','2026-12-31T00:00:00.000Z','2026-12-31T00:00:00.000Z');
    INSERT INTO workspace_memberships(id,workspace_id,user_id,role,created_at,updated_at) VALUES
      ('participant-office','participant','test_g01_usr_office_staff','office_staff',datetime('now'),datetime('now')),
      ('participant-tech','participant','test_g01_usr_technician','technician',datetime('now'),datetime('now'));`);
  const template = await db.prepare(`SELECT t.id AS job_type_id,p.id AS policy_id,t.brand_id
    FROM job_types t JOIN job_type_compliance_policies p ON p.job_type_id=t.id
    WHERE t.workspace_id='solarcell' LIMIT 1`).first<{job_type_id:string;policy_id:string;brand_id:string}>();
  assert.ok(template, 'full migration chain has a synthetic job type and policy');
  const fingerprint = createHash('sha256').update('synthetic-pre-0052-visit-job').digest('hex');
  await db.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint)
    VALUES('op_pre_0052_visit','solarcell',?,'CREATE','job_pre_0052_visit',0,?)`)
    .bind(G01_TEST_AUTH.ownerAdmin.userId,fingerprint).run();
  await db.prepare(`INSERT INTO compliance_jobs(id,workspace_id,job_type_id,policy_id,title,status,version,assignee_id,
    operation_id,customer_name,site_address,workflow_kind,brand_id,manual_context)
    VALUES('job_pre_0052_visit','solarcell',NULL,NULL,'Synthetic pre-upgrade visit job','DRAFT',1,NULL,
      'op_pre_0052_visit','Synthetic customer','Synthetic site','MANUAL',?,'synthetic-upgrade')`)
    .bind(template.brand_id).run();
  await db.prepare(`INSERT INTO compliance_visit_events(workspace_id,visit_id,version,job_id,technician_id,starts_at,
    duration_minutes,status,reason,actor_id,operation_key)
    VALUES('solarcell','visit_pre_0052',1,'job_pre_0052_visit',?,'2027-01-05T02:00:00.000Z',60,'CANCELLED','Legacy synthetic cancellation',?,'pre-upgrade-visit')`)
    .bind(G01_TEST_AUTH.technician.userId,G01_TEST_AUTH.ownerAdmin.userId).run();
  await db.prepare(`INSERT INTO cross_company_commands(operation_id,actor_workspace_id,actor_user_id,idempotency_key,
    primary_workspace_id,job_id,participant_workspace_id,action,expected_version,share_version,state,fingerprint,occurred_at_ms)
    VALUES('share_pre_0052','solarcell',?,'share-pre-0052','solarcell','job_pre_0052_visit','participant',
      'ADD',0,1,'ACTIVE',?,1)`)
    .bind(G01_TEST_AUTH.ownerAdmin.userId,createHash('sha256').update('synthetic-share-pre-0052').digest('hex')).run();
}

test('full verified 0001–0052 migration chain works fresh and upgrades populated synthetic visits (SQLite adapter)', async t => {
  const fresh = createLocalD1Database() as LocalD1Database;
  t.after(() => fresh.getSqliteHandle().close());
  const verified = loadVerifiedMigrations();
  assert.ok(verified.some(migration => migration.name === '0052_cross_company_visits_compliance.sql'),
    'full verified chain contains the 0052 visit migration');
  await runLocalMigrations(fresh, { disposableTest: true });
  assert.equal(await fresh.prepare("SELECT count(*) FROM sqlite_master WHERE type='table' AND name='cross_company_record_responsibilities'").first('count(*)'), 1);

  const upgraded = createLocalD1Database() as LocalD1Database;
  t.after(() => upgraded.getSqliteHandle().close());
  const before0052 = await applyVerifiedPrefix(upgraded, '0051_cross_company_participation.sql');
  assert.equal(before0052.length, verified.length, 'prefix comes from full verified migration inventory');
  await seedPreUpgradeVisit(upgraded);
  const migration0052 = verified.find(migration => migration.name === '0052_cross_company_visits_compliance.sql')!;
  await upgraded.exec(migration0052.bytes.toString('utf8'));
  assert.equal(await upgraded.prepare("SELECT count(*) FROM compliance_visit_events WHERE workspace_id='solarcell' AND visit_id='visit_pre_0052'").first('count(*)'), 1,
    'pre-existing synthetic visit survives the upgrade');
  await upgraded.prepare(`INSERT INTO cross_company_record_responsibilities(primary_workspace_id,job_id,record_kind,record_key,
    record_version,responsible_workspace_id,assigned_by_user_id,assigned_at_ms)
    VALUES('solarcell','job_pre_0052_visit','VISIT','visit_pre_0052',1,'participant',?,1)`)
    .bind(G01_TEST_AUTH.ownerAdmin.userId).run();
  assert.equal(await upgraded.prepare("SELECT count(*) FROM cross_company_record_responsibilities WHERE record_key='visit_pre_0052'").first('count(*)'), 1,
    'new 0052 attribution accepts an existing synthetic row after full-chain upgrade');
});
