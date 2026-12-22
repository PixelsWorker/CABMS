import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { loadVerifiedMigrations } from '../../backend/db/migrate.ts';
import type { D1Database } from '../../backend/db/d1.ts';
import { G01_TEST_AUTH, installG01TestAuthFixtures } from '../support/g01SyntheticFixtures.ts';
import { createFirebaseFixture } from '../support/firebaseTokens.ts';

const { createTestHarness } = createRequire(import.meta.url)('wrangler');
const root = path.resolve('');

test('grant revocation between sign precheck and guarded D1 batch prevents signoff', { timeout: 120_000 }, async t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'cabms-g4-grant-race-'));
  const migrationsDir = path.join(directory, 'migrations');
  mkdirSync(migrationsDir);
  const migrations = loadVerifiedMigrations();
  for (const { name, bytes } of migrations) writeFileSync(path.join(migrationsDir, name), bytes);

  const runId = randomUUID();
  const workerName = `cabms-g4-grant-race-${runId}`;
  const setupSecret = randomUUID();
  const identity = await createFirebaseFixture();
  const configPath = path.join(directory, 'wrangler.json');
  writeFileSync(configPath, JSON.stringify({
    name: workerName,
    main: path.resolve(root, 'tests/support/worker.ts'),
    compatibility_date: '2026-10-28', compatibility_flags: ['nodejs_compat'],
    d1_databases: [{ binding: 'DB', database_name: workerName, database_id: runId, migrations_dir: migrationsDir }],
    r2_buckets: [{ binding: 'PRIVATE_EVIDENCE', bucket_name: `cabms-g4-grant-race-${runId}` }],
    vars: { ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test', TEST_PUBLIC_JWKS: JSON.stringify(identity.jwks()),
      TEST_RUN_ID: runId, TEST_SETUP_SECRET: setupSecret },
  }));
  const harness = createTestHarness({ workers: [{ configPath }] });
  t.after(async () => {
    await harness.close();
    const resolved = realpathSync(directory);
    assert.equal(path.dirname(resolved), realpathSync(tmpdir()));
    assert.match(path.basename(resolved), /^cabms-g4-grant-race-/);
    rmSync(resolved, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });

  const { url } = await harness.listen();
  const worker = harness.getWorker(workerName);
  await worker.applyD1Migrations('DB');
  const db = (await worker.getEnv()).DB as D1Database;
  await installG01TestAuthFixtures(db);

  const token = async (role: keyof typeof G01_TEST_AUTH) =>
    `Bearer ${await identity.token(G01_TEST_AUTH[role].uid, G01_TEST_AUTH[role].email)}`;
  const owner = await token('ownerAdmin');
  const superAdmin = await token('superAdmin');
  const technician = await token('technician');
  const call = (workspace: string, route: string, authorization: string, method = 'GET', body?: unknown,
    extraHeaders: Record<string, string> = {}) => fetch(new URL(`/api/v1/workspaces/${workspace}${route}`, url), {
      method,
      headers: { Authorization: authorization, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...extraHeaders },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  const nonce = runId.slice(0, 8);
  const formResponse = await call('solarcell', '/form-definitions', owner, 'POST', {
    title: `Synthetic G4 grant race ${nonce}`, code: `SYN-G4-GRANT-${nonce}`, description: 'Disposable race fixture',
    category: 'Custom', brand_id: 'solarcell',
    schema: { sections: [{ title: 'Inspection', fields: [{ key: 'result', label: 'Result', type: 'PASS_FAIL', required: true }] }] },
  });
  assert.equal(formResponse.status, 201, await formResponse.clone().text());
  const form = await formResponse.json() as { id: string; revision_id: string };
  const detail = await (await call('solarcell', `/form-definitions/${form.id}`, owner)).json() as {
    revisions: Array<{ id: string; updated_at: string }>;
  };
  const revision = detail.revisions.find(row => row.id === form.revision_id);
  assert.ok(revision);
  assert.equal((await call('solarcell', `/form-definitions/${form.id}/revisions/${form.revision_id}/review`, owner,
    'POST', { expected_updated_at: revision.updated_at })).status, 200);
  assert.equal((await call('solarcell', `/form-definitions/${form.id}/revisions/${form.revision_id}/approve`, owner, 'POST')).status, 200);

  const grantsPath = `/form-definitions/${form.id}/revisions/${form.revision_id}/signer-grants`;
  assert.equal((await call('solarcell', grantsPath, owner, 'POST', { user_id: G01_TEST_AUTH.technician.userId })).status, 403,
    'Owner Admin cannot grant signing access');
  assert.equal((await call('solarcell', grantsPath, superAdmin, 'POST', { user_id: G01_TEST_AUTH.technician.userId })).status, 201);
  const now = new Date().toISOString();
  const customerId = `g4-grant-customer-${runId}`;
  await db.batch([
    db.prepare(`INSERT INTO customers(id,workspace_id,myob_customer_id,name,contact_person,email,billing_address,sync_status,created_at,updated_at)
      VALUES(?,'solarcell',?,'Synthetic grant customer','Synthetic contact','grant@example.invalid','','SYNCED',?,?)`)
      .bind(customerId, `SYNTHETIC-${customerId}`, now, now),
    db.prepare(`INSERT INTO customer_brand_affiliations(customer_id,workspace_id,brand_id,created_at)
      VALUES(?,'solarcell','solarcell',?)`).bind(customerId, now),
  ]);
  const typeResponse = await call('solarcell', '/job-types', owner, 'POST', {
    name: `Synthetic grant race ${nonce}`, code: `SYN-G4-GRANT-JT-${nonce}`, brandId: 'solarcell',
    isDirectToInvoice: false, formRules: [{ form_revision_id: form.revision_id, required: true }],
  });
  assert.equal(typeResponse.status, 201, await typeResponse.clone().text());
  const jobType = await typeResponse.json() as { id: string; policyId: string };
  assert.equal((await call('solarcell', `/job-types/${jobType.id}/policies/${jobType.policyId}/review`, owner, 'POST')).status, 200);
  assert.equal((await call('solarcell', `/job-types/${jobType.id}/policies/${jobType.policyId}/approve`, owner, 'POST')).status, 200);
  const created = await call('solarcell', '/compliance-jobs', owner, 'POST', {
    title: 'Synthetic grant revocation race', job_type_id: jobType.id, expected_policy_id: jobType.policyId,
    billing_customer_id: customerId, customer_name: 'Synthetic grant customer', site_address: '1 Synthetic Grant Road',
    assignee_id: G01_TEST_AUTH.technician.userId,
  }, { 'Idempotency-Key': randomUUID() });
  assert.equal(created.status, 201, await created.clone().text());
  const { job_id: jobId } = await created.json() as { job_id: string };
  const jobPath = `/compliance-jobs/${jobId}`;
  const job = await (await call('solarcell', jobPath, technician)).json() as {
    requirements: Array<{ occurrence_key: string }>;
  };
  const occurrence = job.requirements[0].occurrence_key;
  assert.equal((await call('solarcell', jobPath, technician, 'PATCH', {
    occurrence_key: occurrence, expected_answer_version: 0, answers: { result: 'PASS' },
  }, { 'If-Match': '"1"', 'Idempotency-Key': randomUUID() })).status, 200);

  const barrierId = randomUUID();
  const barrierPath = `/__g01_test/signing-batch-barrier`;
  const setupHeaders = { 'X-G01-Test-Setup-Secret': setupSecret };
  assert.equal((await fetch(new URL(`${barrierPath}/create/${barrierId}`, url), { method: 'POST', headers: setupHeaders })).status, 200);
  const signPath = `${jobPath}/forms/${encodeURIComponent(occurrence)}/sign`;
  const signKey = randomUUID();
  const signInput = { expected_job_version: 1, answer_version: 1, intent_version: 'cabms-form-attestation-v1', evidence_by_field: {} };
  let signRequest: Promise<Response> | undefined;
  let entered = false;
  let released = false;
  try {
    signRequest = call('solarcell', signPath, technician, 'POST', signInput,
      { 'Idempotency-Key': signKey, 'X-G01-Test-Signing-Batch-Barrier': barrierId });

    // Bounded polling only observes the explicit harness event; elapsed time is never treated as race evidence.
    for (let attempt = 0; attempt < 200; attempt++) {
      const status = await fetch(new URL(`${barrierPath}/status/${barrierId}`, url), { headers: setupHeaders });
      assert.equal(status.status, 200, 'barrier must remain present until released');
      entered = ((await status.json()) as { entered: boolean }).entered;
      if (entered) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    if (entered) {
      assert.equal(await db.prepare(`SELECT count(*) FROM compliance_signer_grants WHERE workspace_id='solarcell' AND revision_id=? AND user_id=?`)
        .bind(form.revision_id, G01_TEST_AUTH.technician.userId).first<number>('count(*)'), 1);

      assert.equal((await call('solarcell', `${grantsPath}/${encodeURIComponent(G01_TEST_AUTH.technician.userId)}`, owner, 'DELETE')).status, 403,
        'Owner Admin cannot revoke signing access');
      const revoke = await call('solarcell', `${grantsPath}/${encodeURIComponent(G01_TEST_AUTH.technician.userId)}`, superAdmin, 'DELETE');
      assert.equal(revoke.status, 200, `authorized grant API must complete while sign batch is paused: ${await revoke.clone().text()}`);
      assert.equal(await db.prepare(`SELECT count(*) FROM compliance_signer_grants WHERE workspace_id='solarcell' AND revision_id=? AND user_id=?`)
        .bind(form.revision_id, G01_TEST_AUTH.technician.userId).first<number>('count(*)'), 0);
    }
  } finally {
    try {
      const release = await fetch(new URL(`${barrierPath}/release/${barrierId}`, url), { method: 'POST', headers: setupHeaders });
      assert.equal(release.status, 200, 'release the signing barrier even when setup/assertions fail');
      released = true;
    } finally {
      if (signRequest) {
        // Cleanup only: observe a pending/rejected sign request after release without using time as race evidence.
        let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            Promise.allSettled([signRequest]),
            new Promise<void>(resolve => { cleanupTimer = setTimeout(resolve, 5_000); }),
          ]);
        } finally {
          if (cleanupTimer) clearTimeout(cleanupTimer);
        }
      }
    }
  }
  assert.ok(released);
  assert.ok(signRequest);
  const signResponse = await signRequest;
  const signBody = await signResponse.clone().text();
  assert.ok(entered, `sign route did not reach guarded batch; response ${signResponse.status}: ${await signResponse.clone().text()}`);
  assert.equal(signResponse.status, 500,
    `revoked grant prevents signoff; current route surfaces this guarded-batch race as OPERATION_UNCONFIRMED: ${signBody}`);
  assert.equal((JSON.parse(signBody) as { code?: string }).code, 'OPERATION_UNCONFIRMED');
  const sameKeyRetry = await call('solarcell', signPath, technician, 'POST', signInput, { 'Idempotency-Key': signKey });
  assert.equal(sameKeyRetry.status, 403,
    `same-key retry without a committed receipt still checks the now-revoked grant: ${await sameKeyRetry.clone().text()}`);
  const currentJob = await db.prepare('SELECT status,version FROM compliance_jobs WHERE workspace_id=\'solarcell\' AND id=?')
    .bind(jobId).first<{ status: string; version: number }>();
  assert.deepEqual(currentJob, { status: 'OPEN', version: 1 });
  assert.equal(await db.prepare('SELECT count(*) FROM compliance_signoffs WHERE workspace_id=\'solarcell\' AND job_id=? AND occurrence_key=?')
    .bind(jobId, occurrence).first<number>('count(*)'), 0, 'no signed snapshot is created');
  assert.equal(await db.prepare("SELECT count(*) FROM compliance_operations WHERE workspace_id='solarcell' AND target_id=? AND action='SIGN'")
    .bind(jobId).first<number>('count(*)'), 0, 'failed sign operation is not recorded');
  assert.equal(await db.prepare("SELECT count(*) FROM compliance_audit WHERE workspace_id='solarcell' AND target_id=? AND action='SIGN'")
    .bind(jobId).first<number>('count(*)'), 0, 'failed sign creates no sign audit event');
  assert.equal(await db.prepare('SELECT count(*) FROM compliance_signing_session_uses WHERE workspace_id=\'solarcell\' AND job_id=?')
    .bind(jobId).first<number>('count(*)'), 0, 'failed sign consumes no signing session');
});
