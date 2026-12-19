import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { loadVerifiedMigrations } from '../../backend/db/migrate.ts';
import type { D1Database } from '../../backend/db/d1.ts';
import { createFirebaseFixture } from '../support/firebaseTokens.ts';
import { G01_TEST_AUTH, installG01TestAuthFixtures } from '../support/g01SyntheticFixtures.ts';

const { createTestHarness } = createRequire(import.meta.url)('wrangler');

test('registered synthetic preview route works with disposable Workerd D1 and local R2', { timeout: 90000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cabms-synthetic-preview-workerd-'));
  const migrationsDir = join(dir, 'migrations'); mkdirSync(migrationsDir);
  for (const migration of loadVerifiedMigrations()) writeFileSync(join(migrationsDir, migration.name), migration.bytes);
  const fixture = await createFirebaseFixture();
  const workerName = `synthetic-preview-${randomUUID()}`;
  const configPath = join(dir, 'wrangler.json');
  writeFileSync(configPath, JSON.stringify({
    name: workerName, main: resolve('tests/support/worker.ts'), compatibility_date: '2026-10-28', compatibility_flags: ['nodejs_compat'],
    d1_databases: [{ binding: 'DB', database_name: workerName, database_id: workerName, migrations_dir: migrationsDir }],
    r2_buckets: [{ binding: 'PRIVATE_EVIDENCE', bucket_name: workerName }],
    vars: { ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', FIREBASE_PROJECT_ID: 'cabms-test',
      TEST_PUBLIC_JWKS: JSON.stringify(fixture.jwks()), TEST_RUN_ID: randomUUID(), TEST_SETUP_SECRET: randomUUID() },
  }));
  const harness = createTestHarness({ workers: [{ configPath }] });
  try {
    await harness.listen();
    const worker = harness.getWorker(workerName);
    await worker.applyD1Migrations('DB');
    const env = await worker.getEnv();
    const db: D1Database = env.DB;
    await installG01TestAuthFixtures(db);
    const adminToken = `Bearer ${await fixture.token(G01_TEST_AUTH.ownerAdmin.uid, G01_TEST_AUTH.ownerAdmin.email)}`;
    const staffToken = `Bearer ${await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email)}`;

    const seed = [
      "INSERT INTO document_type_catalog(id,workspace_id,code,title,status,created_at,updated_at,created_by) VALUES('doc-cotc-workerd','solarcell','COTC','Synthetic CoTC','DRAFT','2026','2026',?)",
      "UPDATE document_type_catalog SET status='REVIEW' WHERE id='doc-cotc-workerd'",
      "UPDATE document_type_catalog SET status='PUBLISHED',approved_by=?,approved_at='2026' WHERE id='doc-cotc-workerd'",
      "INSERT INTO document_templates(id,workspace_id,code,name,template_type,status,created_at,updated_at,created_by) VALUES('template-cotc-workerd','solarcell','COTC-WORKERD','Synthetic CoTC','COMPLIANCE_DISCLAIMER','ACTIVE','2026','2026',?)",
      "INSERT INTO template_revisions(id,template_id,version,status,content,created_at,updated_at,created_by) VALUES('revision-cotc-workerd','template-cotc-workerd','v1','DRAFT','SYNTHETIC WORKERD PREVIEW','2026','2026',?)",
      "INSERT INTO form_definitions(id,workspace_id,brand_id,code,title,created_at,updated_at,created_by) VALUES('form-preview-workerd','solarcell','solarcell','PREVIEW-WORKERD','Synthetic preview form','2026','2026',?)",
      "INSERT INTO form_revisions(id,workspace_id,form_definition_id,version,status,created_at,updated_at,created_by) VALUES('form-revision-preview-workerd','solarcell','form-preview-workerd','v1','DRAFT','2026','2026',?)",
      "UPDATE form_revisions SET status='REVIEW' WHERE id='form-revision-preview-workerd'",
      "UPDATE form_revisions SET status='PUBLISHED',approved_by=?,approved_at='2026' WHERE id='form-revision-preview-workerd'",
      "UPDATE form_definitions SET status='ACTIVE',published_revision_id='form-revision-preview-workerd' WHERE id='form-preview-workerd'",
      "INSERT INTO template_revision_output(revision_id,workspace_id,brand_id,category,document_type_id,linked_form_revision_id) VALUES('revision-cotc-workerd','solarcell','solarcell','Compliance','doc-cotc-workerd','form-revision-preview-workerd')",
      "UPDATE template_revisions SET status='REVIEW' WHERE id='revision-cotc-workerd'",
      "UPDATE template_revisions SET status='PUBLISHED',approved_by=?,approved_at='2026' WHERE id='revision-cotc-workerd'",
      "UPDATE document_templates SET current_revision_id='revision-cotc-workerd' WHERE id='template-cotc-workerd'",
    ];
    for (const [index, sql] of seed.entries()) {
      const params = [0, 2, 3, 4, 5, 6, 8, 12].includes(index) ? [G01_TEST_AUTH.ownerAdmin.userId] : [];
      try { await db.prepare(sql).bind(...params).run(); }
      catch (error) { throw new Error(`document fixture statement ${index + 1} failed`, { cause: error }); }
    }

    const call = (path: string, token: string, method = 'GET', payload?: unknown) => worker.fetch(`http://localhost${path}`, {
      method, headers: { Authorization: token, ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
    // The test exercises the registered document route and D1/R2 contract. Seed
    // an already completed, signed job directly in this disposable D1 fixture,
    // bypassing the unrelated compliance-job command workflow.
    await db.exec(`DROP TRIGGER compliance_create_job; DROP TRIGGER compliance_snapshot;
      DROP TRIGGER compliance_update_job; DROP TRIGGER compliance_job_receipt;
      DROP TRIGGER compliance_jobs_no_replace;
      DROP TRIGGER compliance_job_site_snapshot_create;
      DROP TRIGGER compliance_requirement_guard; DROP TRIGGER compliance_answer_guard;
      DROP TRIGGER compliance_answers_actor;
      DROP TRIGGER compliance_signoff_guard; DROP TRIGGER compliance_signoffs_actor;`);
    const jobId = 'job-synthetic-preview-workerd';
    const complianceSeed = [
      db.prepare("INSERT INTO compliance_operations VALUES('op-create-preview-workerd','solarcell',?,'CREATE',?,0,?)").bind(G01_TEST_AUTH.ownerAdmin.userId, jobId, 'a'.repeat(64)),
      db.prepare("INSERT INTO compliance_jobs(id,workspace_id,job_type_id,policy_id,title,status,operation_id,brand_id) VALUES(?,'solarcell','jt-solar-service','pol-solar-service-v1','Synthetic preview fixture','COMPLETED','op-create-preview-workerd','solarcell')").bind(jobId),
      db.prepare("INSERT INTO compliance_operations VALUES('op-add-preview-workerd','solarcell',?,'ADD',?,1,?)").bind(G01_TEST_AUTH.ownerAdmin.userId, jobId, 'b'.repeat(64)),
      db.prepare("INSERT INTO compliance_requirements VALUES('solarcell',?,'preview-occurrence','form-revision-preview-workerd','ADDITIONAL',0,'Preview fixture','op-add-preview-workerd')").bind(jobId),
      db.prepare("INSERT INTO compliance_operations VALUES('op-save-preview-workerd','solarcell',?,'SAVE',?,1,?)").bind(G01_TEST_AUTH.ownerAdmin.userId, jobId, 'c'.repeat(64)),
      db.prepare("INSERT INTO compliance_answers VALUES('solarcell',?,'preview-occurrence',1,'{}','op-save-preview-workerd')").bind(jobId),
      db.prepare("INSERT INTO compliance_operations VALUES('op-sign-preview-workerd','solarcell',?,'SIGN',?,1,?)").bind(G01_TEST_AUTH.ownerAdmin.userId, jobId, 'd'.repeat(64)),
      (() => {
        const snapshot = { answer_version: 1, answers: {}, form_revision_id: 'form-revision-preview-workerd', job_id: jobId,
          occurrence_key: 'preview-occurrence', schema_version: 1, signed_at: '2026-12-17T00:00:00.000Z',
          signer: G01_TEST_AUTH.ownerAdmin.userId, workspace_id: 'solarcell' };
        const canonical = JSON.stringify(Object.fromEntries(Object.entries(snapshot).sort(([a], [b]) => a.localeCompare(b))));
        const digest = createHash('sha256').update(canonical).digest('hex');
        return db.prepare("INSERT INTO compliance_signoffs VALUES('solarcell',?,'preview-occurrence',1,?,?,?)")
          .bind(jobId, JSON.stringify(snapshot), digest, 'op-sign-preview-workerd');
      })(),
      db.prepare("INSERT INTO compliance_operations VALUES('op-complete-preview-workerd','solarcell',?,'COMPLETE',?,1,?)").bind(G01_TEST_AUTH.ownerAdmin.userId, jobId, 'f'.repeat(64)),
      db.prepare("UPDATE compliance_jobs SET status='COMPLETED',version=2,operation_id='op-complete-preview-workerd' WHERE id=?").bind(jobId),
    ];
    for (const [index, statement] of complianceSeed.entries()) {
      try { await statement.run(); }
      catch (error) { throw new Error(`compliance fixture statement ${index + 1} failed`, { cause: error }); }
    }

    const root = '/api/v1/workspaces/solarcell/documents/previews';
    const optionsResponse = await call(`${root}/options`, adminToken);
    assert.equal(optionsResponse.status, 200, await optionsResponse.clone().text());
    const options = await optionsResponse.json() as { workspace_id: string; status: string };
    assert.equal(options.workspace_id, 'solarcell');
    assert.equal(options.status, 'SYNTHETIC_PREVIEW_MODE');
    const body = { job_id: jobId, occurrence_key: 'preview-occurrence', answer_version: 1,
      template_revision_id: 'revision-cotc-workerd', idempotency_key: 'workerd-preview-key-0001' };
    assert.equal((await call(`${root}/options`, staffToken)).status, 403);
    const createdResponse = await call(root, adminToken, 'POST', body);
    assert.equal(createdResponse.status, 201, await createdResponse.clone().text());
    const created = await createdResponse.json() as { receipt_id: string; content_sha256: string; status: string; content_path: string };
    assert.equal(created.status, 'PREVIEW_ONLY');
    const replay = await call(root, adminToken, 'POST', body);
    assert.equal((await replay.json() as { receipt_id: string }).receipt_id, created.receipt_id);
    const retrieved = await call(created.content_path, adminToken);
    assert.equal(retrieved.status, 200, await retrieved.clone().text());
    assert.equal(retrieved.headers.get('X-Preview-SHA256'), created.content_sha256);
    const bytes = new Uint8Array(await retrieved.arrayBuffer());
    assert.equal(Buffer.from(bytes.subarray(0, 8)).toString(), '%PDF-1.7');
    const stored = await env.PRIVATE_EVIDENCE!.get(`private/synthetic-document-previews/${created.receipt_id}.pdf`);
    assert.ok(stored, 'preview bytes are held by the disposable local R2-compatible binding');
    assert.deepEqual(new Uint8Array(await stored.arrayBuffer()), bytes);
    assert.equal(await db.prepare('SELECT count(*) AS n FROM synthetic_document_preview_receipts').first('n'), 1);
  } finally {
    await harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
