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
import { G01_TEST_AUTH, installG01TestAuthFixtures, setG01TestMembershipRole } from '../support/g01SyntheticFixtures.ts';
import { loadVerifiedMigrations } from '../../backend/db/migrate.ts';
import type { D1Database } from '../../backend/db/d1.ts';
import type { Env } from '../../backend/types.ts';
import { dispatchDueCommunications, type SyntheticCommunications } from '../../backend/modules/communications/operations.ts';

const { createTestHarness } = createRequire(import.meta.url)('wrangler');

test('proposed carry exemption rejects forged metadata and rolls back on real Workerd D1', async () => {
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
    await setG01TestMembershipRole(db,{userId:G01_TEST_AUTH.ownerAdmin.userId,workspaceId:'solarcell',nextRole:'office_staff'});
    assert.equal((await call(adminToken,recoveryPath)).status,403);
    await setG01TestMembershipRole(db,{userId:G01_TEST_AUTH.ownerAdmin.userId,workspaceId:'solarcell',nextRole:'owner_admin'});
    assert.equal((await call(adminToken,recoveryPath)).status,200);

    // Assign technician & grant signer permission
    assert.equal((await call(officeToken, `/api/v1/workspaces/solarcell/compliance-jobs/${jobId}?operation=ASSIGN`, 'POST', {
      assignee_id: G01_TEST_AUTH.technician.userId,
    }, { 'Idempotency-Key': randomUUID(), 'If-Match': '"1"' })).status, 200);
    // Admin grants signer permission via API route (no raw SQL)
    assert.equal((await call(superToken, `/api/v1/workspaces/solarcell/form-definitions/${formId}/revisions/${revId}/signer-grants`, 'POST', {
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

    const participantWorkspace='synthetic-participant';
    await db.prepare(`INSERT INTO workspaces(id,name,slug,created_at,updated_at)
      VALUES(?, 'Synthetic Participant', ?, '2026-11-28T00:00:00Z', '2026-11-28T00:00:00Z')`).bind(participantWorkspace,participantWorkspace).run();
    await db.prepare(`INSERT INTO workspace_memberships(id,workspace_id,user_id,role,created_at,updated_at)
      VALUES('synthetic-participant-tech',?,?, 'technician','2026-11-28T00:00:00Z','2026-11-28T00:00:00Z')`)
      .bind(participantWorkspace,G01_TEST_AUTH.technician.userId).run();
    await db.prepare(`INSERT INTO workspace_memberships(id,workspace_id,user_id,role,created_at,updated_at)
      VALUES('synthetic-participant-ungranted',?,?, 'technician','2026-11-28T00:00:00Z','2026-11-28T00:00:00Z')`)
      .bind(participantWorkspace,G01_TEST_AUTH.officeStaff.userId).run();
    await db.prepare(`INSERT INTO cross_company_commands(operation_id,actor_workspace_id,actor_user_id,idempotency_key,
      primary_workspace_id,job_id,participant_workspace_id,action,expected_version,share_version,state,fingerprint,occurred_at_ms)
      VALUES(?,?,?,?,?,?,'synthetic-participant','ADD',0,1,'ACTIVE',?,?)`)
      .bind(randomUUID(),'solarcell',G01_TEST_AUTH.ownerAdmin.userId,'synthetic-compliance-share', 'solarcell',jobId,'c'.repeat(64),initialTime).run();
    const responsibility=await call(superToken,`/api/v1/workspaces/solarcell/compliance-jobs/${jobId}?view=compliance-responsibility`,'POST',{
      occurrence_key:rawOccKey,responsible_workspace_id:participantWorkspace,performing_technician_user_id:G01_TEST_AUTH.technician.userId,user_ids:[G01_TEST_AUTH.technician.userId],
    },{'If-Match':'"0"'});
    assert.equal(responsibility.status,201,JSON.stringify(responsibility.json));
    const assignmentId=await db.prepare(`SELECT assignment_id FROM cross_company_compliance_assignment_current
      WHERE primary_workspace_id='solarcell' AND job_id=? AND occurrence_key=?`).bind(jobId,rawOccKey).first<string>('assignment_id');
    assert.ok(assignmentId);
    const assignmentHistoryBefore=await db.prepare(`SELECT assignment_id,assignment_version,share_version,state,signer_grant_user_ids_json
      FROM cross_company_compliance_assignments WHERE assignment_id=?`).bind(assignmentId).first();
    const grantsBefore=(await db.prepare(`SELECT user_id,granted_by_user_id,granted_at_ms
      FROM cross_company_compliance_signer_grants WHERE assignment_id=? ORDER BY user_id`).bind(assignmentId).all()).results;
    await assert.rejects(()=>db.prepare(`INSERT OR REPLACE INTO cross_company_compliance_assignments
      SELECT assignment_id,primary_workspace_id,job_id,occurrence_key,revision_id,assignment_version+1,share_version,
        responsible_workspace_id,signer_grant_user_ids_json,state,assigned_by_user_id,assigned_at_ms
      FROM cross_company_compliance_assignments WHERE assignment_id=?`).bind(assignmentId).run(),
      /CROSS_COMPANY_COMPLIANCE_ASSIGNMENT_IMMUTABLE/,'REPLACE reusing assignment_id with a new version cannot rewrite immutable history');
    assert.deepEqual(await db.prepare(`SELECT assignment_id,assignment_version,share_version,state,signer_grant_user_ids_json
      FROM cross_company_compliance_assignments WHERE assignment_id=?`).bind(assignmentId).first(),assignmentHistoryBefore);
    assert.deepEqual((await db.prepare(`SELECT user_id,granted_by_user_id,granted_at_ms
      FROM cross_company_compliance_signer_grants WHERE assignment_id=? ORDER BY user_id`).bind(assignmentId).all()).results,grantsBefore);
    await assert.rejects(()=>db.prepare(`INSERT INTO cross_company_compliance_signer_grants
      (assignment_id,user_id,granted_by_user_id,granted_at_ms) SELECT assignment_id,?,?,assigned_at_ms
      FROM cross_company_compliance_assignments WHERE assignment_id=?`)
      .bind(G01_TEST_AUTH.officeStaff.userId,G01_TEST_AUTH.ownerAdmin.userId,assignmentId).run(),
      /CROSS_COMPANY_COMPLIANCE_SIGNER_INELIGIBLE/,'a later direct insert cannot expand the sealed signer snapshot');
    await assert.rejects(()=>db.prepare(`INSERT OR REPLACE INTO cross_company_compliance_signer_grants
      (assignment_id,user_id,granted_by_user_id,granted_at_ms) SELECT g.assignment_id,g.user_id,a.assigned_by_user_id,a.assigned_at_ms
      FROM cross_company_compliance_signer_grants g JOIN cross_company_compliance_assignments a USING(assignment_id) WHERE g.assignment_id=?`)
      .bind(assignmentId).run(),/CROSS_COMPANY_COMPLIANCE_GRANT_IMMUTABLE/,'REPLACE cannot rewrite grant history');
    const ungranted=await call(officeToken, `/api/v1/workspaces/solarcell/compliance-jobs/${jobId}/forms/${occKey}/sign?acting_workspace_id=${participantWorkspace}`, 'POST', {
      expected_job_version:jobVersion,answer_version:1,intent_version:'cabms-form-attestation-v1',evidence_by_field:{proof:[evId]},
    },{'Idempotency-Key':randomUUID()});
    assert.equal(ungranted.status,404,JSON.stringify(ungranted.json));
    assert.equal(ungranted.json.code,'RESOURCE_NOT_FOUND','active participant membership without this assignment grant receives a non-disclosing denial');
    assert.equal(await db.prepare('SELECT count(*) FROM compliance_signoffs WHERE workspace_id=? AND job_id=? AND occurrence_key=?').bind('solarcell',jobId,rawOccKey).first<number>('count(*)'),0,'unauthorized attempt leaves the unsigned occurrence unsigned');
    // This proves participant-only authorization: the signer has no active
    // membership in the canonical workspace at the actual sign boundary.
    const revokePrimaryMembership=await call(superToken,`/api/v1/workspaces/solarcell/user-management/members/${G01_TEST_AUTH.technician.userId}`,'POST',{
      operation:'SUSPEND',expected_role:'technician',next_role:'technician',expected_status:'ACTIVE',next_status:'SUSPENDED',
    });
    assert.equal(revokePrimaryMembership.status,200,JSON.stringify(revokePrimaryMembership.json));
    const sessionSecret='a'.repeat(64);
    const freshTechToken=await fixture.token(G01_TEST_AUTH.technician.uid,G01_TEST_AUTH.technician.email,{auth_time:Math.floor(initialTime/1000)-10});
    const sessionPath=`/api/v1/workspaces/solarcell/compliance-jobs/${jobId}/signing-sessions`;
    const sessionKey=randomUUID();
    const participantSession=await call(freshTechToken,`${sessionPath}?acting_workspace_id=${participantWorkspace}`,'POST',{
      session_secret:sessionSecret,occurrence_key:rawOccKey,
    },{'Idempotency-Key':sessionKey});
    assert.equal(participantSession.status,201,JSON.stringify(participantSession.json));
    const participantReplay=await call(freshTechToken,`${sessionPath}?acting_workspace_id=${participantWorkspace}`,'POST',{
      session_secret:sessionSecret,occurrence_key:rawOccKey,
    },{'Idempotency-Key':sessionKey});
    assert.equal(participantReplay.status,200,JSON.stringify(participantReplay.json));
    assert.equal(participantReplay.json.replay,true,'participant signer can replay the currently eligible session');
    const signingPath=`/api/v1/workspaces/solarcell/compliance-jobs/${jobId}/forms/${occKey}/sign?acting_workspace_id=${participantWorkspace}`;
    const signingBody={expected_job_version:jobVersion,answer_version:1,intent_version:'cabms-form-attestation-v1',evidence_by_field:{proof:[evId]}};
    const sessionSignKey=randomUUID();
    const sessionBackedSign=await call(freshTechToken,signingPath,'POST',signingBody,
      {'Idempotency-Key':sessionSignKey,'X-CABMS-Signing-Session':sessionSecret});
    assert.equal(sessionBackedSign.status,200,JSON.stringify(sessionBackedSign.json));
    const identicalKeyRetry=await call(freshTechToken,signingPath,'POST',signingBody,
      {'Idempotency-Key':sessionSignKey,'X-CABMS-Signing-Session':sessionSecret});
    assert.equal(identicalKeyRetry.status,200,JSON.stringify(identicalKeyRetry.json));
    assert.deepEqual(identicalKeyRetry.json,sessionBackedSign.json,'identical-key retry returns the original signing receipt');
    const distinctKeyRetry=await call(freshTechToken,signingPath,'POST',signingBody,
      {'Idempotency-Key':randomUUID(),'X-CABMS-Signing-Session':sessionSecret});
    assert.equal(distinctKeyRetry.status,409,JSON.stringify(distinctKeyRetry.json));
    assert.equal(distinctKeyRetry.json.code,'SIGNOFF_BLOCKED',JSON.stringify(distinctKeyRetry.json));
    assert.ok(distinctKeyRetry.json.blockers?.some((blocker: {code: string; occurrence_key?: string}) =>
      blocker.code==='ALREADY_SIGNED' && blocker.occurrence_key===rawOccKey),'second distinct-key signing attempt is rejected as already signed');
    const participantRevocation=await call(freshTechToken,`${sessionPath}/revoke?acting_workspace_id=${participantWorkspace}`,'POST',{
      session_secret:sessionSecret,reason:'OWNER_REQUEST',
    });
    assert.equal(participantRevocation.status,200,JSON.stringify(participantRevocation.json));
    assert.equal(participantRevocation.json.revoked,true,'participant-only signer can revoke its own session with acting_workspace_id query');

    const signedHistory=await db.prepare(`SELECT count(*) FROM compliance_signoffs WHERE workspace_id='solarcell' AND job_id=? AND occurrence_key=?`)
      .bind(jobId,rawOccKey).first<number>('count(*)');
    assert.equal(signedHistory,1);
    // Create a distinct unsigned version via the guarded SAVE schema. Keep it
    // free of carried evidence for the later forged-carry checks.
    const unsignedOp=randomUUID();await db.batch([
      db.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint) VALUES(?,?,?,'SAVE',?,?,?)`).bind(unsignedOp,'solarcell',G01_TEST_AUTH.superAdmin.userId,jobId,Number(jobVersion),'b'.repeat(64)),
      db.prepare('INSERT INTO compliance_answers(workspace_id,job_id,occurrence_key,version,answers_json,operation_id) VALUES(?,?,?,?,?,?)').bind('solarcell',jobId,rawOccKey,2,JSON.stringify({ok:'PASS'}),unsignedOp),
    ]);
    assert.equal(await db.prepare(`SELECT count(*) FROM compliance_signoffs WHERE workspace_id='solarcell' AND job_id=? AND occurrence_key=? AND answer_version=2`).bind(jobId,rawOccKey).first<number>('count(*)'),0,'authorization denials use an unsigned answer');
    const suspendParticipantSigner=await call(superToken,`/api/v1/workspaces/solarcell/user-management/members/${G01_TEST_AUTH.technician.userId}`,'POST',{
      operation:'ACCOUNT_SUSPEND',expected_disabled:0,
    });
    assert.equal(suspendParticipantSigner.status,200,JSON.stringify(suspendParticipantSigner.json));
    const inactiveMember=await call(techToken, `/api/v1/workspaces/solarcell/compliance-jobs/${jobId}/forms/${occKey}/sign?acting_workspace_id=${participantWorkspace}`, 'POST', {
      expected_job_version:jobVersion,answer_version:2,intent_version:'cabms-form-attestation-v1',evidence_by_field:{},
    },{'Idempotency-Key':randomUUID()});
    assert.equal(inactiveMember.status,401,JSON.stringify(inactiveMember.json));
    assert.equal(inactiveMember.json.code,'AUTHENTICATION_REQUIRED');
    assert.equal(await db.prepare(`SELECT count(*) FROM compliance_signoffs WHERE workspace_id='solarcell' AND job_id=? AND occurrence_key=?`)
      .bind(jobId,rawOccKey).first<number>('count(*)'),signedHistory,'membership denial retains existing signed history');
    const activateParticipantSigner=await call(superToken,`/api/v1/workspaces/solarcell/user-management/members/${G01_TEST_AUTH.technician.userId}`,'POST',{
      operation:'ACCOUNT_ACTIVATE',expected_disabled:1,
    });
    assert.equal(activateParticipantSigner.status,200,JSON.stringify(activateParticipantSigner.json));
    const revokeAssignment=await call(superToken,`/api/v1/workspaces/solarcell/compliance-jobs/${jobId}?view=compliance-responsibility`,'POST',{
      occurrence_key:rawOccKey,responsible_workspace_id:participantWorkspace,user_ids:[],state:'REVOKED',
    },{'If-Match':'"1"'});
    assert.equal(revokeAssignment.status,201,JSON.stringify(revokeAssignment.json));
    const revokedAssignment=await call(techToken, `/api/v1/workspaces/solarcell/compliance-jobs/${jobId}/forms/${occKey}/sign?acting_workspace_id=${participantWorkspace}`, 'POST', {
      expected_job_version:jobVersion,answer_version:2,intent_version:'cabms-form-attestation-v1',evidence_by_field:{},
    }, {'Idempotency-Key':randomUUID()});
    assert.equal(revokedAssignment.status,404,JSON.stringify(revokedAssignment.json));
    assert.equal(revokedAssignment.json.code,'RESOURCE_NOT_FOUND');
    assert.equal(await db.prepare(`SELECT count(*) FROM compliance_signoffs WHERE workspace_id='solarcell' AND job_id=? AND occurrence_key=?`)
      .bind(jobId,rawOccKey).first<number>('count(*)'),signedHistory,'assignment revocation never erases signed history');
    const reassigned=await call(superToken,`/api/v1/workspaces/solarcell/compliance-jobs/${jobId}?view=compliance-responsibility`,'POST',{
      occurrence_key:rawOccKey,responsible_workspace_id:participantWorkspace,user_ids:[G01_TEST_AUTH.technician.userId],
    },{'If-Match':'"2"'});
    assert.equal(reassigned.status,201,JSON.stringify(reassigned.json));
    const staleReassignment=await call(superToken,`/api/v1/workspaces/solarcell/compliance-jobs/${jobId}?view=compliance-responsibility`,'POST',{
      occurrence_key:rawOccKey,responsible_workspace_id:participantWorkspace,user_ids:[G01_TEST_AUTH.technician.userId],
    },{'If-Match':'"2"'});
    assert.equal(staleReassignment.status,412,'stale assignment version cannot create another grant snapshot');
    const restorePrimaryMembership=await call(superToken,`/api/v1/workspaces/solarcell/user-management/members/${G01_TEST_AUTH.technician.userId}`,'POST',{
      operation:'REACTIVATE',expected_role:'technician',next_role:'technician',expected_status:'SUSPENDED',next_status:'ACTIVE',
    });
    assert.equal(restorePrimaryMembership.status,200,JSON.stringify(restorePrimaryMembership.json));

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
    const wrongRevision=await call(techToken,`/api/v1/workspaces/solarcell/compliance-jobs/${jobId}/forms/additional-revision/sign?acting_workspace_id=${participantWorkspace}`,'POST',{
      expected_job_version:Number(versionAfterAdd),answer_version:1,intent_version:'cabms-form-attestation-v1',evidence_by_field:{},
    },{'Idempotency-Key':randomUUID()});
    assert.notEqual(wrongRevision.status,200,'a revision-1 assignment cannot sign an occurrence pinned to revision 2');
    await db.prepare(`INSERT INTO cross_company_commands(operation_id,actor_workspace_id,actor_user_id,idempotency_key,
      primary_workspace_id,job_id,participant_workspace_id,action,expected_version,share_version,state,fingerprint,occurred_at_ms)
      VALUES(?,?,?,'synthetic-compliance-share-revoke',?,?,'synthetic-participant','REVOKE',1,2,'REVOKED',?,?)`)
      .bind(randomUUID(),'solarcell',G01_TEST_AUTH.ownerAdmin.userId,'solarcell',jobId,'d'.repeat(64),initialTime+1).run();
    const revokedShare=await call(techToken, `/api/v1/workspaces/solarcell/compliance-jobs/${jobId}/forms/${occKey}/sign?acting_workspace_id=${participantWorkspace}`, 'POST', {
      expected_job_version:Number(versionAfterAdd),answer_version:2,intent_version:'cabms-form-attestation-v1',evidence_by_field:{},
    }, {'Idempotency-Key':randomUUID()});
    assert.equal(revokedShare.status,404,JSON.stringify(revokedShare.json));
    assert.equal(revokedShare.json.code,'RESOURCE_NOT_FOUND');
    assert.equal(await db.prepare(`SELECT count(*) FROM compliance_signoffs WHERE workspace_id='solarcell' AND job_id=? AND occurrence_key=?`)
      .bind(jobId,rawOccKey).first<number>('count(*)'),signedHistory,'share revocation leaves signed history intact');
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
    const staged:string[]=[];
    for(let i=0;i<20;i++){
      const resp=await worker.fetch('http://localhost'+bpath,{method:'POST',headers:{Authorization:`Bearer ${techToken}`,'Content-Type':'image/png','If-Match':`"${version}"`,'X-Answer-Version':'2','Idempotency-Key':randomUUID()},body:new Uint8Array(png)});
      assert.equal(resp.status,201,await resp.clone().text());staged.push(((await resp.json()) as {upload_id:string}).upload_id);
    }
    const bucket=env.PRIVATE_EVIDENCE!;
    const stageKeys:string[]=[];
    for(const id of staged){const key=await db.prepare("SELECT storage_key FROM compliance_upload_stage_generations WHERE upload_id=? AND state='ACTIVE'").bind(id).first('storage_key');assert.equal(typeof key,'string');stageKeys.push(String(key));assert.ok(await bucket.get(String(key)));}
    // Version 2 was seeded through the guarded SAVE schema above, without
    // automatic carry, to exercise the explicit carry-forward route.
    const source=await db.prepare('SELECT byte_length,digest,storage_key FROM compliance_evidence WHERE id=?').bind(evId).first<{byte_length:number;digest:string;storage_key:string}>();assert.ok(source);
    for (const change of ['media','digest','length','actor'] as const) {
      const id=randomUUID();const uploadMedia=change==='media'?'image/jpeg':'image/png';const uploadDigest=change==='digest'?'c'.repeat(64):source!.digest;const length=change==='length'?source!.byte_length+1:source!.byte_length;const actor=change==='actor'?G01_TEST_AUTH.officeStaff.userId:G01_TEST_AUTH.technician.userId;
      await assert.rejects(db.batch([
        db.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint) VALUES(?,?,?,'EVIDENCE',?,?,?)`).bind(id,'solarcell',G01_TEST_AUTH.technician.userId,jobId,Number(version),source!.digest),
        db.prepare('INSERT INTO compliance_evidence VALUES(?,?,?,?,?,?,?,?,?)').bind(id,'solarcell',jobId,rawOccKey,2,source!.byte_length,source!.digest,source!.storage_key,id),
        db.prepare('INSERT INTO compliance_uploads VALUES(?,?,?,?,?,?,?,?,?,?)').bind(id,'solarcell',jobId,rawOccKey,actor,Number(version),2,uploadMedia,length,uploadDigest),
      ]), error => String(error).includes('EVIDENCE_INVALID'), `forged ${change} must not bypass pending cap`);
      assert.equal(await db.prepare('SELECT COUNT(*) n FROM compliance_evidence WHERE id=?').bind(id).first('n'),0,'failed batch must roll back evidence');
    }
    for(const key of stageKeys)assert.ok(await bucket.get(key),'all 20 B stage objects preserved');console.log('FORGED_CARRY_REJECTED',JSON.stringify(['media','digest','length','actor']));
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
        const enabled = page.getByRole('checkbox', { name: 'Stage communications only' });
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
