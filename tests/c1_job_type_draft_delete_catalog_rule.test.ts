import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLocalD1Database, type LocalD1Database } from '../backend/db/d1.ts';
import { runLocalMigrations } from '../backend/db/migrate.ts';
import { createWorker } from '../backend/index.ts';
import { createAuthenticationService } from '../backend/workers/auth.ts';
import { createFirebaseFixture } from './support/firebaseTokens.ts';
import { G01_TEST_AUTH, installG01TestAuthFixtures } from './support/g01SyntheticFixtures.ts';

test('deleting a draft job type with a catalog policy rule succeeds without leaving policy rows', async t => {
  const db = createLocalD1Database() as LocalD1Database;
  t.after(() => db.getSqliteHandle().close());
  await runLocalMigrations(db, { disposableTest: true });
  await installG01TestAuthFixtures(db);

  const fixture = await createFirebaseFixture();
  const worker = createWorker(createAuthenticationService(fixture.transport));
  const env = { DB: db, ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test' };
  const token = await fixture.token(G01_TEST_AUTH.ownerAdmin.uid, G01_TEST_AUTH.ownerAdmin.email);
  const base = 'http://localhost/api/v1/workspaces/solarcell';
  const call = (path: string, method = 'GET', body?: unknown) => worker.fetch(new Request(`${base}/${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), env);

  const createdForm = await call('form-definitions', 'POST', {
    title: 'Disposable job type deletion form',
    code: 'JOB-DELETE-REGRESSION',
    description: 'Disposable test fixture.',
    category: 'Safety',
    brand_id: 'solarcell',
    schema: { sections: [{ title: 'Checks', fields: [{ key: 'result', label: 'Result', type: 'TEXT', required: true }] }] },
  });
  assert.equal(createdForm.status, 201, await createdForm.clone().text());
  const form = await createdForm.json() as { id: string; revision_id: string };
  const detailResponse = await call(`form-definitions/${form.id}`);
  const detail = await detailResponse.json() as { revisions: Array<{ id: string; updated_at: string }> };
  const revision = detail.revisions.find(item => item.id === form.revision_id);
  assert.ok(revision);
  assert.equal((await call(`form-definitions/${form.id}/revisions/${revision.id}/review`, 'POST', { expected_updated_at: revision.updated_at })).status, 200);
  assert.equal((await call(`form-definitions/${form.id}/revisions/${revision.id}/approve`, 'POST')).status, 200);

  const createdJobType = await call('job-types', 'POST', {
    name: 'Disposable deletion candidate',
    brandId: 'solarcell',
    formRules: [{ form_revision_id: revision.id, required: false }],
  });
  assert.equal(createdJobType.status, 201, await createdJobType.clone().text());
  const jobType = await createdJobType.json() as { id: string; policyId: string };
  assert.equal(await db.prepare('SELECT count(*) AS n FROM policy_catalog_form_rules WHERE policy_version_id=?').bind(jobType.policyId).first('n'), 1);

  await db.prepare(`CREATE TRIGGER synthetic_abort_job_type_delete BEFORE DELETE ON job_types WHEN OLD.id = '${jobType.id}' BEGIN SELECT RAISE(ABORT, 'synthetic deletion abort'); END`).run();
  const rejectedDeletion = await call(`job-types/${jobType.id}`, 'DELETE');
  assert.equal(rejectedDeletion.status, 400, await rejectedDeletion.clone().text());
  assert.equal(await db.prepare('SELECT count(*) AS n FROM job_types WHERE id=?').bind(jobType.id).first('n'), 1);
  assert.equal(await db.prepare('SELECT count(*) AS n FROM policy_catalog_form_rules WHERE policy_version_id=?').bind(jobType.policyId).first('n'), 1, 'dependent rules must roll back when the parent delete fails');
  await db.prepare('DROP TRIGGER synthetic_abort_job_type_delete').run();

  const deletion = await call(`job-types/${jobType.id}`, 'DELETE');
  assert.equal(deletion.status, 200, await deletion.clone().text());
  assert.equal(await db.prepare('SELECT count(*) AS n FROM job_types WHERE id=?').bind(jobType.id).first('n'), 0);
  assert.equal(await db.prepare('SELECT count(*) AS n FROM job_type_compliance_policies WHERE job_type_id=?').bind(jobType.id).first('n'), 0);
  assert.equal(await db.prepare('SELECT count(*) AS n FROM policy_catalog_form_rules WHERE policy_version_id=?').bind(jobType.policyId).first('n'), 0);
  assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, []);
});
