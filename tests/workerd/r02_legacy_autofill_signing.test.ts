import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadVerifiedMigrations } from '../../backend/db/migrate.ts';
import type { D1Database } from '../../backend/db/d1.ts';
import { G01_TEST_AUTH, installG01TestAuthFixtures } from '../support/g01SyntheticFixtures.ts';
import { createFirebaseFixture } from '../support/firebaseTokens.ts';

const { createTestHarness } = createRequire(import.meta.url)('wrangler');

test('legacy padded READONLY_AUTOFILL signs exact trusted legacy snapshot on disposable Workerd D1', { timeout: 120_000 }, async t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'cabms-r02-legacy-autofill-'));
  const migrationsDir = path.join(directory, 'migrations'); mkdirSync(migrationsDir);
  for (const migration of loadVerifiedMigrations()) writeFileSync(path.join(migrationsDir, migration.name), migration.bytes);
  const runId = randomUUID(), workerName = `cabms-r02-autofill-${runId}`, identity = await createFirebaseFixture();
  const configPath = path.join(directory, 'wrangler.json');
  writeFileSync(configPath, JSON.stringify({ name: workerName, main: path.resolve('tests/support/worker.ts'),
    compatibility_date: '2026-10-28', compatibility_flags: ['nodejs_compat'],
    d1_databases: [{ binding: 'DB', database_name: workerName, database_id: runId, migrations_dir: migrationsDir }],
    r2_buckets: [{ binding: 'PRIVATE_EVIDENCE', bucket_name: workerName }],
    vars: { ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test', TEST_PUBLIC_JWKS: JSON.stringify(identity.jwks()), TEST_RUN_ID: runId, TEST_SETUP_SECRET: randomUUID() },
  }));
  const harness = createTestHarness({ workers: [{ configPath }] });
  t.after(async () => { await harness.close(); const resolved = realpathSync(directory);
    assert.equal(path.dirname(resolved), realpathSync(tmpdir())); assert.match(path.basename(resolved), /^cabms-r02-legacy-autofill-/);
    rmSync(resolved, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); });
  const { url } = await harness.listen(), worker = harness.getWorker(workerName);
  await worker.applyD1Migrations('DB'); const db = (await worker.getEnv()).DB as D1Database;
  await installG01TestAuthFixtures(db);
  const token = async (role: keyof typeof G01_TEST_AUTH) => `Bearer ${await identity.token(G01_TEST_AUTH[role].uid, G01_TEST_AUTH[role].email)}`;
  const office = await token('officeStaff'), owner = await token('ownerAdmin'), technician = await token('technician');
  const call = (route: string, actor: string, method = 'GET', body?: unknown, headers: Record<string,string> = {}) => fetch(new URL(`/api/v1/workspaces/solarcell${route}`, url), {
    method, headers: { Authorization: actor, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const nonce = runId.slice(0, 8);
  const formResponse = await call('/form-definitions', owner, 'POST', { title: `Synthetic R02 autofill ${nonce}`, code: `SYN-R02-${nonce}`,
    description: 'Disposable signing regression fixture', category: 'Custom', brand_id: 'solarcell', schema: { sections: [{ title: 'Details', fields: [
      { key: 'job_ref', label: 'Job reference', type: 'READONLY_AUTOFILL', autofill_source: 'job.id' },
      { key: 'job_title', label: 'Technician name', type: 'READONLY_AUTOFILL', autofill_source: 'technician.name' },
      { key: 'result', label: 'Result', type: 'PASS_FAIL', required: true },
      { key: 'reason', label: 'Failure reason', type: 'TEXT', required: true, visible_when: { field: 'result', equals: 'FAIL' } },
    ] }] } });
  assert.equal(formResponse.status, 201, await formResponse.clone().text());
  const form = await formResponse.json() as { id: string; revision_id: string };
  const detail = await (await call(`/form-definitions/${form.id}`, office)).json() as { revisions: Array<{ id: string; updated_at: string }> };
  const revision = detail.revisions.find(row => row.id === form.revision_id); assert.ok(revision);
  assert.equal((await call(`/form-definitions/${form.id}/revisions/${form.revision_id}/review`, office, 'POST', { expected_updated_at: revision.updated_at })).status, 200);
  assert.equal((await call(`/form-definitions/${form.id}/revisions/${form.revision_id}/approve`, owner, 'POST')).status, 200);
  const typeResponse = await call('/job-types', office, 'POST', { name: `Synthetic R02 ${nonce}`, code: `SYN-R02-JT-${nonce}`, brandId: 'solarcell', isDirectToInvoice: false,
    formRules: [{ form_revision_id: form.revision_id, required: true }] });
  assert.equal(typeResponse.status, 201, await typeResponse.clone().text());
  const type = await typeResponse.json() as { id: string; policyId: string };
  assert.equal((await call(`/job-types/${type.id}/policies/${type.policyId}/review`, office, 'POST')).status, 200);
  assert.equal((await call(`/job-types/${type.id}/policies/${type.policyId}/approve`, owner, 'POST')).status, 200);
  const customerId = `r02-autofill-${runId}`, now = new Date().toISOString();
  await db.batch([
    db.prepare(`INSERT INTO customers(id,workspace_id,myob_customer_id,name,contact_person,email,billing_address,sync_status,created_at,updated_at)
      VALUES(?,'solarcell',?,'Synthetic customer','Synthetic contact','r02@example.invalid','','SYNCED',?,?)`)
      .bind(customerId, `SYNTHETIC-${customerId}`, now, now),
    db.prepare("INSERT INTO customer_brand_affiliations(customer_id,workspace_id,brand_id,created_at) VALUES(?,'solarcell','solarcell',?)").bind(customerId, now),
  ]);
  const jobResponse = await call('/compliance-jobs', owner, 'POST', { title: 'Synthetic trusted title', job_type_id: type.id,
    expected_policy_id: type.policyId, billing_customer_id: customerId, customer_name: 'Synthetic customer', site_address: '1 Synthetic Road', assignee_id: G01_TEST_AUTH.technician.userId }, { 'Idempotency-Key': randomUUID() });
  assert.equal(jobResponse.status, 201, await jobResponse.clone().text());
  const { job_id: job } = await jobResponse.json() as { job_id: string };
  const details = await (await call(`/compliance-jobs/${job}`, technician)).json() as { requirements: Array<{ occurrence_key: string }> };
  const slot = details.requirements[0].occurrence_key;
  assert.equal((await db.prepare('INSERT INTO compliance_signer_grants(workspace_id,revision_id,user_id) VALUES(?,?,?)').bind('solarcell',form.revision_id,G01_TEST_AUTH.technician.userId).run()).success, true);
  const save = (key: string, answers: unknown, expected = 0) => call(`/compliance-jobs/${job}`, technician, 'PATCH', { occurrence_key: slot, expected_answer_version: expected, answers }, { 'If-Match': '"1"', 'Idempotency-Key': key });
  const saved = await save(randomUUID(), { result: 'PASS' }); assert.equal(saved.status, 200, await saved.clone().text());
  const legacy = { result: 'PASS', job_ref: ` ${job} `, job_title: G01_TEST_AUTH.technician.name };
  // Seed a historical legacy row only in this disposable database; restore the immutable-history trigger immediately.
  await db.prepare('DROP TRIGGER compliance_answers_no_update').run();
  try { await db.prepare('UPDATE compliance_answers SET answers_json=? WHERE job_id=? AND occurrence_key=? AND version=1').bind(JSON.stringify(legacy),job,slot).run(); }
  finally { await db.prepare("CREATE TRIGGER compliance_answers_no_update BEFORE UPDATE ON compliance_answers BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END").run(); }
  const rejected = await save(randomUUID(), { result: 'PASS', job_ref: 'spoofed' }, 1);
  assert.equal(rejected.status, 422); assert.equal((await rejected.json() as { code: string }).code, 'INVALID_FIELD');
  assert.deepEqual(JSON.parse((await db.prepare('SELECT answers_json FROM compliance_answers WHERE job_id=? AND occurrence_key=? AND version=1').bind(job,slot).first<string>('answers_json'))!),legacy);
  const sign = (key: string) => call(`/compliance-jobs/${job}/forms/${encodeURIComponent(slot)}/sign`, technician, 'POST',
    { expected_job_version: 1, answer_version: 1, intent_version: 'cabms-form-attestation-v1', evidence_by_field: {} }, { 'Idempotency-Key': key });
  const resolvedTechnician=()=>db.prepare(`SELECT COALESCE(NULLIF(TRIM(tp.display_name),''),NULLIF(TRIM(u.display_name),''),NULLIF(TRIM(u.email),'')) AS name
    FROM users u LEFT JOIN workspace_technician_profiles tp ON tp.workspace_id='solarcell' AND tp.user_id=u.id AND tp.active=1 WHERE u.id=?`)
    .bind(G01_TEST_AUTH.technician.userId).first<string>('name');
  assert.equal(await resolvedTechnician(),G01_TEST_AUTH.technician.name,'fixture starts with the authoritative trusted technician name');
  await db.prepare("UPDATE users SET display_name='Materially changed trusted source' WHERE id=?").bind(G01_TEST_AUTH.technician.userId).run();
  assert.equal(await resolvedTechnician(),'Materially changed trusted source','fixture change reaches the authoritative trusted technician resolver');
  const denied = await sign(randomUUID()); assert.equal(denied.status, 409);
  assert.ok((await denied.json() as { blockers: Array<{ code: string; field?: string }> }).blockers.some(b => b.code === 'UNVERIFIED_ANSWER' && b.field === 'job_title'));
  assert.equal(await db.prepare('SELECT count(*) FROM compliance_signoffs WHERE job_id=? AND occurrence_key=?').bind(job,slot).first<number>('count(*)'),0);
  await db.prepare("UPDATE users SET display_name=? WHERE id=?").bind(G01_TEST_AUTH.technician.name,G01_TEST_AUTH.technician.userId).run();
  const signed = await sign(randomUUID()); assert.equal(signed.status, 200, await signed.clone().text());
  const stored = await db.prepare('SELECT answers_json FROM compliance_answers WHERE job_id=? AND occurrence_key=? AND version=1').bind(job,slot).first<string>('answers_json');
  assert.deepEqual(JSON.parse(stored!),legacy,'the legacy answer version remains raw and immutable');
  const record = await db.prepare('SELECT snapshot_json,digest FROM compliance_signoffs WHERE job_id=? AND occurrence_key=? AND answer_version=1').bind(job,slot).first<{snapshot_json:string;digest:string}>(); assert.ok(record);
  assert.equal(createHash('sha256').update(record.snapshot_json).digest('hex'),record.digest);
  const snapshot = JSON.parse(record.snapshot_json) as { answers: Record<string,unknown>; signer: string; provider_subject: string };
  assert.deepEqual(snapshot.answers,legacy,'signed snapshot preserves the exact immutable legacy answer representation');
  assert.equal(snapshot.signer,G01_TEST_AUTH.technician.userId);
  assert.equal(snapshot.provider_subject,await db.prepare("SELECT provider_subject_id FROM user_identity_mappings WHERE user_id=? AND provider_id='firebase'").bind(G01_TEST_AUTH.technician.userId).first<string>('provider_subject_id'));
  // Deliberate corruption is confined to this disposable legacy fixture, never the normal browser journey.
  const guard = await db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='compliance_signoffs_no_update'").first<string>('sql');
  assert.ok(guard, 'signoff history guard exists before corruption experiment');
  await db.prepare('DROP TRIGGER compliance_signoffs_no_update').run();
  try {
    await db.prepare('UPDATE compliance_signoffs SET digest=? WHERE job_id=? AND occurrence_key=? AND answer_version=1').bind('0'.repeat(64),job,slot).run();
    const badDigest=await (await call(`/compliance-jobs/${job}`,technician)).json() as {requirements:Array<{signed_autofill_snapshot?:Record<string,string|null>}>};
    assert.equal(badDigest.requirements[0].signed_autofill_snapshot,undefined,'digest mismatch fails closed');
    const wrongScope=JSON.stringify({...JSON.parse(record.snapshot_json),workspace_id:'cctv'});
    await db.prepare('UPDATE compliance_signoffs SET snapshot_json=?,digest=? WHERE job_id=? AND occurrence_key=? AND answer_version=1').bind(wrongScope,createHash('sha256').update(wrongScope).digest('hex'),job,slot).run();
    const badScope=await (await call(`/compliance-jobs/${job}`,technician)).json() as {requirements:Array<{signed_autofill_snapshot?:Record<string,string|null>}>};
    assert.equal(badScope.requirements[0].signed_autofill_snapshot,undefined,'digest-valid wrong workspace fails closed');
  } finally {
    await db.prepare('UPDATE compliance_signoffs SET snapshot_json=?,digest=? WHERE job_id=? AND occurrence_key=? AND answer_version=1').bind(record.snapshot_json,record.digest,job,slot).run();
    await db.prepare(guard).run();
  }
  await assert.rejects(()=>db.prepare('UPDATE compliance_signoffs SET digest=? WHERE job_id=? AND occurrence_key=? AND answer_version=1').bind('0'.repeat(64),job,slot).run());
  const hidden = await save(randomUUID(), { result: 'PASS', reason: 'hidden spoof' }, 1);
  assert.equal(hidden.status, 200, `hidden conditional input should be sanitized: ${await hidden.clone().text()}`);
  const hiddenReceipt = await hidden.json() as { answer_version: number };
  assert.equal(hiddenReceipt.answer_version, 2);
  const hiddenDraft = JSON.parse((await db.prepare('SELECT answers_json FROM compliance_answers WHERE job_id=? AND occurrence_key=? AND version=2').bind(job,slot).first<string>('answers_json'))!);
  assert.equal(Object.hasOwn(hiddenDraft, 'reason'), false, 'hidden value is discarded from the stored answer draft');
  const secondSign = await call(`/compliance-jobs/${job}/forms/${encodeURIComponent(slot)}/sign`, technician, 'POST',
    { expected_job_version: 1, answer_version: 2, intent_version: 'cabms-form-attestation-v1', evidence_by_field: {} }, { 'Idempotency-Key': randomUUID() });
  assert.equal(secondSign.status, 200, await secondSign.clone().text());
  const hiddenSnapshot = await db.prepare('SELECT snapshot_json FROM compliance_signoffs WHERE job_id=? AND occurrence_key=? AND answer_version=2').bind(job,slot).first<string>('snapshot_json');
  assert.ok(hiddenSnapshot);
  assert.equal(Object.hasOwn((JSON.parse(hiddenSnapshot) as { answers: Record<string,unknown> }).answers, 'reason'), false,
    'hidden value cannot enter a signed snapshot');
  const legacyJobResponse=await call('/compliance-jobs',owner,'POST',{title:'Legacy completion fixture',job_type_id:type.id,expected_policy_id:type.policyId,billing_customer_id:customerId,customer_name:'Synthetic customer',site_address:'1 Synthetic Road',assignee_id:G01_TEST_AUTH.technician.userId},{'Idempotency-Key':randomUUID()});
  assert.equal(legacyJobResponse.status,201,await legacyJobResponse.clone().text());
  const legacyJob=(await legacyJobResponse.json() as {job_id:string}).job_id;
  const legacyDetails=await (await call(`/compliance-jobs/${legacyJob}`,technician)).json() as {requirements:Array<{occurrence_key:string}>};
  const legacySlot=legacyDetails.requirements[0].occurrence_key;
  const legacySaved=await call(`/compliance-jobs/${legacyJob}`,technician,'PATCH',{occurrence_key:legacySlot,expected_answer_version:0,answers:{result:'PASS'}},{'If-Match':'"1"','Idempotency-Key':randomUUID()});
  assert.equal(legacySaved.status,200,await legacySaved.clone().text());
  const rawLegacy={result:'PASS',job_ref:` ${legacyJob} `,job_title:G01_TEST_AUTH.technician.name};
  await db.prepare('DROP TRIGGER compliance_answers_no_update').run();
  try { await db.prepare('UPDATE compliance_answers SET answers_json=? WHERE job_id=? AND occurrence_key=? AND version=1').bind(JSON.stringify(rawLegacy),legacyJob,legacySlot).run(); }
  finally { await db.prepare("CREATE TRIGGER compliance_answers_no_update BEFORE UPDATE ON compliance_answers BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END").run(); }
  const legacySigned=await call(`/compliance-jobs/${legacyJob}/forms/${encodeURIComponent(legacySlot)}/sign`,technician,'POST',{expected_job_version:1,answer_version:1,intent_version:'cabms-form-attestation-v1',evidence_by_field:{}},{'Idempotency-Key':randomUUID()});
  assert.equal(legacySigned.status,200,await legacySigned.clone().text());
  const completed=await call(`/compliance-jobs/${legacyJob}/complete`,office,'POST',{expected_job_version:1},{'Idempotency-Key':randomUUID()});
  assert.equal(completed.status,200,`legacy padded signed answers must complete without rewriting history: ${await completed.clone().text()}`);
  assert.deepEqual(JSON.parse((await db.prepare('SELECT answers_json FROM compliance_answers WHERE job_id=? AND occurrence_key=? AND version=1').bind(legacyJob,legacySlot).first<string>('answers_json'))!),rawLegacy);
});
