import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import type { D1Database } from '../../backend/db/d1.ts';
import { loadVerifiedMigrations } from '../../backend/db/migrate.ts';
import { lookupSigningSession } from '../../backend/workers/routes/complianceSigningSessions.ts';
import { G01_TEST_AUTH, installG01TestAuthFixtures } from '../support/g01SyntheticFixtures.ts';

const { createTestHarness } = createRequire(import.meta.url)('wrangler');

test('G8.05/06/09 migration preserves authentic pre-0052 primary signing sessions and history on disposable Workerd/D1', { timeout: 90_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cabms-g8-legacy-signing-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const migrationsDir = join(dir, 'migrations'); mkdirSync(migrationsDir);
  const migrations = loadVerifiedMigrations();
  const before0052 = migrations.filter(migration => Number(migration.name.slice(0, 4)) <= 51);
  const migration0052 = migrations.find(migration => migration.name === '0052_cross_company_visits_compliance.sql');
  assert.ok(migration0052);
  for (const migration of before0052) writeFileSync(join(migrationsDir, migration.name), migration.bytes);
  const fixture = await import('../support/firebaseTokens.ts').then(m => m.createFirebaseFixture());
  const name = `g8-legacy-${randomUUID()}`, secret = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '');
  const config = join(dir, 'wrangler.json');
  writeFileSync(config, JSON.stringify({ name, main: resolve('tests/support/worker.ts'), compatibility_date: '2026-10-28',
    compatibility_flags: ['nodejs_compat'], d1_databases: [{ binding: 'DB', database_name: 'g8-legacy-disposable', database_id: randomUUID(), migrations_dir: migrationsDir }],
    vars: { ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test', TEST_PUBLIC_JWKS: JSON.stringify(fixture.jwks()), TEST_RUN_ID: randomUUID(), TEST_SETUP_SECRET: randomUUID() } }));
  const harness = createTestHarness({ workers: [{ configPath: config }] });
  try {
    await harness.listen();
    const worker = harness.getWorker(name); await worker.applyD1Migrations('DB');
    const db: D1Database = (await worker.getEnv()).DB;
    await installG01TestAuthFixtures(db);
    const primary = 'solarcell', admin = G01_TEST_AUTH.superAdmin;
    const template = await db.prepare(`SELECT t.id AS job_type_id,p.id AS policy_id,t.brand_id FROM job_types t
      JOIN job_type_compliance_policies p ON p.job_type_id=t.id AND p.id=t.current_policy_version_id
      WHERE t.workspace_id=? AND t.status='ACTIVE' AND p.status='PUBLISHED'
        AND NOT EXISTS(SELECT 1 FROM job_type_required_forms l WHERE l.policy_version_id=p.id AND l.required=1) LIMIT 1`)
      .bind(primary).first<{job_type_id:string;policy_id:string;brand_id:string}>();
    assert.ok(template);
    const operationHash = createHash('sha256').update('g8-legacy-create').digest('hex');
    await db.prepare(`INSERT INTO form_definitions(id,workspace_id,brand_id,code,title,status,created_at,updated_at,created_by)
      VALUES('g8-legacy-form',?,?, 'G8-LEGACY','Legacy signing fixture','DRAFT','2026-12-31','2026-12-31',?)`)
      .bind(primary, template.brand_id, admin.userId).run();
    await db.prepare(`INSERT INTO form_revisions(id,workspace_id,form_definition_id,version,status,created_at,updated_at,created_by)
      VALUES('g8-legacy-rev',?,'g8-legacy-form','v1','DRAFT','2026-12-31','2026-12-31',?)`).bind(primary,admin.userId).run();
    await db.prepare("UPDATE form_revisions SET status='REVIEW' WHERE id='g8-legacy-rev'").run();
    await db.prepare("UPDATE form_revisions SET status='PUBLISHED',approved_by=?,approved_at='2026-12-31' WHERE id='g8-legacy-rev'").bind(admin.userId).run();
    await db.prepare("UPDATE form_definitions SET status='ACTIVE',published_revision_id='g8-legacy-rev' WHERE id='g8-legacy-form'").run();
    await db.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint)
      VALUES('g8-legacy-create',?,?,'CREATE','g8-legacy-job',0,?)`).bind(primary,admin.userId,operationHash).run();
    await db.prepare(`INSERT INTO compliance_jobs(id,workspace_id,job_type_id,policy_id,title,status,version,assignee_id,
      operation_id,customer_name,site_address,workflow_kind,brand_id) VALUES('g8-legacy-job',?,?,?,'Legacy fixture','OPEN',1,NULL,
      'g8-legacy-create','Synthetic customer','Synthetic site','TYPED',?)`)
      .bind(primary,template.job_type_id,template.policy_id,template.brand_id).run();
    const addHash = createHash('sha256').update('g8-legacy-add').digest('hex');
    await db.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint)
      VALUES('g8-legacy-add',?,?,'ADD','g8-legacy-job',1,?)`).bind(primary,admin.userId,addHash).run();
    await db.prepare(`INSERT INTO compliance_requirements(workspace_id,job_id,occurrence_key,revision_id,origin,required,reason,operation_id)
      VALUES(?,'g8-legacy-job','g8:primary',?,'ADDITIONAL',1,'pre-0052 legacy session','g8-legacy-add')`)
      .bind(primary,'g8-legacy-rev').run();
    await db.prepare(`INSERT INTO compliance_signer_grants(workspace_id,revision_id,user_id) VALUES(?,?,?)`)
      .bind(primary,'g8-legacy-rev',admin.userId).run();
    await db.prepare(`INSERT INTO compliance_signer_grant_events(event_id,workspace_id,revision_id,target_user_id,actor_user_id,event_type,occurred_at)
      VALUES('g8-legacy-grant',?,?,?,?,'GRANTED','2026-12-31T00:00:00.000Z')`)
      .bind(primary,'g8-legacy-rev',admin.userId,admin.userId).run();

    const now = Date.now(), secretHash = createHash('sha256').update(secret).digest('hex');
    const idempotencyHash = createHash('sha256').update('g8-legacy-idempotency').digest('hex');
    const issue = await db.prepare(`INSERT INTO compliance_signing_sessions
      (session_id_hash,workspace_id,job_id,actor_id,idempotency_key_hash,firebase_auth_time,issued_at_ms,expires_at_ms,created_request_id)
      VALUES(?,?,?,?,?,?,?,?,?)`).bind(secretHash,primary,'g8-legacy-job',admin.userId,idempotencyHash,Math.floor(now/1000),now,now+1_800_000,'g8-legacy-issued').run();
    assert.equal(issue.meta.changes,2,'baseline schema accepted a normal primary signer session and wrote its issuance audit event');
    const originalEvent = await db.prepare("SELECT event_type,occurred_at_ms,request_id FROM compliance_signing_session_events WHERE session_id_hash=?")
      .bind(secretHash).first<{event_type:string;occurred_at_ms:number;request_id:string}>();
    assert.deepEqual(originalEvent,{event_type:'ISSUED',occurred_at_ms:now,request_id:'g8-legacy-issued'});

    // A pre-migration session with a real SIGN operation/signoff/use proves
    // that the migration preserves consumed-session history as well as issuance.
    const signedAt = now + 1;
    const answersJson = JSON.stringify({ result: 'PASS' });
    await db.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint)
      VALUES('g8-legacy-save',?,?,'SAVE','g8-legacy-job',1,?)`).bind(primary,admin.userId,createHash('sha256').update('g8-legacy-save').digest('hex')).run();
    await db.prepare(`INSERT INTO compliance_answers(workspace_id,job_id,occurrence_key,version,answers_json,operation_id)
      VALUES(?,'g8-legacy-job','g8:primary',1,?,'g8-legacy-save')`).bind(primary,answersJson).run();
    const signedSnapshot = JSON.stringify({ schema_version: 1, job_id: 'g8-legacy-job', occurrence_key: 'g8:primary', answer_version: 1, answers: JSON.parse(answersJson) });
    const signedDigest = createHash('sha256').update(signedSnapshot).digest('hex');
    await db.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint)
      VALUES('g8-legacy-sign',?,?,'SIGN','g8-legacy-job',1,?)`).bind(primary,admin.userId,createHash('sha256').update('g8-legacy-sign').digest('hex')).run();
    await db.prepare(`INSERT INTO compliance_signoffs(workspace_id,job_id,occurrence_key,answer_version,snapshot_json,digest,operation_id)
      VALUES(?,'g8-legacy-job','g8:primary',1,?,?,'g8-legacy-sign')`).bind(primary,signedSnapshot,signedDigest).run();
    const originalSignoff = await db.prepare(`SELECT workspace_id,job_id,occurrence_key,answer_version,snapshot_json,digest,operation_id
      FROM compliance_signoffs WHERE operation_id='g8-legacy-sign'`).first<Record<string,unknown>>();
    assert.deepEqual(originalSignoff,{workspace_id:primary,job_id:'g8-legacy-job',occurrence_key:'g8:primary',answer_version:1,
      snapshot_json:signedSnapshot,digest:signedDigest,operation_id:'g8-legacy-sign'});
    await db.prepare(`INSERT INTO compliance_signing_session_uses
      (operation_id,session_id_hash,workspace_id,job_id,actor_id,occurrence_key,answer_version,used_at_ms)
      VALUES('g8-legacy-sign',?,?, 'g8-legacy-job',?,'g8:primary',1,?)`).bind(secretHash,primary,admin.userId,signedAt).run();
    const originalUse = await db.prepare(`SELECT operation_id,session_id_hash,workspace_id,job_id,actor_id,occurrence_key,answer_version,used_at_ms
      FROM compliance_signing_session_uses WHERE session_id_hash=?`).bind(secretHash).first<Record<string,unknown>>();
    assert.deepEqual(originalUse,{operation_id:'g8-legacy-sign',session_id_hash:secretHash,workspace_id:primary,job_id:'g8-legacy-job',
      actor_id:admin.userId,occurrence_key:'g8:primary',answer_version:1,used_at_ms:signedAt});

    // Keep a second, unused pre-migration session for an actual authorized
    // HTTP sign after 0052. The historical consumed session above remains an
    // independent migration-preservation fixture.
    const httpSecret = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '');
    const httpHash = createHash('sha256').update(httpSecret).digest('hex');
    const httpIssue = await db.prepare(`INSERT INTO compliance_signing_sessions
      (session_id_hash,workspace_id,job_id,actor_id,idempotency_key_hash,firebase_auth_time,issued_at_ms,expires_at_ms,created_request_id)
      VALUES(?,?,?,?,?,?,?,?,?)`).bind(httpHash,primary,'g8-legacy-job',admin.userId,
      createHash('sha256').update('g8-legacy-http-session').digest('hex'),Math.floor(now/1000),now,now+1_800_000,'g8-legacy-http-issued').run();
    assert.equal(httpIssue.meta.changes,2,'baseline schema accepts a second unconsumed primary signer session');

    // Fail after 0052's DDL has run. D1 must roll the migration back entirely;
    // then the unchanged, verified migration can be applied successfully.
    writeFileSync(join(migrationsDir,migration0052.name),Buffer.concat([migration0052.bytes,Buffer.from('\nCREATE TABLE g8_intentional_failure (id);\nCREATE TABLE g8_intentional_failure (id);\n')]));
    await assert.rejects(() => worker.applyD1Migrations('DB'), /already exists|duplicate/i,
      'a late migration error is surfaced rather than leaving a partial upgrade');
    const failedColumns = await db.prepare("PRAGMA table_info('compliance_signing_sessions')").all<{name:string}>();
    assert.ok(!failedColumns.results?.some(column => column.name === 'responsible_workspace_id'),
      'failed migration rolled back its earlier ALTER TABLE statements');
    assert.equal(await db.prepare("SELECT count(*) FROM sqlite_master WHERE type='table' AND name='cross_company_record_responsibilities'").first('count(*)'),0,
      'failed migration rolled back newly created tables');
    assert.deepEqual(await db.prepare(`SELECT workspace_id,job_id,occurrence_key,answer_version,snapshot_json,digest,operation_id
      FROM compliance_signoffs WHERE operation_id='g8-legacy-sign'`).first(),originalSignoff,
      'late migration failure leaves the pre-existing signed record unchanged');
    assert.deepEqual(await db.prepare(`SELECT operation_id,session_id_hash,workspace_id,job_id,actor_id,occurrence_key,answer_version,used_at_ms
      FROM compliance_signing_session_uses WHERE session_id_hash=?`).bind(secretHash).first(),originalUse,
      'late migration failure leaves the consumed session use unchanged');

    writeFileSync(join(migrationsDir,migration0052.name),migration0052.bytes);
    await worker.applyD1Migrations('DB');
    const upgraded = await db.prepare(`SELECT workspace_id,job_id,actor_id,session_id_hash,issued_at_ms,expires_at_ms,
      responsible_workspace_id,share_version,assignment_id FROM compliance_signing_sessions WHERE session_id_hash=?`)
      .bind(secretHash).first<Record<string,unknown>>();
    assert.deepEqual(upgraded,{workspace_id:primary,job_id:'g8-legacy-job',actor_id:admin.userId,session_id_hash:secretHash,
      issued_at_ms:now,expires_at_ms:now+1_800_000,responsible_workspace_id:primary,share_version:0,assignment_id:null},
      'migration deterministically attributes a pre-existing primary session without changing identity or time');
    assert.deepEqual(await db.prepare("SELECT event_type,occurred_at_ms,request_id FROM compliance_signing_session_events WHERE session_id_hash=?")
      .bind(secretHash).first(),originalEvent,'migration preserves the historical issuance event byte-for-byte at the row level');
    assert.deepEqual(await db.prepare(`SELECT workspace_id,job_id,occurrence_key,answer_version,snapshot_json,digest,operation_id
      FROM compliance_signoffs WHERE operation_id='g8-legacy-sign'`).first(),originalSignoff,
      'migration preserves the pre-existing signed record and snapshot byte-for-byte at the row level');
    assert.deepEqual(await db.prepare(`SELECT operation_id,session_id_hash,workspace_id,job_id,actor_id,occurrence_key,answer_version,used_at_ms
      FROM compliance_signing_session_uses WHERE session_id_hash=?`).bind(secretHash).first(),originalUse,
      'migration preserves the consumed-session use history byte-for-byte at the row level');
    const legacyLookup = await lookupSigningSession({ DB: db } as any, secret, primary, 'g8-legacy-job', admin.userId, now + 1);
    assert.equal(legacyLookup?.responsible_workspace_id,primary,'a pre-0052 session remains usable only in its primary business after upgrade');
    assert.equal(await lookupSigningSession({ DB: db } as any, secret, primary, 'g8-legacy-job', admin.userId, now + 1, 'smart_home'),null,
      'the primary legacy session is not reinterpreted as a participant session');
    await assert.rejects(() => db.prepare('UPDATE compliance_signing_sessions SET responsible_workspace_id=? WHERE session_id_hash=?')
      .bind('smart_home',secretHash).run(),/SIGNING_SESSION_IMMUTABLE/,'post-migration guard prevents changing a legacy session into a participant session');
    assert.equal(await db.prepare('SELECT responsible_workspace_id FROM compliance_signing_sessions WHERE session_id_hash=?')
      .bind(secretHash).first('responsible_workspace_id'),primary,'rejected rewrite does not alter historical attribution');

    const postSecret = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '');
    const postHash = createHash('sha256').update(postSecret).digest('hex');
    const postNow = now + 10;
    const postIssue = await db.prepare(`INSERT INTO compliance_signing_sessions
      (session_id_hash,workspace_id,job_id,actor_id,idempotency_key_hash,firebase_auth_time,issued_at_ms,expires_at_ms,
       created_request_id,share_version,responsible_workspace_id,assignment_id)
      VALUES(?,?,?,?,?,?,?,?,?,0,?,NULL)`).bind(postHash,primary,'g8-legacy-job',admin.userId,
      createHash('sha256').update('g8-post-primary').digest('hex'),Math.floor(postNow/1000),postNow,postNow+1_800_000,'g8-post-issued',primary).run();
    assert.equal(postIssue.meta.changes,2,'post-migration primary session issuance still passes the guarded primary path and audit trigger');
    assert.deepEqual(await db.prepare(`SELECT responsible_workspace_id,share_version,assignment_id
      FROM compliance_signing_sessions WHERE session_id_hash=?`).bind(postHash).first(),
      {responsible_workspace_id:primary,share_version:0,assignment_id:null});
    assert.equal((await lookupSigningSession({ DB: db } as any, postSecret, primary, 'g8-legacy-job', admin.userId, postNow+1))
      ?.responsible_workspace_id,primary,'post-migration primary session remains usable in the primary business');
    const postAnswers = JSON.stringify({ result: 'PASS', migrated: true });
    await db.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint)
      VALUES('g8-post-save',?,?,'SAVE','g8-legacy-job',1,?)`).bind(primary,admin.userId,createHash('sha256').update('g8-post-save').digest('hex')).run();
    await db.prepare(`INSERT INTO compliance_answers(workspace_id,job_id,occurrence_key,version,answers_json,operation_id)
      VALUES(?,'g8-legacy-job','g8:primary',2,?,'g8-post-save')`).bind(primary,postAnswers).run();
    const postSnapshot = JSON.stringify({ schema_version: 1, job_id: 'g8-legacy-job', occurrence_key: 'g8:primary', answer_version: 2, answers: JSON.parse(postAnswers) });
    await db.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint)
      VALUES('g8-post-sign',?,?,'SIGN','g8-legacy-job',1,?)`).bind(primary,admin.userId,createHash('sha256').update('g8-post-sign').digest('hex')).run();
    await db.prepare(`INSERT INTO compliance_signoffs(workspace_id,job_id,occurrence_key,answer_version,snapshot_json,digest,operation_id)
      VALUES(?,'g8-legacy-job','g8:primary',2,?,?,'g8-post-sign')`).bind(primary,postSnapshot,createHash('sha256').update(postSnapshot).digest('hex')).run();
    const postUse = await db.prepare(`INSERT INTO compliance_signing_session_uses
      (operation_id,session_id_hash,workspace_id,job_id,actor_id,occurrence_key,answer_version,used_at_ms)
      VALUES('g8-post-sign',?,?, 'g8-legacy-job',?,'g8:primary',2,?)`).bind(postHash,primary,admin.userId,postNow+2).run();
    assert.equal(postUse.meta.changes,1,'post-migration primary signing completes through the real D1 signoff/use guards');
    assert.deepEqual(await db.prepare(`SELECT session_id_hash,workspace_id,job_id,actor_id,occurrence_key,answer_version,used_at_ms
      FROM compliance_signing_session_uses WHERE operation_id='g8-post-sign'`).first(),
      {session_id_hash:postHash,workspace_id:primary,job_id:'g8-legacy-job',actor_id:admin.userId,
        occurrence_key:'g8:primary',answer_version:2,used_at_ms:postNow+2});

    // Exercise the real Worker authorization and signing route with the
    // unconsumed pre-migration session, rather than only writing D1 rows.
    const httpAnswers = JSON.stringify({});
    await db.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint)
      VALUES('g8-http-save',?,?,'SAVE','g8-legacy-job',1,?)`).bind(primary,admin.userId,
      createHash('sha256').update('g8-http-save').digest('hex')).run();
    await db.prepare(`INSERT INTO compliance_answers(workspace_id,job_id,occurrence_key,version,answers_json,operation_id)
      VALUES(?,'g8-legacy-job','g8:primary',3,?,'g8-http-save')`).bind(primary,httpAnswers).run();
    const legacyAuthTime = Math.floor(now / 1000);
    const bearer = await fixture.token(admin.uid, admin.email, { auth_time: legacyAuthTime, iat: legacyAuthTime });
    const httpResponse = await worker.fetch('http://localhost/api/v1/workspaces/solarcell/compliance-jobs/g8-legacy-job/forms/g8%3Aprimary/sign', {
      method: 'POST', headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json',
        'Idempotency-Key': 'g8-legacy-http-sign', 'X-CABMS-Signing-Session': httpSecret },
      body: JSON.stringify({ expected_job_version: 1, answer_version: 3, intent_version: 'cabms-form-attestation-v1', evidence_by_field: {} }),
    });
    assert.equal(httpResponse.status,200,`authorized HTTP sign with pre-migration session: ${await httpResponse.clone().text()}`);
    const httpReceipt = await httpResponse.json() as {operation_id:string;digest:string;occurrence_key:string};
    assert.equal(httpReceipt.occurrence_key,'g8:primary');
    const httpSignoff = await db.prepare(`SELECT snapshot_json,digest,operation_id FROM compliance_signoffs
      WHERE workspace_id=? AND job_id='g8-legacy-job' AND occurrence_key='g8:primary' AND answer_version=3`)
      .bind(primary).first<{snapshot_json:string;digest:string;operation_id:string}>();
    assert.ok(httpSignoff,'HTTP route persisted a signoff under the migrated schema');
    assert.equal(httpSignoff.operation_id,httpReceipt.operation_id);
    assert.equal(httpSignoff.digest,httpReceipt.digest);
    assert.deepEqual(JSON.parse(httpSignoff.snapshot_json).answers,{});
    assert.deepEqual(await db.prepare(`SELECT session_id_hash,workspace_id,job_id,actor_id,occurrence_key,answer_version
      FROM compliance_signing_session_uses WHERE operation_id=?`).bind(httpReceipt.operation_id).first(),
      {session_id_hash:httpHash,workspace_id:primary,job_id:'g8-legacy-job',actor_id:admin.userId,occurrence_key:'g8:primary',answer_version:3},
      'HTTP sign consumed the migrated pre-0052 session in its original primary scope');
    await assert.rejects(() => db.prepare('DELETE FROM compliance_signing_sessions WHERE session_id_hash=?').bind(secretHash).run(),
      /SIGNING_SESSION_HISTORY_IMMUTABLE/,'existing session history remains undeletable after upgrade');
  } finally { await harness.close(); }
});
