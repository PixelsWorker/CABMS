import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadVerifiedMigrations } from '../../backend/db/migrate.ts';
import type { D1Database } from '../../backend/db/d1.ts';
import { G01_TEST_AUTH, installG01TestAuthFixtures } from '../support/g01SyntheticFixtures.ts';
import { createFirebaseFixture } from '../support/firebaseTokens.ts';

const { createTestHarness } = createRequire(import.meta.url)('wrangler');

test('operational data stays job/workspace scoped and receipts do not cross jobs', { timeout: 120_000 }, async t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'cabms-operational-d1-'));
  const migrationsDir = path.join(directory, 'migrations');
  mkdirSync(migrationsDir);
  for (const { name, bytes } of loadVerifiedMigrations()) writeFileSync(path.join(migrationsDir, name), bytes);
  const runId = randomUUID(), workerName = `cabms-operational-${runId}`;
  const identity = await createFirebaseFixture();
  const configPath = path.join(directory, 'wrangler.json');
  writeFileSync(configPath, JSON.stringify({
    name: workerName, main: path.resolve('tests/support/worker.ts'), compatibility_date: '2026-10-28', compatibility_flags: ['nodejs_compat'],
    d1_databases: [{ binding: 'DB', database_name: workerName, database_id: runId, migrations_dir: migrationsDir }],
    vars: { ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test', TEST_PUBLIC_JWKS: JSON.stringify(identity.jwks()), TEST_RUN_ID: runId, TEST_SETUP_SECRET: randomUUID() },
  }));
  const harness = createTestHarness({ workers: [{ configPath }] });
  t.after(async () => {
    await harness.close();
    const resolved = realpathSync(directory);
    assert.equal(path.dirname(resolved), realpathSync(tmpdir()));
    rmSync(resolved, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });
  await harness.listen();
  const worker = harness.getWorker(workerName);
  await worker.applyD1Migrations('DB');
  const db = (await worker.getEnv()).DB as D1Database;
  await installG01TestAuthFixtures(db);
  const now = new Date().toISOString(), customerId = `operational-customer-${runId}`;
  await db.batch([
    db.prepare(`INSERT INTO customers(id,workspace_id,myob_customer_id,name,contact_person,email,billing_address,sync_status,created_at,updated_at)
      VALUES(?,'solarcell',?,'Synthetic operational customer','Synthetic operational customer','operational@example.invalid','','SYNCED',?,?)`)
      .bind(customerId, `SYNTHETIC-${customerId}`, now, now),
    db.prepare(`INSERT INTO customer_brand_affiliations(customer_id,workspace_id,brand_id,created_at)
      VALUES(?,'solarcell','solarcell',?)`).bind(customerId, now),
  ]);
  const owner = `Bearer ${await identity.token(G01_TEST_AUTH.ownerAdmin.uid, G01_TEST_AUTH.ownerAdmin.email)}`;
  const post = (body: unknown, key: string) => worker.fetch('http://localhost/api/v1/workspaces/solarcell/compliance-jobs', {
    method:'POST', headers:{Authorization:owner,'Content-Type':'application/json','Idempotency-Key':key}, body:JSON.stringify(body),
  });
  const createA = await post({ job_type_id:'jt-solar-service', expected_policy_id:'pol-solar-service-v1', title:'Job A', billing_customer_id:customerId, site_address:'Site A' }, `operational-create-a-${runId}`);
  assert.equal(createA.status,201,await createA.clone().text());
  const jobA=(await createA.json() as {job_id:string}).job_id;
  const createB = await post({ job_type_id:'jt-solar-service', expected_policy_id:'pol-solar-service-v1', title:'Job B', billing_customer_id:customerId, site_address:'Site B' }, `operational-create-b-${runId}`);
  assert.equal(createB.status,201,await createB.clone().text());
  const jobB=(await createB.json() as {job_id:string}).job_id;
  const call = (jobId: string, section = '', init?: RequestInit) => worker.fetch(`http://localhost/api/v1/workspaces/solarcell/primary-workspaces/solarcell/compliance-jobs/${jobId}/operational${section}`, {
    ...init, headers: { Authorization: owner, 'Content-Type': 'application/json', ...(init?.headers as Record<string,string> ?? {}) },
  });

  const a = await call(jobA);
  assert.equal(a.status, 200, await a.clone().text());
  const aData = await a.json() as { job_id: string; title: string };
  assert.deepEqual({ job_id: aData.job_id, title: aData.title }, { job_id: jobA, title: 'Job A' });

  const detailWrite = await call(jobA, '/detail', { method: 'PUT', headers: { 'If-Match': '"0"', 'Idempotency-Key': 'operational-a-key' }, body: JSON.stringify({ title: 'Job A updated', site_address: 'Site A updated' }) });
  assert.equal(detailWrite.status, 200, await detailWrite.clone().text());
  const bReceipt = await call(jobB, '', { method: 'GET', headers: { 'Idempotency-Key': 'operational-a-key' } });
  assert.equal(bReceipt.status, 404, 'an operation key for job A must not recover job B');

  const foreign = await worker.fetch(`http://localhost/api/v1/workspaces/cctv/primary-workspaces/solarcell/compliance-jobs/${jobA}/operational`, {
    headers: { Authorization: owner },
  });
  assert.equal(foreign.status, 403);
});
