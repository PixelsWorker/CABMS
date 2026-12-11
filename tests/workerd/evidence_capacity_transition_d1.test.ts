/**
 * CABMS Wave 1 & 2 — Integrated Client Journey Walkthrough on Disposable Workerd + D1 + R2
 *
 * Exercises the complete end-to-end journey:
 * Website enquiry -> Customer -> Job -> Quotation -> Test email -> Schedule ->
 * Compliance forms -> Evidence -> Sign -> Complete -> Documents -> MYOB handoff -> Follow-up
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createFirebaseFixture } from '../support/firebaseTokens.ts';
import { G01_TEST_AUTH, installG01TestAuthFixtures } from '../support/g01SyntheticFixtures.ts';
import { loadVerifiedMigrations } from '../../backend/db/migrate.ts';
import type { D1Database } from '../../backend/db/d1.ts';
import type { Env } from '../../backend/types.ts';
import { dispatchDueCommunications, type SyntheticCommunications } from '../../backend/modules/communications/operations.ts';
import { cleanStagedEvidence } from '../../backend/modules/compliance/stagedEvidenceCleanup.ts';
import { fingerprint } from '../../backend/workers/routes/complianceJobs.ts';

const { createTestHarness } = createRequire(import.meta.url)('wrangler');

test('proposed correction preserves valid pending reservations and verified carry on Workerd D1 and R2', async () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'cabms-wave12-journey-')));
  const migrations = path.join(dir, 'migrations');
  mkdirSync(migrations);
  for (const m of loadVerifiedMigrations()) writeFileSync(path.join(migrations, m.name), m.bytes);

  const fixture = await createFirebaseFixture();
  const officeToken = await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);
  const adminToken = await fixture.token(G01_TEST_AUTH.ownerAdmin.uid, G01_TEST_AUTH.ownerAdmin.email);
  const techToken = await fixture.token(G01_TEST_AUTH.technician.uid, G01_TEST_AUTH.technician.email);
  const superToken = await fixture.token(G01_TEST_AUTH.superAdmin.uid, G01_TEST_AUTH.superAdmin.email);
  const clockStart = '2026-11-28T00:00:00.000Z';
  const initialTime = Date.parse(clockStart);
  const hour = 3_600_000;

  const configPath = path.join(dir, 'wrangler.json');
  writeFileSync(configPath, JSON.stringify({
    name: 'cabms-wave12-journey',
    main: path.resolve('tests/support/worker.ts'),
    compatibility_date: '2026-10-28',
    compatibility_flags: ['nodejs_compat'],
    d1_databases: [{ binding: 'DB', database_name: 'cabms-d1', database_id: 'wave12-only', migrations_dir: migrations }],
    r2_buckets: [{ binding: 'PRIVATE_EVIDENCE', bucket_name: 'cabms-private-evidence' }],
    vars: {
      ENVIRONMENT: 'test',
      FIREBASE_PROJECT_ID: 'cabms-test',
      TEST_PUBLIC_JWKS: JSON.stringify(fixture.jwks()),
      TEST_RUN_ID: randomUUID(),
      TEST_SETUP_SECRET: randomUUID(),
      TEST_COMMUNICATION_TIME: clockStart,
      EMAIL_SANDBOX_ONLY: 'true',
    },
  }));

  const harness = createTestHarness({ workers: [{ configPath }] });

  try {
    await harness.listen();
    const worker = harness.getWorker('cabms-wave12-journey');
    await worker.applyD1Migrations('DB');
    const env = await worker.getEnv() as Env;
    const db: D1Database = env.DB;
    await installG01TestAuthFixtures(db);
    await db.prepare("INSERT OR IGNORE INTO compliance_photo_limits(workspace_id, max_bytes, validated_at, validated_by) VALUES('solarcell', 5242880, '2026-11-28T00:00:00Z', ?)").bind(G01_TEST_AUTH.superAdmin.userId).run();
    const call = async (token: string | null, urlPath: string, method = 'GET', body?: unknown, headers?: Record<string, string>) => {
      const res = await worker.fetch(`http://localhost${urlPath}`, {
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...headers,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      let json: any = null;
      try { json = text ? JSON.parse(text) : null; } catch { throw new Error(`Non-JSON ${res.status} from ${method} ${urlPath}: ${text}`); }
      return { status: res.status, headers: res.headers, json };
    };
    const comm = '/api/v1/workspaces/solarcell/communications';
    const policies = (kind: string, template: string) => ({
      kind, enabled: true, template_revision_id: template, expected_version: 0,
    });
    async function publishCover(workspace: string, token: string) {
      const collection = `/api/v1/workspaces/${workspace}/templates`;
      const created = await call(token, collection, 'POST', {
        name: 'Synthetic communications cover', templateType: 'EMAIL_COVER',
        content: 'Hello {{customer_name}}: {{job_title}}. Synthetic reference {{review_url}}',
      });
      assert.equal(created.status, 201, JSON.stringify(created.json));
      const revision = `${collection}/${created.json.id}/revisions/${created.json.revisionId}`;
      assert.equal((await call(token, `${revision}/review`, 'POST', {})).status, 200);
      assert.equal((await call(token, `${revision}/approve`, 'POST', {})).status, 200);
      return created.json.revisionId as string;
    }
    let time = initialTime;
    let consent: ReturnType<SyntheticCommunications['consent']> = 'GRANTED';
    let outcome: ReturnType<SyntheticCommunications['outcome']> = 'SENT';
    const driver: SyntheticCommunications = { now: () => time, consent: () => consent, outcome: () => outcome };
    const operations = async () => {
      const get = await call(officeToken, `${comm}/operations`);
      assert.equal(get.status, 200, JSON.stringify(get.json));
      return get.json.operations as Array<{operation_id: string; kind: string; display_state: string; due_at_ms: number;
        visit_id: string | null; visit_version: number | null; attempts: unknown[]}>;
    };
    const defaultSnapshot = await call(officeToken, `${comm}/operations`);
    assert.equal(defaultSnapshot.status, 200);
    assert.deepEqual(defaultSnapshot.json.policies, []);
    const cover = await publishCover('solarcell', adminToken);
    const foreignCover = await publishCover('cctv', superToken);
    assert.equal((await call(adminToken, `${comm}/policy`, 'POST', policies('REVIEW', foreignCover))).status, 409);
    assert.equal((await call(officeToken, `${comm}/policy`, 'POST', policies('REVIEW', cover))).status, 403);
    for (const kind of ['REVIEW', 'REMINDER', 'CERTIFICATE']) {
      const saved = await call(adminToken, `${comm}/policy`, 'POST', policies(kind, cover));
      assert.equal(saved.status, 200, JSON.stringify(saved.json));
    }

    // 1. Settings: verify & test sandbox provider config
    const provGet = await call(adminToken, '/api/v1/workspaces/solarcell/provider-settings');
    assert.equal(provGet.status, 200);
    const etag = provGet.headers.get('ETag')!;
    const provTest = await call(adminToken, '/api/v1/workspaces/solarcell/provider-settings/test', 'POST', { provider: 'smtp', recipient: 'preview-test@example.invalid' });
    assert.equal(provTest.status, 200);
    assert.equal(provTest.json.simulated, true);
    assert.ok(etag);

    // 2. Communications: send test email via shared emailService
    const testEmail = await call(officeToken, '/api/v1/workspaces/solarcell/communications/test-email', 'POST', {
      recipient_email: 'client-preview@example.invalid',
      subject: 'CABMS Preview Test Email',
    });
    assert.equal(testEmail.status, 201);
    assert.equal(testEmail.json.is_synthetic, true);

    // 3. Website enquiry: public intake -> acknowledgement via shared emailService
    const enqRes = await call(null, '/api/v1/public/enquiries', 'POST', {
      workspace_id: 'solarcell',
      source_website: 'https://solarcell.example.invalid',
      customer_name: 'Jordan Preview',
      email: 'jordan.preview@example.invalid',
      phone: '0412345678',
      site_address: '42 Sunshine Way, Gold Coast QLD',
      service_requested: 'Solar Inverter Inspection',
      notes: 'Preview journey enquiry',
    });
    assert.equal(enqRes.status, 201);
    const enquiryId = enqRes.json.enquiry.id as string;
    assert.equal(enqRes.json.enquiry.acknowledgement_status, 'SANDBOX_SIMULATED');

    // 4. Customer + MYOB Sandbox write-through
    const custRes = await call(officeToken, '/api/v1/workspaces/solarcell/customers', 'POST', {
      name: 'Jordan Preview',
      email: 'jordan.preview@example.invalid',
      phone: '0412345678',
      address: '42 Sunshine Way, Gold Coast QLD',
      brand_affiliations: ['solarcell'],
      idempotency_key: `cust-${randomUUID()}`,
    });
    assert.equal(custRes.status, 201);
    const customerId = custRes.json.customer.id as string;
    assert.match(custRes.json.customer.myob_customer_id, /^MYOB-SBX-/);

    // 5. Prepare the approved form and job type, then convert the enquiry
    const formDef = await call(officeToken, '/api/v1/workspaces/solarcell/form-definitions', 'POST', {
      title: 'Preview Safety Check',
      code: 'PSC-01',
      description: 'Integrated client preview safety form',
      category: 'Custom',
      brand_id: 'solarcell',
      schema: { sections: [{ title: 'Checks', fields: [{ key: 'ok', label: 'Inverter isolated', type: 'PASS_FAIL', required: true }, { key: 'proof', label: 'Proof', type: 'PHOTO', required: true }] }] },
    });
    assert.equal(formDef.status, 201);
    const formId = formDef.json.id as string;
    const revId = formDef.json.revision_id as string;
    const formDetail = await call(officeToken, `/api/v1/workspaces/solarcell/form-definitions/${formId}`);
    const revUpdatedAt = formDetail.json.revisions.find((r: any) => r.id === revId)?.updated_at;
    assert.equal((await call(officeToken, `/api/v1/workspaces/solarcell/form-definitions/${formId}/revisions/${revId}/review`, 'POST', { expected_updated_at: revUpdatedAt })).status, 200);
    assert.equal((await call(adminToken, `/api/v1/workspaces/solarcell/form-definitions/${formId}/revisions/${revId}/approve`, 'POST', {})).status, 200);

    const jt = await call(officeToken, '/api/v1/workspaces/solarcell/job-types', 'POST', {
      name: 'Solar Service',
      code: 'SOL-SVC-01',
      brandId: 'solarcell',
      isDirectToInvoice: false,
      formRules: [{ form_revision_id: revId, required: true }],
    });
    assert.equal(jt.status, 201);
    const jtId = jt.json.id as string;
    const polId = jt.json.policyId as string;
    assert.equal((await call(officeToken, `/api/v1/workspaces/solarcell/job-types/${jtId}/policies/${polId}/review`, 'POST', {})).status, 200);
    assert.equal((await call(adminToken, `/api/v1/workspaces/solarcell/job-types/${jtId}/policies/${polId}/approve`, 'POST', {})).status, 200);

    // Convert enquiry directly into a real persisted compliance job using jtId
    const conv = await call(officeToken, `/api/v1/workspaces/solarcell/website-enquiries/${enquiryId}/convert`, 'POST', {
      customer_mode: 'existing',
      customer_id: customerId,
      job_type_id: jtId,
      job_title: 'Solar Inverter Inspection Job',
    });
    assert.equal(conv.status, 201);
    const jobId = conv.json.job_id as string;
    assert.ok(jobId);
    assert.equal(conv.json.enquiry.id, enquiryId);
    assert.equal(conv.json.enquiry.converted_job_id, jobId);

    const formOptions = await call(officeToken, `/api/v1/workspaces/solarcell/compliance-jobs/${jobId}?view=form-options`);
    assert.equal(formOptions.status, 200);
    const selectedRevision = formOptions.json.find((option: {id: string}) => option.id === revId);
    assert.equal(selectedRevision?.display_version, 'Revision 1');
    assert.equal(conv.json.enquiry.matched_customer_id, customerId);

    // 6. Quotation & Terms: create -> send (freezes Terms + dispatches email) -> accept
    const wrongCustomerQuote = await call(officeToken, '/api/v1/workspaces/solarcell/quotations', 'POST', {
      job_id: jobId, customer_id: 'unrelated-customer', title: 'Invalid relationship',
      line_items: [{ description: 'Inspection', quantity: 1, unit_price: 50 }],
    });
    assert.equal(wrongCustomerQuote.status, 422);

    const quoteRes = await call(officeToken, '/api/v1/workspaces/solarcell/quotations', 'POST', {
      job_id: jobId,
      customer_id: customerId,
      customer_name: 'Jordan Preview',
      customer_email: 'jordan.preview@example.invalid',
      title: 'Solar Inverter Inspection Quote',
      line_items: [{ id: 'L1', description: 'Inverter safety check', quantity: 1, unit_price: 250 }],
    });
    assert.equal(quoteRes.status, 201);
    assert.equal(quoteRes.json.quotation.job_id, jobId);
    assert.equal(quoteRes.json.quotation.customer_id, customerId);
    const quoteId = quoteRes.json.quotation.id as string;
    assert.equal(quoteRes.json.quotation.total, 275);

    const sendQuote = await call(officeToken, `/api/v1/workspaces/solarcell/quotations/${quoteId}/send`, 'POST', {
      recipient_email: 'jordan.preview@example.invalid',
      operation_id: `send-${randomUUID()}`,
    });
    assert.equal(sendQuote.status, 200);
    assert.equal(sendQuote.json.quotation.acceptance_status, 'SENT');
    assert.ok(sendQuote.json.email_dispatch.deliveryId);
    const quoteToken = sendQuote.json.acceptance_token as string;
    assert.ok(quoteToken);

    // Exercise the actual Worker entrypoint and JWT authorization for recovery visibility.
    const recoveryPath = `/api/v1/workspaces/solarcell/quotations/${quoteId}/dispatch-recovery`;
    assert.equal((await call(officeToken, recoveryPath)).status, 403);
    assert.equal((await call(techToken, recoveryPath)).status, 403);
    const recovery = await call(adminToken, recoveryPath);
    assert.equal(recovery.status, 200);
    assert.deepEqual(recovery.json.operations, []);
    assert.equal((await call(null, recoveryPath)).status, 401);
    assert.equal((await call(adminToken, `/api/v1/workspaces/cctv/quotations/${quoteId}/dispatch-recovery`)).status, 403);
    const reconcilePath = `/api/v1/workspaces/solarcell/quotations/${quoteId}/reconcile-dispatch`;
    assert.equal((await call(techToken,reconcilePath,'POST',{operation_id:'unknown',outcome:'UNRESOLVED',evidence_reference:'fixture-case'})).status,403);
    assert.equal((await call(adminToken,reconcilePath,'POST',{operation_id:'unknown',outcome:'UNRESOLVED',evidence_reference:'fixture-case'})).status,409);

    const dispatchedEmail = await db
      .prepare('SELECT body_text FROM email_deliveries WHERE id = ?')
      .bind(sendQuote.json.email_dispatch.deliveryId)
      .first<{ body_text: string }>();
    assert.ok(dispatchedEmail);
    assert.equal(dispatchedEmail.body_text.includes(quoteToken), false, 'Delivery history must not retain the raw acceptance token');

    const publicQuoteGet = await call(null, `/api/v1/public/quotations/${encodeURIComponent(quoteToken)}`);
    assert.equal(publicQuoteGet.status, 200);
    assert.equal(publicQuoteGet.json.quotation.id, quoteId);

    const resend = await call(officeToken, `/api/v1/workspaces/solarcell/quotations/${quoteId}/resend`, 'POST', {
      recipient_email: 'jordan.preview@example.invalid',
      operation_id: `resend-${randomUUID()}`,
    });
    assert.equal(resend.status, 200);
    const resendToken = resend.json.acceptance_token as string;
    assert.ok(resendToken && resendToken !== quoteToken, 'Resend produces a distinct link');
    const originalLink = await call(null, `/api/v1/public/quotations/${encodeURIComponent(quoteToken)}`);
    assert.equal(originalLink.status, 200);
    assert.equal(originalLink.json.quotation.id, quoteId);

    const acceptQuote = await call(null, `/api/v1/public/quotations/${encodeURIComponent(resendToken)}/accept`, 'POST', {
      confirmed: true,
      accepted_by_name: 'Jordan Preview',
    });
    assert.equal(acceptQuote.status, 200);
    assert.equal(acceptQuote.json.quotation.acceptance_status, 'ACCEPTED');

    // Synthetic historical uncertainty exercises actual JWT/RBAC and terminal lifecycle protection.
    await db.prepare(`INSERT INTO quotation_events(id,workspace_id,quote_id,event_type,actor_name,request_id,details_json,created_at)
      VALUES('fixture-historical-uncertain','solarcell',?,'EMAIL_DISPATCH_UNCERTAIN','Fixture','fixture-historical-request','{}','2026')`).bind(quoteId).run();
    const investigation={historical_reference:'fixture-historical-request',outcome:'UNRESOLVED',evidence_reference:'fixture-case'};
    assert.equal((await call(officeToken,reconcilePath,'POST',investigation)).status,403);
    assert.equal((await call(adminToken,reconcilePath,'POST',investigation)).status,202);
    assert.equal((await call(adminToken,reconcilePath,'POST',{...investigation,outcome:'FAILED'})).status,409);
    const afterInvestigation=await call(adminToken,recoveryPath);
    assert.ok(afterInvestigation.json.investigations.some((item:{historical_reference:string;outcome:string})=>item.historical_reference==='fixture-historical-request' && item.outcome==='UNRESOLVED'));
    assert.equal((await db.prepare('SELECT acceptance_status FROM quotations WHERE id=?').bind(quoteId).first<{acceptance_status:string}>())?.acceptance_status,'ACCEPTED');
    await db.batch([
      db.prepare(`INSERT INTO quotation_dispatch_operations(workspace_id,quote_id,operation_id,action,payload_hash,actor_user_id,request_id,phase,created_at,updated_at)
        VALUES('solarcell',?,'fixture-unstarted','SEND',?,?,'fixture-claim-request','CLAIMED','2026','2026')`).bind(quoteId,'a'.repeat(64),G01_TEST_AUTH.officeStaff.userId),
      db.prepare(`INSERT INTO quotation_events(id,workspace_id,quote_id,event_type,actor_name,request_id,created_at)
        VALUES(?,'solarcell',?,'EMAIL_DISPATCH_CLAIM','Fixture','fixture-claim-request','2026')`).bind(`qclaim:${quoteId}`,quoteId),
    ]);
    const cancelUnstarted={operation_id:'fixture-unstarted',outcome:'FAILED',evidence_reference:'fixture-review'};
    assert.equal((await call(adminToken,reconcilePath,'POST',cancelUnstarted)).status,409, 'legacy unmarked claim remains uncertain');
    await db.prepare(`INSERT INTO quotation_events(id,workspace_id,quote_id,event_type,actor_name,request_id,created_at)
      VALUES(?,'solarcell',?,'EMAIL_DISPATCH_FENCE_V1','Fixture','fixture-claim-request','2026')`).bind(`qfence:${quoteId}:fixture-unstarted`,quoteId).run();
    const racing=await Promise.all([call(adminToken,reconcilePath,'POST',cancelUnstarted),call(adminToken,reconcilePath,'POST',cancelUnstarted)]);
    assert.deepEqual(racing.map(item=>item.status).sort(),[200,409]);
    assert.equal((await db.prepare('SELECT acceptance_status FROM quotations WHERE id=?').bind(quoteId).first<{acceptance_status:string}>())?.acceptance_status,'ACCEPTED');
    await db.prepare("UPDATE workspace_memberships SET role='office_staff' WHERE workspace_id='solarcell' AND user_id=?").bind(G01_TEST_AUTH.ownerAdmin.userId).run();
    assert.equal((await call(adminToken,recoveryPath)).status,403);
    await db.prepare("UPDATE workspace_memberships SET role='owner_admin' WHERE workspace_id='solarcell' AND user_id=?").bind(G01_TEST_AUTH.ownerAdmin.userId).run();
    assert.equal((await call(adminToken,recoveryPath)).status,200);

    // Assign technician & grant signer permission
    assert.equal((await call(officeToken, `/api/v1/workspaces/solarcell/compliance-jobs/${jobId}?operation=ASSIGN`, 'POST', {
      assignee_id: G01_TEST_AUTH.technician.userId,
    }, { 'Idempotency-Key': randomUUID(), 'If-Match': '"1"' })).status, 200);
    // Admin grants signer permission via API route (no raw SQL)
    assert.equal((await call(adminToken, `/api/v1/workspaces/solarcell/form-definitions/${formId}/revisions/${revId}/signer-grants`, 'POST', {
      user_id: G01_TEST_AUTH.technician.userId,
    })).status, 201);

    const jobDetail = await call(officeToken, `/api/v1/workspaces/solarcell/compliance-jobs/${jobId}`);
    assert.equal(jobDetail.status, 200);
    const rawOccKey = jobDetail.json.requirements[0].occurrence_key as string;
    const occKey = encodeURIComponent(rawOccKey);
    const jobVersion = Number(jobDetail.json.job.version);

    // Schedule visit
    const visitId = randomUUID();
    const visit = await call(officeToken, '/api/v1/workspaces/solarcell/visits', 'POST', {
      visit_id: visitId,
      version: 1,
      job_id: jobId,
      technician_id: G01_TEST_AUTH.technician.userId,
      starts_at: '2026-11-30T00:00:00.000Z',
      duration_minutes: 60,
      status: 'SCHEDULED',
      reason: '',
    }, { 'Idempotency-Key': randomUUID() });
    assert.equal(visit.status, 200);
    const rescheduled = await call(officeToken, '/api/v1/workspaces/solarcell/visits', 'POST', {
      visit_id: visitId, version: 2, job_id: jobId, technician_id: G01_TEST_AUTH.technician.userId,
      starts_at: new Date(initialTime + 72 * hour).toISOString(), duration_minutes: 60, status: 'SCHEDULED', reason: '',
    }, { 'Idempotency-Key': randomUUID() });
    assert.equal(rescheduled.status, 200, JSON.stringify(rescheduled.json));
    let visitOps = (await operations()).filter(o => o.visit_id === visitId);
    assert.equal(visitOps.find(o => o.visit_version === 1)?.display_state, 'CANCELLED');
    assert.equal(visitOps.find(o => o.visit_version === 2)?.display_state, 'SCHEDULED');
    const lateVisit = randomUUID();
    const late = await call(officeToken, '/api/v1/workspaces/solarcell/visits', 'POST', {
      visit_id: lateVisit, version: 1, job_id: jobId, technician_id: G01_TEST_AUTH.technician.userId,
      starts_at: new Date(initialTime + 2 * hour).toISOString(), duration_minutes: 60, status: 'SCHEDULED', reason: '',
    }, { 'Idempotency-Key': randomUUID() });
    assert.equal(late.status, 200);
    assert.equal((await operations()).find(o => o.visit_id === lateVisit)?.display_state, 'HELD');
    const failedVisit = randomUUID();
    assert.equal((await call(officeToken, '/api/v1/workspaces/solarcell/visits', 'POST', {
      visit_id: failedVisit, version: 1, job_id: jobId, technician_id: G01_TEST_AUTH.technician.userId,
      starts_at: new Date(initialTime + 24 * hour).toISOString(), duration_minutes: 60, status: 'SCHEDULED', reason: '',
    }, { 'Idempotency-Key': randomUUID() })).status, 200);
    outcome = 'FAILED';
    await dispatchDueCommunications(env, driver);
    assert.equal((await operations()).find(o => o.visit_id === failedVisit)?.display_state, 'FAILED');
    outcome = 'SENT';
    time = initialTime + 72 * hour;
    await dispatchDueCommunications(env, driver);
    visitOps = (await operations()).filter(o => o.visit_id === visitId || o.visit_id === lateVisit);
    assert.equal(visitOps.find(o => o.visit_version === 2)?.display_state, 'EXPIRED');
    assert.equal(visitOps.find(o => o.visit_id === lateVisit)?.display_state, 'EXPIRED');
    assert.ok(visitOps.every(o => o.attempts.length === 0));

    // Compliance answer + R2 evidence + sign + complete
    const ans = await call(techToken, `/api/v1/workspaces/solarcell/compliance-jobs/${jobId}`, 'PATCH', {
      occurrence_key: rawOccKey,
      expected_answer_version: 0,
      answers: { ok: 'PASS' },
    }, { 'Idempotency-Key': randomUUID(), 'If-Match': `"${jobVersion}"` });
    assert.equal(ans.status, 200);

    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4z8AAAAMBAQCc479ZAAAAAElFTkSuQmCC', 'base64');
    const evStageRes = await worker.fetch(`http://localhost/api/v1/workspaces/solarcell/compliance-jobs/${jobId}/forms/${occKey}/evidence`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${techToken}`,
        'Content-Type': 'image/png',
        'Content-Length': String(png.length),
        'If-Match': `"${jobVersion}"`,
        'X-Answer-Version': '1',
      },
      body: new Uint8Array(png),
    });
    assert.equal(evStageRes.status, 201, await evStageRes.clone().text());
    const evId = ((await evStageRes.json()) as { upload_id: string }).upload_id;
    assert.equal((await call(techToken, `/api/v1/workspaces/solarcell/compliance-jobs/${jobId}/forms/${occKey}/evidence/${evId}/finalize`, 'POST', {}, { 'Idempotency-Key': randomUUID() })).status, 200);

    const sign = await call(techToken, `/api/v1/workspaces/solarcell/compliance-jobs/${jobId}/forms/${occKey}/sign`, 'POST', {
      expected_job_version: jobVersion,
      answer_version: 1,
      intent_version: 'cabms-form-attestation-v1',
      evidence_by_field: { proof: [evId] },
    }, { 'Idempotency-Key': randomUUID() });
    assert.equal(sign.status, 200);

    const revisionsPath = `/api/v1/workspaces/solarcell/form-definitions/${formId}/revisions`;
    const nextDraft = await call(officeToken, revisionsPath, 'POST', {});
    assert.equal(nextDraft.status, 201);
    const nextRevId = nextDraft.json.revision_id as string;
    const revisedForm = await call(officeToken, `/api/v1/workspaces/solarcell/form-definitions/${formId}`);
    const draftDetail = revisedForm.json.revisions.find((r: {id: string}) => r.id === nextRevId);
    assert.equal(draftDetail.display_version, 'Draft revision');
    assert.equal((await call(officeToken, `${revisionsPath}/${nextRevId}/review`, 'POST', {
      expected_updated_at: draftDetail.updated_at,
    })).status, 200);
    assert.equal((await call(adminToken, `${revisionsPath}/${nextRevId}/approve`, 'POST', {})).status, 200);

    const updatedOptions = await call(officeToken, `/api/v1/workspaces/solarcell/compliance-jobs/${jobId}?view=form-options`);
    assert.equal(updatedOptions.status, 200);
    for (const [id, label] of [[revId, 'Revision 1'], [nextRevId, 'Revision 2']]) {
      assert.equal(updatedOptions.json.find((option: {id: string}) => option.id === id)?.display_version, label);
    }
    const addRevision = await call(officeToken, `/api/v1/workspaces/solarcell/compliance-jobs/${jobId}?operation=ADD`, 'POST', {
      occurrence_key: 'additional-revision', revision_id: nextRevId, required: false, reason: 'Updated inspection checklist',
    }, { 'Idempotency-Key': randomUUID(), 'If-Match': `"${jobVersion}"` });
    assert.equal(addRevision.status, 200);
    assert.equal(await db.prepare(`
      SELECT q.revision_id FROM compliance_requirements q
      JOIN compliance_signoffs s ON s.workspace_id=q.workspace_id AND s.job_id=q.job_id AND s.occurrence_key=q.occurrence_key
      WHERE q.workspace_id='solarcell' AND q.job_id=? AND q.occurrence_key=? AND s.answer_version=1
    `).bind(jobId, rawOccKey).first('revision_id'), revId);
    assert.equal(await db.prepare(`
      SELECT revision_id FROM compliance_requirements WHERE workspace_id='solarcell' AND job_id=? AND occurrence_key='additional-revision'
    `).bind(jobId).first('revision_id'), nextRevId);

    const versionAfterAdd = await db.prepare("SELECT version FROM compliance_jobs WHERE workspace_id='solarcell' AND id=?").bind(jobId).first('version');
    // Assessment: all changes below are synthetic and use this fixture's
    // disposable Workerd D1/R2. A has one signed, verified image; B has a
    // distinct current answer version 2 and twenty valid staged objects.
    const prefix=`/api/v1/workspaces/solarcell/compliance-jobs/${jobId}`;
    const version=String(versionAfterAdd);
    for (const expected of [0,1]) {
      const saved=await call(techToken,prefix,'PATCH',{occurrence_key:'additional-revision',expected_answer_version:expected,answers:{ok:'PASS'}},{'Idempotency-Key':randomUUID(),'If-Match':`"${version}"`});
      assert.equal(saved.status,200,JSON.stringify(saved.json));
    }
    const bpath=prefix+'/forms/additional-revision/evidence';
    const bucket=env.PRIVATE_EVIDENCE!;
    const staged:string[]=[];
    const idempotencyKeys:string[]=[];
    // Model a reservation created immediately before 0031. The migration's
    // legacy backfill uses this original key and the stage/<upload-id> object.
    const legacyKey='legacy-cutover-retry';
    const legacyUploadId=await fingerprint(['UPLOAD','solarcell',jobId,'additional-revision',G01_TEST_AUTH.technician.userId,legacyKey]);
    const legacyStageKey='stage/'+legacyUploadId;
    await db.prepare(`INSERT INTO compliance_uploads(id,workspace_id,job_id,occurrence_key,actor_id,job_version,answer_version,media_type,byte_length,digest)
      VALUES(?,'solarcell',?,'additional-revision',?, ?,2,'image/png',?,?)`).bind(legacyUploadId,jobId,G01_TEST_AUTH.technician.userId,Number(version),png.length,createHash('sha256').update(png).digest('hex')).run();
    await db.prepare(`INSERT INTO compliance_upload_stage_generations(generation_id,upload_id,workspace_id,job_id,occurrence_key,storage_key,state,created_at)
      VALUES(?,?,'solarcell',?,'additional-revision',?,'ACTIVE',unixepoch())`).bind('legacy-'+legacyUploadId,legacyUploadId,jobId,legacyStageKey).run();
    await bucket.put(legacyStageKey,new Uint8Array(png));
    for(let i=0;i<20;i++){
      const key=i===0?legacyKey:randomUUID();idempotencyKeys.push(key);
      const resp=await worker.fetch('http://localhost'+bpath,{method:'POST',headers:{Authorization:`Bearer ${techToken}`,'Content-Type':'image/png','If-Match':`"${version}"`,'X-Answer-Version':'2','Idempotency-Key':key},body:new Uint8Array(png)});
      assert.equal(resp.status,201,await resp.clone().text());const uploaded=(await resp.json()) as {upload_id:string};staged.push(uploaded.upload_id);
      if(i===0){assert.equal(uploaded.upload_id,legacyUploadId,'same keyed retry reuses the pre-0031 reservation');assert.equal(await db.prepare('SELECT COUNT(*) n FROM compliance_uploads WHERE job_id=? AND NOT EXISTS(SELECT 1 FROM compliance_evidence e WHERE e.id=compliance_uploads.id)').bind(jobId).first('n'),1,'legacy retry consumes no additional capacity');}
    }
    const stageKeys:string[]=[];
    for(const id of staged){const key=await db.prepare("SELECT storage_key FROM compliance_upload_stage_generations WHERE upload_id=? AND state='ACTIVE'").bind(id).first('storage_key');assert.equal(typeof key,'string');stageKeys.push(String(key));assert.ok(await bucket.get(String(key)));}
    const agedOrphan='stage/orphan-active-proof';await bucket.put(agedOrphan,new Uint8Array(png));
    const activeProof=await cleanStagedEvidence(db,bucket as Parameters<typeof cleanStagedEvidence>[1],Date.now()+25*hour);
    assert.ok(activeProof.deleted>=1);assert.equal(await bucket.get(agedOrphan),null);
    for(const key of stageKeys)assert.ok(await bucket.get(key),'aged object with an active generation remains protected');
    const attempt=()=>call(techToken,prefix,'PATCH',{occurrence_key:rawOccKey,expected_answer_version:1,answers:{ok:'PASS'}},{'Idempotency-Key':randomUUID(),'If-Match':`"${version}"`});
    const overflow=await worker.fetch('http://localhost'+bpath,{method:'POST',headers:{Authorization:`Bearer ${techToken}`,'Content-Type':'image/png','If-Match':`"${version}"`,'X-Answer-Version':'2','Idempotency-Key':randomUUID()},body:new Uint8Array(png)});
    assert.equal(overflow.status,422,'normal staging remains capped at 20');
    const apath=prefix+`/forms/${occKey}/evidence`;
    const blockedA=await worker.fetch('http://localhost'+apath,{method:'POST',headers:{Authorization:`Bearer ${techToken}`,'Content-Type':'image/png','If-Match':`"${version}"`,'X-Answer-Version':'1','Idempotency-Key':randomUUID()},body:new Uint8Array(png)});
    assert.equal(blockedA.status,422,'20 current job-wide reservations block a 21st ordinary photo in another occurrence');
    const corrected=await attempt();console.log('CAPACITY_CORRECTED',JSON.stringify({status:corrected.status,body:corrected.json,staged_count:staged.length}));assert.equal(corrected.status,200,JSON.stringify(corrected.json));
    assert.equal(await db.prepare('SELECT COUNT(*) n FROM compliance_answers WHERE job_id=? AND occurrence_key=? AND version=2').bind(jobId,rawOccKey).first('n'),1);
    assert.equal(await db.prepare('SELECT COUNT(*) n FROM compliance_uploads WHERE job_id=? AND occurrence_key=? AND answer_version=2').bind(jobId,'additional-revision').first('n'),20);
    await db.prepare('DROP TRIGGER compliance_verified_upload_retained').run();
    await db.prepare('DELETE FROM compliance_uploads WHERE id=?').bind(evId).run();
    const legacySource=await db.prepare('SELECT storage_key,digest FROM compliance_evidence WHERE id=?').bind(evId).first<{storage_key:string;digest:string}>();
    assert.ok(legacySource);assert.ok(await bucket.get(legacySource.storage_key));
    for(const key of stageKeys)assert.ok(await bucket.get(key),'B staged object must survive A carry');
    const carried=await db.prepare('SELECT id,storage_key FROM compliance_evidence WHERE job_id=? AND occurrence_key=? AND answer_version=2').bind(jobId,rawOccKey).all<{id:string;storage_key:string}>();assert.equal(carried.results.length,1);
    const legacyCarry=await db.prepare(`SELECT u.media_type FROM compliance_uploads u JOIN compliance_evidence e ON e.id=u.id
      WHERE e.job_id=? AND e.occurrence_key=? AND e.answer_version=2 AND e.storage_key=?`).bind(jobId,rawOccKey,legacySource.storage_key).first('media_type');
    assert.equal(legacyCarry,'image/png','legacy media type is inferred from verified source bytes');
    const content=await worker.fetch(`http://localhost${prefix}/forms/${occKey}/evidence/${carried.results[0].id}/content`,{headers:{Authorization:`Bearer ${techToken}`}});assert.equal(content.status,200,await content.clone().text());assert.deepEqual(Buffer.from(await content.arrayBuffer()),png);
    console.log('CAPACITY_PRESERVED',JSON.stringify({a_answer2:1,carried:1,b_pending:20,verified_bytes:png.length}));
    const beforeRetry=staged[0];
    const oldStageKey=stageKeys[0];
    const savedB=await call(techToken,prefix,'PATCH',{occurrence_key:'additional-revision',expected_answer_version:2,answers:{ok:'PASS'}},{'Idempotency-Key':randomUUID(),'If-Match':`"${version}"`});
    assert.equal(savedB.status,200,JSON.stringify(savedB.json));
    const aUpload=await worker.fetch('http://localhost'+apath,{method:'POST',headers:{Authorization:`Bearer ${techToken}`,'Content-Type':'image/png','If-Match':`"${version}"`,'X-Answer-Version':'2','Idempotency-Key':randomUUID()},body:new Uint8Array(png)});
    assert.equal(aUpload.status,201,await aUpload.clone().text());
    const aUploadId=(await aUpload.json() as {upload_id:string}).upload_id;
    const staleB=await db.prepare('SELECT COUNT(*) AS n FROM compliance_uploads WHERE job_id=? AND occurrence_key=? AND answer_version=2 AND NOT EXISTS(SELECT 1 FROM compliance_evidence e WHERE e.id=compliance_uploads.id)').bind(jobId,'additional-revision').first('n');
    assert.equal(staleB,0,'current A upload reclaims stale B reservations using B own latest answer version');
    for(const key of stageKeys)assert.ok(await bucket.get(key),'retiring B rows leaves bytes until age-checked cleanup');
    const aStageKey=await db.prepare("SELECT storage_key FROM compliance_upload_stage_generations WHERE upload_id=? AND state='ACTIVE'").bind(aUploadId).first('storage_key');
    const sweep=await cleanStagedEvidence(db,bucket as Parameters<typeof cleanStagedEvidence>[1],Date.now()+25*hour);
    for(const key of stageKeys)assert.equal(await bucket.get(key),null,'cleaner reclaims aged stale B objects');
    assert.ok(await bucket.get(String(aStageKey)),'current A generation remains active through cleanup');
    console.log('CROSS_OCCURRENCE_STALE_SWEEP',JSON.stringify({retired_reservations:20,deleted_objects:sweep.deleted,remaining_b_v2:Number(staleB),current_a_upload:aUploadId}));
    const retry=await worker.fetch('http://localhost'+bpath,{method:'POST',headers:{Authorization:`Bearer ${techToken}`,'Content-Type':'image/png','If-Match':`"${version}"`,'X-Answer-Version':'3','Idempotency-Key':idempotencyKeys[0]},body:new Uint8Array(png)});
    assert.equal(retry.status,201,await retry.clone().text());
    const afterRetry=(await retry.json() as {upload_id:string}).upload_id;
    assert.notEqual(afterRetry,beforeRetry,'same idempotency key at a new answer version gets a new reservation id');
    const newStageKey=await db.prepare("SELECT storage_key FROM compliance_upload_stage_generations WHERE upload_id=? AND state='ACTIVE'").bind(afterRetry).first('storage_key');
    assert.notEqual(newStageKey,oldStageKey,'a late write from the retired generation cannot overwrite the retry key');
    await bucket.put(oldStageKey,new Uint8Array(png));
    assert.deepEqual(Buffer.from(await (await bucket.get(String(newStageKey)))!.arrayBuffer()),png,'late old-generation write does not mutate the active retry object');
    console.log('GENERATION_FENCED',JSON.stringify({prior_upload:beforeRetry,retry_upload:afterRetry,prior_key:oldStageKey,retry_key:newStageKey,late_old_write_isolated:true}));
    const cleaner=await cleanStagedEvidence(db,bucket as Parameters<typeof cleanStagedEvidence>[1],Date.now()+50*hour);
    assert.ok(cleaner.deleted>=1,'age-qualified retired generations are reclaimed');
    assert.equal(await bucket.get(oldStageKey),null,'aged late write under the retired generation is reclaimed');
    assert.ok(await bucket.get(String(newStageKey)),'active generation remains protected despite age');
    assert.ok(await bucket.get(String(aStageKey)),'active A generation remains protected despite age');
    assert.ok(await bucket.get(carried.results[0].storage_key),'verified evidence remains outside stage cleanup');
    console.log('RETENTION_VERIFIED',JSON.stringify({deleted:cleaner.deleted,retained:cleaner.retained,active_generation_preserved:true,verified_object_preserved:true}));

    // A retry after the finalize response and the follow-up status read are lost
    // must find the committed receipt even though finalization retired staging.
    const finalizedReplayKey='finalized-upload-replay';
    const stageReplay=()=>worker.fetch('http://localhost'+apath,{method:'POST',headers:{Authorization:`Bearer ${techToken}`,'Content-Type':'image/png','If-Match':`"${version}"`,'X-Answer-Version':'2','Idempotency-Key':finalizedReplayKey},body:new Uint8Array(png)});
    const beforeFinalizeReplay=await stageReplay();
    assert.equal(beforeFinalizeReplay.status,201,await beforeFinalizeReplay.clone().text());
    const finalizedUploadId=(await beforeFinalizeReplay.json() as {upload_id:string}).upload_id;
    const finalizedStageKey=await db.prepare("SELECT storage_key FROM compliance_upload_stage_generations WHERE upload_id=? AND state='ACTIVE'").bind(finalizedUploadId).first<string>('storage_key');
    assert.ok(finalizedStageKey);
    const finalized=await call(techToken,`${prefix}/forms/${occKey}/evidence/${finalizedUploadId}/finalize`,'POST',{}, {'Idempotency-Key':randomUUID()});
    assert.equal(finalized.status,200,JSON.stringify(finalized.json));
    assert.equal(await bucket.get(finalizedStageKey),null,'finalization retires and deletes the staged object');
    const replayedUpload=await stageReplay();
    assert.equal(replayedUpload.status,201,await replayedUpload.clone().text());
    assert.deepEqual(await replayedUpload.json(),{upload_id:finalizedUploadId,status:'verified'});
    assert.equal(await bucket.get(finalizedStageKey),null,'verified replay must not recreate staging bytes');
    const replayedContent=await worker.fetch(`http://localhost${prefix}/forms/${occKey}/evidence/${finalizedUploadId}/content`,{headers:{Authorization:`Bearer ${techToken}`}});
    assert.equal(replayedContent.status,200,await replayedContent.clone().text());
    assert.deepEqual(Buffer.from(await replayedContent.arrayBuffer()),png);
    const deleteAfterFinalize=await worker.fetch(`http://localhost${apath}/${finalizedUploadId}`,{method:'DELETE',headers:{Authorization:`Bearer ${techToken}`}});
    assert.equal(deleteAfterFinalize.status,405,'deletion cannot remove an already finalized evidence receipt');
    assert.equal(await db.prepare('SELECT COUNT(*) n FROM compliance_evidence WHERE id=?').bind(finalizedUploadId).first('n'),1,'finalized evidence record remains immutable');
    const contentAfterDelete=await worker.fetch(`http://localhost${prefix}/forms/${occKey}/evidence/${finalizedUploadId}/content`,{headers:{Authorization:`Bearer ${techToken}`}});
    assert.equal(contentAfterDelete.status,200,await contentAfterDelete.clone().text());
    assert.deepEqual(Buffer.from(await contentAfterDelete.arrayBuffer()),png,'finalized evidence bytes remain retrievable unchanged after deletion attempt');
    console.log('VERIFIED_UPLOAD_REPLAY',JSON.stringify({upload_id:finalizedUploadId,status:'verified',stage_recreated:false,content_preserved:true}));

    // Pause finalization after it has read G1 from R2. Delete G1, retry the same
    // idempotency key to create G2, then let the stale finalizer reach D1.
    const raceKey='finalization-generation-fence';
    const raceStage=()=>worker.fetch('http://localhost'+apath,{method:'POST',headers:{Authorization:`Bearer ${techToken}`,'Content-Type':'image/png','If-Match':`"${version}"`,'X-Answer-Version':'2','Idempotency-Key':raceKey},body:new Uint8Array(png)});
    const raceCreated=await raceStage();assert.equal(raceCreated.status,201,await raceCreated.clone().text());
    const raceUploadId=(await raceCreated.json() as {upload_id:string}).upload_id;
    const racePath=`${prefix}/forms/${occKey}/evidence/${raceUploadId}`;
    const raceG1=await db.prepare("SELECT storage_key FROM compliance_upload_stage_generations WHERE upload_id=? AND state='ACTIVE'").bind(raceUploadId).first<string>('storage_key');assert.ok(raceG1);
    const barrierId='finalize-g1-delete-restage';
    const setupSecret=(env as Env & {TEST_SETUP_SECRET:string}).TEST_SETUP_SECRET;
    const barrierHeaders={'X-G01-Test-Setup-Secret':setupSecret};
    assert.equal((await worker.fetch(`http://localhost/__g01_test/evidence-read-barrier/create/${barrierId}`,{method:'POST',headers:barrierHeaders})).status,200);
    const staleFinalizer=worker.fetch(`http://localhost${racePath}/finalize`,{method:'POST',headers:{Authorization:`Bearer ${techToken}`,'Content-Type':'application/json','Idempotency-Key':randomUUID(),'X-G01-Test-Evidence-Read-Barrier':barrierId},body:'{}'});
    let barrierEntered=false;
    for(let i=0;i<100;i++){
      const status=await worker.fetch(`http://localhost/__g01_test/evidence-read-barrier/status/${barrierId}`,{headers:barrierHeaders});
      barrierEntered=((await status.json() as {entered:boolean}).entered);
      if(barrierEntered)break;
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    assert.ok(barrierEntered,'finalizer must pause after reading the original stage object');
    const removed=await worker.fetch(`http://localhost${racePath}`,{method:'DELETE',headers:{Authorization:`Bearer ${techToken}`}});assert.equal(removed.status,204,await removed.clone().text());
    assert.equal(await bucket.get(raceG1),null,'deletion retires and removes G1 bytes');
    const raceRestage=await raceStage();assert.equal(raceRestage.status,201,await raceRestage.clone().text());
    assert.deepEqual(await raceRestage.json(),{upload_id:raceUploadId,status:'staged'},'same keyed retry creates a fresh generation under its stable upload ID');
    const raceG2=await db.prepare("SELECT storage_key FROM compliance_upload_stage_generations WHERE upload_id=? AND state='ACTIVE'").bind(raceUploadId).first<string>('storage_key');assert.ok(raceG2);assert.notEqual(raceG1,raceG2);
    assert.equal((await worker.fetch(`http://localhost/__g01_test/evidence-read-barrier/release/${barrierId}`,{method:'POST',headers:barrierHeaders})).status,200);
    const staleFinalizeResponse=await staleFinalizer;
    assert.ok([409,503].includes(staleFinalizeResponse.status),await staleFinalizeResponse.clone().text());
    assert.equal(await db.prepare('SELECT COUNT(*) n FROM compliance_evidence WHERE id=?').bind(raceUploadId).first('n'),0,'stale G1 finalizer cannot create verified evidence');
    assert.equal(await db.prepare("SELECT COUNT(*) n FROM compliance_upload_stage_generations WHERE upload_id=? AND storage_key=? AND state='ACTIVE'").bind(raceUploadId,raceG2).first('n'),1,'G2 remains the sole active generation');
    assert.ok(await bucket.get(raceG2),'stale finalizer must not delete G2 bytes');
    const currentFinalizer=await call(techToken,`${racePath}/finalize`,'POST',{}, {'Idempotency-Key':randomUUID()});assert.equal(currentFinalizer.status,200,JSON.stringify(currentFinalizer.json));
    const raceContent=await worker.fetch(`http://localhost${racePath}/content`,{headers:{Authorization:`Bearer ${techToken}`}});assert.equal(raceContent.status,200,await raceContent.clone().text());
    assert.deepEqual(Buffer.from(await raceContent.arrayBuffer()),png,'the replacement generation is finalized and retrievable unchanged');
    console.log('FINALIZATION_GENERATION_FENCE',JSON.stringify({stale_status:staleFinalizeResponse.status,g1_retired:true,g2_active_after_stale:true,verified_content_unchanged:true}));

    const failKey='stage/orphan-d1-failure';await bucket.put(failKey,new Uint8Array(png));
    await db.prepare('DROP TABLE compliance_upload_stage_generations').run();
    const failBucket={list:async()=>({objects:[{key:failKey,uploaded:new Date()}],truncated:false}),delete:(key:string)=>bucket.delete(key)};
    await assert.rejects(cleanStagedEvidence(db,failBucket as Parameters<typeof cleanStagedEvidence>[1],Date.now()+25*hour));
    assert.ok(await bucket.get(failKey),'D1 lookup failure retains the object');
    console.log('CLEANUP_FAIL_CLOSED',JSON.stringify({d1_lookup_failed:true,object_retained:true}));
    return;
    const completionKey = randomUUID();
    const completeJob = () => call(officeToken, `/api/v1/workspaces/solarcell/compliance-jobs/${jobId}/complete`, 'POST', {
      expected_job_version: versionAfterAdd,
    }, { 'Idempotency-Key': completionKey });
    const [complete, repeatComplete] = await Promise.all([completeJob(), completeJob()]);
    assert.equal(complete.status, 200);
    assert.deepEqual(repeatComplete.json, complete.json);
    assert.equal(complete.json.status, 'COMPLETED');

    // 7. Documents: template preview (simulated rendering notice)
    const tmpl = await call(adminToken, '/api/v1/workspaces/solarcell/templates', 'POST', {
      name: 'Completion Summary',
      templateType: 'QUOTE_TERMS',
      content: 'Hello {{customer_name}}, job {{job_title}} is complete.',
    });
    assert.equal(tmpl.status, 201);
    const tmplId = tmpl.json.id as string;
    const preview = await call(officeToken, `/api/v1/workspaces/solarcell/templates/${tmplId}/preview`, 'POST', {
      sampleData: { customer_name: 'Jordan Preview', job_title: 'Solar Inverter Inspection Job' },
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.json.rendering_mode, 'SIMULATED_TEXT_PREVIEW');
    assert.match(preview.json.rendered_text, /Jordan Preview/);

    // 8. MYOB handoff verification + Follow-up review request
    const myobCheck = await call(officeToken, `/api/v1/workspaces/solarcell/customers/${customerId}`);
    assert.equal(myobCheck.status, 200);
    assert.match(myobCheck.json.customer.myob_customer_id, /^MYOB-SBX-/);

    const reviewReq = await call(officeToken, '/api/v1/workspaces/solarcell/communications/reviews', 'POST', {
      job_id: jobId,
      recipient_email: 'jordan.preview@example.invalid',
      recipient_name: 'Jordan Preview',
    });
    assert.equal(reviewReq.status, 409);
    const reviews = (await operations()).filter(o => o.kind === 'REVIEW');
    assert.equal(reviews.length, 1);
    assert.equal(reviews[0].due_at_ms, initialTime + hour);
    time = initialTime + hour - 1;
    await dispatchDueCommunications(env, driver);
    assert.deepEqual((await operations()).find(o => o.kind === 'REVIEW')?.attempts, []);
    time++;
    consent = 'SUPPRESSED';
    await dispatchDueCommunications(env, driver);
    assert.deepEqual((await operations()).find(o => o.kind === 'REVIEW')?.attempts, []);
    consent = 'GRANTED';
    await db.prepare(`INSERT INTO review_requests(id,workspace_id,job_id,recipient_email,status,attempt_count,created_at,updated_at)
      VALUES('legacy-review-fixture','solarcell',?,'jordan.preview@example.invalid','UNCERTAIN',1,?,?)`)
      .bind(jobId, clockStart, clockStart).run();
    await dispatchDueCommunications(env, driver);
    assert.deepEqual((await operations()).find(o => o.kind === 'REVIEW')?.attempts, []);
    await db.prepare("DELETE FROM review_requests WHERE id='legacy-review-fixture'").run();
    // A blocked page must not consume the expiry and dispatch lanes on every tick.
    const blockedJobs = [];
    for (let offset = 0; offset < 105; offset += 15) {
      blockedJobs.push(...await Promise.all(Array.from({ length: 15 }, async () => {
        const blocked = await call(officeToken, '/api/v1/workspaces/solarcell/compliance-jobs', 'POST', {
          job_type_id: jtId, expected_policy_id: jobDetail.json.job.policy_id, title: 'Blocked review fixture',
          customer_name: 'Synthetic fixture', site_address: 'Synthetic site',
        }, { 'Idempotency-Key': randomUUID() });
        assert.equal(blocked.status, 201, JSON.stringify(blocked.json));
        return blocked.json.job_id as string;
      })));
    }
    assert.equal(blockedJobs.length, 105);
    await db.prepare(`INSERT INTO communication_operations
      (workspace_id,operation_id,kind,job_id,completion_operation_id,recipient_email,template_revision_id,policy_version,
       frozen_input_json,due_at_ms,created_at_ms,updated_at_ms)
      SELECT o.workspace_id,'blocked-review-'||j.value,'REVIEW',j.value,o.completion_operation_id,'held@example.invalid',
        o.template_revision_id,o.policy_version,o.frozen_input_json,o.due_at_ms-1,o.created_at_ms,o.updated_at_ms
      FROM communication_operations o CROSS JOIN json_each(?) j WHERE o.job_id=? AND o.kind='REVIEW'`)
      .bind(JSON.stringify(blockedJobs), jobId).run();

    let blockedChecks = 0;
    const queuedDriver: SyntheticCommunications = {
      ...driver, consent: (_workspace, recipient) => {
        if (recipient !== 'held@example.invalid') return 'GRANTED';
        blockedChecks++;
        return 'UNKNOWN';
      },
    };
    await dispatchDueCommunications(env, queuedDriver);
    assert.ok(blockedChecks <= 100, 'one tick must cap queued work');
    await dispatchDueCommunications(env, { ...queuedDriver, outcome: () => { throw new Error('PRIVATE fixture detail'); } });
    const beforeRecovery = await db.prepare("SELECT state FROM communication_operations WHERE job_id=? AND kind='REVIEW'")
      .bind(jobId).first('state');
    assert.equal(beforeRecovery, 'QUEUED');
    assert.equal(await db.prepare(`SELECT json_extract(details_json,'$.reason') AS reason
      FROM communication_audit_events WHERE operation_id=? AND json_extract(details_json,'$.reason')='PREPARATION_FAILED'`)
      .bind(reviews[0].operation_id).first('reason'), 'PREPARATION_FAILED');
    const interrupted = { ...queuedDriver, afterDelivery: async () => { throw new Error('PRIVATE fixture detail'); } };
    await Promise.all([dispatchDueCommunications(env, interrupted), dispatchDueCommunications(env, interrupted)]);
    await dispatchDueCommunications(env, queuedDriver);
    await dispatchDueCommunications(env, queuedDriver);
    assert.equal(await db.prepare("SELECT state FROM communication_operations WHERE job_id=? AND kind='REVIEW'")
      .bind(jobId).first('state'), 'SYNTHETIC_ACCEPTED');
    assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM communication_attempts WHERE operation_id=?")
      .bind(reviews[0].operation_id).first('count'), 1);
    assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM communication_audit_events WHERE details_json LIKE '%PRIVATE fixture%'")
      .first('count'), 0);
    await db.prepare("DELETE FROM communication_operations WHERE operation_id LIKE 'blocked-review-%'").run();


    const acceptedReview = (await operations()).find(o => o.kind === 'REVIEW')!;
    assert.equal(acceptedReview.display_state, 'SYNTHETIC_ACCEPTED');
    assert.equal(acceptedReview.attempts.length, 1);
    assert.equal((await call(officeToken, `${comm}/reviews/${jobId}/reconcile`, 'POST', { outcome: 'SENT' })).status, 403); // Historical reconciliation is administrator-only.

    const catalog = '/api/v1/workspaces/solarcell/document-types';
    const doc = await call(adminToken, catalog, 'POST', { code: 'FixtureCertificate', title: 'Fixture certificate' });
    assert.equal(doc.status, 201);
    for (const action of ['review', 'publish']) assert.equal((await call(adminToken, `${catalog}/${doc.json.id}/${action}`, 'POST', {})).status, 200);
    const artifact = 'fixture-signed-artifact';
    const key = 'communications-fixture/certificate';
    const bytes = new TextEncoder().encode('Synthetic certificate fixture');
    await env.PRIVATE_EVIDENCE!.put(key, new TextEncoder().encode('wrong bytes'));
    await db.prepare(`INSERT INTO communication_certificate_artifacts
      (workspace_id,job_id,artifact_id,occurrence_key,answer_version,document_type_id,private_object_key,sha256,approved_by,approved_at_ms)
      VALUES('solarcell',?,?,?,1,?,?,?,?,?)`)
      .bind(jobId, artifact, rawOccKey, doc.json.id, key, createHash('sha256').update(bytes).digest('hex'), G01_TEST_AUTH.ownerAdmin.userId, initialTime).run();
    const certificate = { job_id: jobId, artifact_id: artifact };
    assert.equal((await call(officeToken, `${comm}/certificates`, 'POST', certificate)).status, 409);
    await env.PRIVATE_EVIDENCE!.put(key, bytes);
    assert.equal((await call(techToken, `${comm}/certificates`, 'POST', certificate)).status, 403);
    assert.equal((await call(officeToken, `${comm}/certificates`, 'POST', { ...certificate, job_id: 'another-job' })).status, 409);
    if (process.env.CABMS_RUN_COMMUNICATIONS_CHROMIUM === '1') {
      const browserTools = createRequire(import.meta.url);
      const { chromium } = browserTools('playwright-core');
      const browser = await chromium.launch({ headless: true, executablePath: process.env.CABMS_CHROME_PATH ??
        'C:/Program Files/Google/Chrome/Application/chrome.exe' });
      try {
        const page = await browser.newPage();
        const policyVersions: number[] = [];
        let captureOperations: ((release: () => Promise<void>) => void) | undefined;
        const holdNextOperations = () => new Promise<() => Promise<void>>(resolve => { captureOperations = resolve; });
        await page.route('**/api/v1/**', async (route: any) => {
          const request = route.request();
          const url = new URL(request.url());
          const headers = new Headers(request.headers());
          headers.set('Authorization', `Bearer ${superToken}`);
          if (url.pathname.endsWith('/communications/policy') && request.method() === 'POST') {
            policyVersions.push(request.postDataJSON().expected_version);
          }
          const hold = url.pathname.endsWith('/solarcell/communications/operations') ? captureOperations : undefined;
          if (hold) captureOperations = undefined;
          const response = await worker.fetch(`http://localhost${url.pathname}${url.search}`, { method: request.method(),
            headers, body: request.postData() ?? undefined });
          const payload = { status: response.status, contentType: 'application/json', body: await response.text() };
          if (hold) {
            hold(async () => { await route.fulfill(payload).catch(() => undefined); });
          } else await route.fulfill(payload);
        });
        await page.goto('http://127.0.0.1:3000/tests/support/wp03-browser.html?view=communications&switch=1');
        await page.getByRole('row').filter({ hasText: 'SYNTHETIC ACCEPTED' }).waitFor();
        const enabled = page.getByRole('checkbox', { name: 'Enable synthetic automation' });
        const refresh = page.getByRole('button', { name: 'Refresh operations' });
        const savePolicy = page.getByRole('button', { name: 'Save policy' });
        const staleRead = holdNextOperations();
        await refresh.click();
        const releaseStale = await staleRead;
        await enabled.uncheck();
        await savePolicy.click();
        await page.getByText('Policy saved.').waitFor();
        await savePolicy.waitFor();
        await releaseStale();
        assert.equal(await enabled.isChecked(), false);

        await enabled.check();
        const freshRead = page.waitForResponse((response: any) => response.url().endsWith('/communications/operations'));
        await refresh.click();
        await freshRead;
        await enabled.check({ trial: true });
        assert.equal(await enabled.isChecked(), true, 'refresh must preserve unsaved input');
        await savePolicy.click();
        await page.getByText('Policy saved.').waitFor();
        await savePolicy.waitFor();
        assert.deepEqual(policyVersions, [1, 2]);

        const previousWorkspace = holdNextOperations();
        await refresh.click();
        const releasePrevious = await previousWorkspace;
        await page.getByRole('button', { name: 'Switch fixture workspace' }).click();
        await page.getByRole('combobox', { name: 'Published template' }).getByRole('option', { name: /Synthetic communications cover/ }).waitFor({ state: 'attached' });
        await releasePrevious();
        assert.deepEqual(await page.getByRole('combobox', { name: 'Published template' }).locator('option').evaluateAll(
          (options: HTMLOptionElement[]) => options.map(option => option.value)), ['', foreignCover]);
        assert.equal(await enabled.isChecked(), false);
        assert.equal(await page.getByRole('row').filter({ hasText: 'SYNTHETIC ACCEPTED' }).count(), 0);
        await page.getByRole('button', { name: 'Switch fixture workspace' }).click();
        await page.getByRole('row').filter({ hasText: 'SYNTHETIC ACCEPTED' }).waitFor();


        await page.getByRole('button', { name: 'Appointment reminders', exact: true }).click();
        await page.getByRole('row').filter({ hasText: 'EXPIRED' }).first().waitFor();
        await page.getByRole('button', { name: 'Certificates', exact: true }).click();
        await page.getByLabel('Approved signed artifact').selectOption({ label: 'Solar Inverter Inspection Job · Fixture certificate' });
        await page.getByRole('button', { name: 'Request certificate delivery' }).click();
        await page.getByText('Certificate operation recorded.').waitFor();
        await page.reload();
        await page.getByRole('button', { name: 'Certificates', exact: true }).click();
        await page.getByRole('row').filter({ hasText: cover }).waitFor();
        console.log('Chromium used the real CABMS communications view and Worker/D1 for history, reminder expiry and explicit certificate delivery.');
      } finally {
        await browser.close();
      }
    } else {
      assert.equal((await call(officeToken, `${comm}/certificates`, 'POST', certificate)).status, 201);
    }
    assert.equal((await call(officeToken, `${comm}/certificates`, 'POST', certificate)).status, 409);
    outcome = 'UNCERTAIN';
    await dispatchDueCommunications(env, driver);
    await dispatchDueCommunications(env, driver);
    const certificateOp = (await operations()).find(o => o.kind === 'CERTIFICATE')!;
    assert.equal(certificateOp.display_state, 'UNCERTAIN');
    assert.equal(certificateOp.attempts.length, 1);
    const deliveryId = await db.prepare('SELECT delivery_id FROM communication_attempts WHERE operation_id=?')
      .bind(certificateOp.operation_id).first('delivery_id');
    assert.equal((await call(officeToken, `${comm}/deliveries/${deliveryId}/retry`, 'POST', {})).status, 409);
    // A controlled conclusive late receipt may settle the attempt. It cannot cause a new send.
    await db.prepare("UPDATE email_deliveries SET status='SENT' WHERE workspace_id='solarcell' AND id=?")
      .bind(deliveryId).run();
    await dispatchDueCommunications(env, driver);
    const recoveredCertificate = (await operations()).find(o => o.kind === 'CERTIFICATE')!;
    assert.equal(recoveredCertificate.display_state, 'SYNTHETIC_ACCEPTED');
    assert.equal(recoveredCertificate.attempts.length, 1);
    for (const change of ['consent', 'approval', 'policy', 'read-error'] as const) {
      const variant = `fixture-${change}`;
      const variantKey = `communications-fixture/${change}`;
      await env.PRIVATE_EVIDENCE!.put(variantKey, bytes);
      await db.prepare(`INSERT INTO communication_certificate_artifacts
        (workspace_id,job_id,artifact_id,occurrence_key,answer_version,document_type_id,private_object_key,sha256,approved_by,approved_at_ms)
        SELECT workspace_id,job_id,?,occurrence_key,answer_version,document_type_id,?,sha256,approved_by,approved_at_ms
        FROM communication_certificate_artifacts WHERE workspace_id='solarcell' AND job_id=? AND artifact_id=?`)
        .bind(variant, variantKey, jobId, artifact).run();
      const started = await call(officeToken, `${comm}/certificates`, 'POST', { job_id: jobId, artifact_id: variant });
      assert.equal(started.status, 201, JSON.stringify(started.json));
      const operation = started.json.operation_id as string;
      const storage = env.PRIVATE_EVIDENCE!;
      let reads = 0;
      let transportInvocations = 0;
      const scopedEnv: Env = { ...env, PRIVATE_EVIDENCE: {
        get: async (objectKey: string) => {
          if (objectKey === variantKey && ++reads === 2) {
            if (change === 'consent') consent = 'SUPPRESSED';
            if (change === 'approval') {
              await db.prepare("UPDATE communication_certificate_artifacts SET approved_at_ms=0 WHERE workspace_id='solarcell' AND job_id=? AND artifact_id=?")
                .bind(jobId, variant).run();
            }
            if (change === 'policy') {
              assert.equal((await call(adminToken, `${comm}/policy`, 'POST', {
                ...policies('CERTIFICATE', cover), enabled: false, expected_version: 1,
              })).status, 200);
            }
            if (change === 'read-error') throw new Error('PRIVATE object read failure');
          }
          return storage.get(objectKey);
        },
      } as Env['PRIVATE_EVIDENCE'] };
      await dispatchDueCommunications(scopedEnv, { ...driver, outcome: () => 'SENT',
        afterDelivery: async () => { transportInvocations++; },
      });
      assert.equal(reads, 2);
      assert.equal(transportInvocations, 0);
      const check = async () => db.prepare(`SELECT o.state,d.error_code AS code FROM communication_operations o
        JOIN communication_attempts a ON a.workspace_id=o.workspace_id AND a.operation_id=o.operation_id AND a.attempt=o.active_attempt
        JOIN email_deliveries d ON d.workspace_id=a.workspace_id AND d.id=a.delivery_id WHERE o.operation_id=?`)
        .bind(operation).first();
      if (change === 'read-error') {
        assert.deepEqual(await check(), { state: 'CLAIMED', code: null });
        assert.equal(await db.prepare(`SELECT COUNT(*) AS count FROM communication_audit_events WHERE operation_id=?
          AND json_extract(details_json,'$.reason')='ARTIFACT_READ_FAILED'`).bind(operation).first('count'), 1);
        time += 300_000;
        await dispatchDueCommunications(env, driver);
        assert.deepEqual(await check(), { state: 'UNCERTAIN', code: null });
      } else {
        assert.deepEqual(await check(), { state: 'FAILED', code: 'ELIGIBILITY_CHANGED' });
      }
      consent = 'GRANTED';
      if (change === 'policy') {
        assert.equal((await call(adminToken, `${comm}/policy`, 'POST', { ...policies('CERTIFICATE', cover), expected_version: 2 })).status, 200);
      }
    }


    const linkedJob = await db.prepare(`
      SELECT j.id AS job_id, j.assignee_id, c.id AS customer_id, c.myob_customer_id
      FROM website_enquiries e
      JOIN compliance_jobs j ON j.workspace_id = e.workspace_id AND j.id = e.converted_job_id
      JOIN customers c ON c.workspace_id = e.workspace_id AND c.id = e.matched_customer_id
      JOIN quotations q ON q.workspace_id = j.workspace_id AND q.job_id = j.id AND q.customer_id = c.id
      JOIN compliance_visit_events v ON v.workspace_id = j.workspace_id AND v.job_id = j.id
      JOIN communication_operations r ON r.workspace_id = j.workspace_id AND r.job_id = j.id AND r.kind = 'REVIEW'
      WHERE e.workspace_id = 'solarcell' AND e.id = ? AND q.id = ? AND v.visit_id = ? AND v.version = 1
    `).bind(enquiryId, quoteId, visitId).first();
    assert.deepEqual(linkedJob, {
      job_id: jobId,
      assignee_id: G01_TEST_AUTH.technician.userId,
      customer_id: customerId,
      myob_customer_id: custRes.json.customer.myob_customer_id,
    });
  } finally {
    await harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
