import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { createLocalD1Database, type LocalD1Database } from '../backend/db/d1.ts';
import { G01_MIGRATION_MANIFEST, planLocalMigrations } from '../backend/db/migrate.ts';
import { createAuthenticationService } from '../backend/workers/auth.ts';
import { createWorker } from '../backend/index.ts';
import { retryEmailDelivery, type EmailEnv } from '../backend/services/emailService.ts';
import { handleComplianceJobs } from '../backend/workers/routes/complianceJobs.ts';
import { handleCustomers } from '../backend/workers/routes/customers.ts';
import {
  handleEnquiries,
  handlePublicEnquiryIntake,
  type EnquiriesEnv,
  type EnquiryEmailPayload,
} from '../backend/workers/routes/enquiries.ts';
import { SessionContext, type Session } from '../src/context/G01Session.tsx';
import { CabmsProvider } from '../src/context/CabmsContext.tsx';
import { EnquiriesView, type EnquiryManualWorkflowContext } from '../src/views/EnquiriesView.tsx';
import { setApiBase, resetApiBase } from '../src/services/g01Client.ts';
import { createFirebaseFixture } from './support/firebaseTokens.ts';
import { G01_TEST_AUTH, installG01TestAuthFixtures } from './support/g01SyntheticFixtures.ts';
import { waitForReact } from './support/waitForReact.ts';

async function setupEnquiriesDb(): Promise<LocalD1Database> {
  const db = createLocalD1Database() as LocalD1Database;
  const verified = G01_MIGRATION_MANIFEST.map(([name]) => ({
    name,
    bytes: readFileSync(resolve('migrations', name)),
  }));
  const { before, pair, after } = planLocalMigrations(verified);
  for (const m of before) await db.exec(m.bytes.toString('utf8'));
  await db.exec(`BEGIN TRANSACTION;\n${pair[0].bytes.toString('utf8')}\n${pair[1].bytes.toString('utf8')}\nCOMMIT;`);
  for (const m of after) await db.exec(m.bytes.toString('utf8'));
  await db.exec(readFileSync(resolve('migrations', '0023_website_enquiries.sql'), 'utf8'));
  await installG01TestAuthFixtures(db);
  return db;
}

async function seedActivePublishedJobType(
  db: LocalD1Database,
  opts: { workspaceId?: string; jobTypeId?: string; name?: string; code?: string; formId?: string; revisionId?: string; policyId?: string; ruleId?: string } = {}
): Promise<string> {
  const workspaceId = opts.workspaceId ?? 'solarcell';
  const jobTypeId = opts.jobTypeId ?? 'jt_enq';
  const name = opts.name ?? 'Enquiry Job Type';
  const code = opts.code ?? `JT-${jobTypeId.toUpperCase()}`;
  const formId = opts.formId ?? `fd_${jobTypeId}`;
  const revisionId = opts.revisionId ?? `rev_${jobTypeId}`;
  const policyId = opts.policyId ?? `pol_${jobTypeId}`;
  const ruleId = opts.ruleId ?? `rule_${jobTypeId}`;
  const now = new Date().toISOString();

  await db.exec(`
    INSERT OR IGNORE INTO form_definitions (id, workspace_id, brand_id, code, title, category, status, created_by, created_at, updated_at)
    VALUES ('${formId}', '${workspaceId}', '${workspaceId}', '${code}-F', 'Enquiry Safety Form', 'Custom', 'ACTIVE', '${G01_TEST_AUTH.officeStaff.userId}', '${now}', '${now}');
    INSERT OR IGNORE INTO form_revisions (id, workspace_id, form_definition_id, version, status, created_by, created_at, updated_at)
    VALUES ('${revisionId}', '${workspaceId}', '${formId}', '1.0', 'DRAFT', '${G01_TEST_AUTH.officeStaff.userId}', '${now}', '${now}');
    UPDATE form_revisions SET status = 'REVIEW' WHERE id = '${revisionId}' AND status = 'DRAFT';
    UPDATE form_revisions SET status = 'PUBLISHED', approved_by = '${G01_TEST_AUTH.ownerAdmin.userId}', approved_at = '${now}' WHERE id = '${revisionId}' AND status = 'REVIEW';
    UPDATE form_definitions SET published_revision_id = '${revisionId}' WHERE id = '${formId}' AND workspace_id = '${workspaceId}' AND status = 'ACTIVE';
    INSERT OR IGNORE INTO job_types (id, workspace_id, brand_id, code, name, status, created_at, updated_at)
    VALUES ('${jobTypeId}', '${workspaceId}', '${workspaceId}', '${code}', '${name}', 'ACTIVE', '${now}', '${now}');
    INSERT OR IGNORE INTO job_type_compliance_policies (id, job_type_id, version, status, created_by, created_at, updated_at)
    VALUES ('${policyId}', '${jobTypeId}', '1.0', 'DRAFT', '${G01_TEST_AUTH.officeStaff.userId}', '${now}', '${now}');
    INSERT OR IGNORE INTO policy_catalog_form_rules (id, workspace_id, policy_version_id, form_revision_id, required, display_order)
    VALUES ('${ruleId}', '${workspaceId}', '${policyId}', '${revisionId}', 1, 1);
    UPDATE job_type_compliance_policies SET status = 'REVIEW' WHERE id = '${policyId}' AND status = 'DRAFT';
    UPDATE job_type_compliance_policies SET status = 'PUBLISHED', approved_by = '${G01_TEST_AUTH.ownerAdmin.userId}', approved_at = '${now}' WHERE id = '${policyId}' AND status = 'REVIEW';
    UPDATE job_types SET current_policy_version_id = '${policyId}' WHERE id = '${jobTypeId}';
  `);
  return jobTypeId;
}

test('public enquiry intake: routing, validation, spam/auth guard, idempotency, and email hook', async t => {
  const db = await setupEnquiriesDb();
  t.after(() => db.getSqliteHandle().close());

  const dispatched: EnquiryEmailPayload[] = [];
  const env: EnquiriesEnv = {
    DB: db,
    ENVIRONMENT: 'test',
    ENQUIRY_INTAKE_TOKEN: 'secret-intake-token',
  };

  // 1. Missing/invalid intake token -> 401
  const noTokenRes = await handlePublicEnquiryIntake(
    new Request('http://localhost/api/v1/public/enquiries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source_website: 'solarcell.com.au',
        customer_name: 'Alice',
        email: 'alice@example.com',
        phone: '0411222333',
        service_requested: 'Solar battery quote',
      }),
    }),
    env,
    'req_1'
  );
  assert.equal(noTokenRes.status, 401);

  // 2. Honeypot spam guard -> 422
  const spamRes = await handlePublicEnquiryIntake(
    new Request('http://localhost/api/v1/public/enquiries', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Enquiry-Intake-Token': 'secret-intake-token',
      },
      body: JSON.stringify({
        source_website: 'solarcell.com.au',
        customer_name: 'Bot',
        email: 'bot@example.com',
        phone: '0411222333',
        service_requested: 'Buy links',
        website_hp: 'http://spam.invalid',
      }),
    }),
    env,
    'req_2'
  );
  assert.equal(spamRes.status, 422);

  // 3. Unknown workspace -> 422
  const badWsRes = await handlePublicEnquiryIntake(
    new Request('http://localhost/api/v1/public/enquiries', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Enquiry-Intake-Token': 'secret-intake-token',
      },
      body: JSON.stringify({
        workspace_id: 'unknown_ws',
        customer_name: 'Alice',
        email: 'alice@example.com',
        phone: '0411222333',
        service_requested: 'Solar battery quote',
      }),
    }),
    env,
    'req_3'
  );
  assert.equal(badWsRes.status, 422);

  // 4. Valid intake routed by domain + custom email hook
  const validPayload = {
    source_website: 'solarcell.com.au',
    customer_name: 'Alice Nguyen',
    email: 'alice@example.com',
    phone: '0411222333',
    site_address: '10 Solar Ave, Brisbane',
    service_requested: 'Solar battery quote',
    notes: 'Interested in 10kWh battery.',
  };

  const createdRes = await handlePublicEnquiryIntake(
    new Request('http://localhost/api/v1/public/enquiries', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Enquiry-Intake-Token': 'secret-intake-token',
        'Idempotency-Key': 'web-sub-001',
      },
      body: JSON.stringify(validPayload),
    }),
    env,
    'req_4',
    async payload => {
      dispatched.push(payload);
      return { status: 'SENT', messageId: 'msg_live_123' };
    }
  );
  assert.equal(createdRes.status, 201);
  const createdBody = (await createdRes.json()) as {
    enquiry: { id: string; acknowledgement_status: string };
    deduplicated: boolean;
  };
  assert.equal(createdBody.deduplicated, false);
  assert.deepEqual(Object.keys(createdBody.enquiry).sort(), ['acknowledgement_status', 'created_at', 'id', 'status']);
  assert.equal(createdBody.enquiry.acknowledgement_status, 'SENT');
  assert.equal(await db.prepare('SELECT acknowledgement_message_id FROM website_enquiries WHERE id=?').bind(createdBody.enquiry.id).first('acknowledgement_message_id'), 'msg_live_123');
  assert.equal(dispatched.length, 1);

  // 5. Idempotent replay with same key + same payload -> 200 deduplicated minimal receipt (no PII), no second email
  const replayRes = await handlePublicEnquiryIntake(
    new Request('http://localhost/api/v1/public/enquiries', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Enquiry-Intake-Token': 'secret-intake-token',
        'Idempotency-Key': 'web-sub-001',
      },
      body: JSON.stringify(validPayload),
    }),
    env,
    'req_5',
    async payload => {
      dispatched.push(payload);
      return { status: 'SENT', messageId: 'msg_should_not_send' };
    }
  );
  assert.equal(replayRes.status, 200);
  const replayBody = (await replayRes.json()) as { enquiry: Record<string, unknown>; deduplicated: boolean };
  assert.equal(replayBody.deduplicated, true);
  assert.equal(replayBody.enquiry.id, createdBody.enquiry.id);
  assert.deepEqual(Object.keys(replayBody.enquiry).sort(), [
    'acknowledgement_status',
    'created_at',
    'id',
    'status',
  ]);
  for (const piiKey of ['customer_name', 'email', 'phone', 'site_address', 'notes', 'service_requested', 'matched_customer_id']) {
    assert.equal(Object.hasOwn(replayBody.enquiry, piiKey), false, `idempotency replay must omit ${piiKey}`);
  }
  assert.equal(dispatched.length, 1);

  // 5b. Recent fingerprint duplicate replay (without Idempotency-Key) -> 200 deduplicated minimal receipt (no stored PII)
  const fpReplayRes = await handlePublicEnquiryIntake(
    new Request('http://localhost/api/v1/public/enquiries', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Enquiry-Intake-Token': 'secret-intake-token',
      },
      body: JSON.stringify({
        source_website: 'solarcell.com.au',
        customer_name: 'Alice Nguyen',
        email: 'alice@example.com',
        phone: '0400000000',
        site_address: '10 Solar Ave, Brisbane',
        service_requested: 'Solar battery quote',
      }),
    }),
    env,
    'req_5b',
    async payload => {
      dispatched.push(payload);
      return { status: 'SENT', messageId: 'msg_should_not_send_fp' };
    }
  );
  assert.equal(fpReplayRes.status, 200);
  const fpReplayBody = (await fpReplayRes.json()) as { enquiry: Record<string, unknown>; deduplicated: boolean };
  assert.equal(fpReplayBody.deduplicated, true);
  assert.equal(fpReplayBody.enquiry.id, createdBody.enquiry.id);
  assert.deepEqual(Object.keys(fpReplayBody.enquiry).sort(), [
    'acknowledgement_status',
    'created_at',
    'id',
    'status',
  ]);
  for (const piiKey of ['customer_name', 'email', 'phone', 'site_address', 'notes', 'service_requested', 'matched_customer_id']) {
    assert.equal(Object.hasOwn(fpReplayBody.enquiry, piiKey), false, `fingerprint replay must omit ${piiKey}`);
  }
  assert.equal(dispatched.length, 1);

  // 6. Idempotency key reused with different payload -> 409
  const conflictRes = await handlePublicEnquiryIntake(
    new Request('http://localhost/api/v1/public/enquiries', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Enquiry-Intake-Token': 'secret-intake-token',
        'Idempotency-Key': 'web-sub-001',
      },
      body: JSON.stringify({ ...validPayload, service_requested: 'Different service' }),
    }),
    env,
    'req_6'
  );
  assert.equal(conflictRes.status, 409);

  const changedPhone = await handlePublicEnquiryIntake(
    new Request('http://localhost/api/v1/public/enquiries', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Enquiry-Intake-Token': 'secret-intake-token',
        'Idempotency-Key': 'web-sub-001',
      },
      body: JSON.stringify({ ...validPayload, phone: '0401111199' }),
    }), env, 'req_6_phone',
  );
  assert.equal(changedPhone.status, 409);

  const concurrentPayload = { ...validPayload, email: 'concurrent@example.invalid' };
  let acknowledgements = 0;
  const submitConcurrent = () => handlePublicEnquiryIntake(
    new Request('http://localhost/api/v1/public/enquiries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Enquiry-Intake-Token': 'secret-intake-token' },
      body: JSON.stringify(concurrentPayload),
    }), env, 'req_concurrent',
    async () => { acknowledgements += 1; return { status: 'SANDBOX_SIMULATED' }; },
  );
  const concurrent = await Promise.all([submitConcurrent(), submitConcurrent()]);
  assert.deepEqual(concurrent.map(response => response.status).sort(), [200, 201]);
  const receipts = await Promise.all(concurrent.map(response => response.json() as Promise<{enquiry: {id: string}}>));
  assert.equal(receipts[0].enquiry.id, receipts[1].enquiry.id);
  assert.equal(acknowledgements, 1);

  // 7. An exception cannot establish non-delivery and must not leak its contents.
  const failEmailRes = await handlePublicEnquiryIntake(
    new Request('http://localhost/api/v1/public/enquiries', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Enquiry-Intake-Token': 'secret-intake-token',
      },
      body: JSON.stringify({
        workspace_id: 'cctv',
        customer_name: 'Bob Smith',
        email: 'bob@example.com',
        phone: '0499888777',
        service_requested: 'CCTV camera install',
      }),
    }),
    env,
    'req_7',
    async () => {
      throw new Error('SMTP relay timeout with qtok_syntheticsecret');
    }
  );
  assert.equal(failEmailRes.status, 201);
  const failEmailBody = (await failEmailRes.json()) as {
    enquiry: { id: string; acknowledgement_status: string };
  };
  assert.equal(failEmailBody.enquiry.acknowledgement_status, 'PENDING');
  const failureDetail = await db.prepare('SELECT acknowledgement_error FROM website_enquiries WHERE id=?').bind(failEmailBody.enquiry.id).first<string>('acknowledgement_error');
  assert.match(failureDetail ?? '', /UNCERTAIN/i);
  assert.doesNotMatch(failureDetail ?? '', /qtok_syntheticsecret/);

  // 8. UNCERTAIN email hook outcome must never coerce to SENT or SANDBOX_SIMULATED
  const uncertainEmailRes = await handlePublicEnquiryIntake(
    new Request('http://localhost/api/v1/public/enquiries', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Enquiry-Intake-Token': 'secret-intake-token',
      },
      body: JSON.stringify({
        workspace_id: 'smart_home',
        customer_name: 'Uncertain Client',
        email: 'uncertain@example.com',
        phone: '0488777666',
        service_requested: 'Smart blind integration',
      }),
    }),
    env,
    'req_8',
    async () => ({
      status: 'UNCERTAIN',
      messageId: 'msg_uncertain_504',
      error: '504 Gateway Timeout',
    })
  );
  assert.equal(uncertainEmailRes.status, 201);
  const uncertainBody = (await uncertainEmailRes.json()) as {
    enquiry: {
      id: string;
      acknowledgement_status: string;
    };
    acknowledgement_outcome?: string;
  };
  assert.equal(uncertainBody.acknowledgement_outcome, 'UNCERTAIN');
  assert.equal(uncertainBody.enquiry.acknowledgement_status, 'PENDING');
  assert.notEqual(uncertainBody.enquiry.acknowledgement_status, 'SENT');
  assert.notEqual(uncertainBody.enquiry.acknowledgement_status, 'SANDBOX_SIMULATED');
  assert.deepEqual(Object.keys(uncertainBody.enquiry).sort(), ['acknowledgement_status', 'created_at', 'id', 'status']);
  const uncertainStored = await db.prepare('SELECT acknowledgement_message_id, acknowledgement_error FROM website_enquiries WHERE id=?')
    .bind(uncertainBody.enquiry.id).first<{ acknowledgement_message_id: string; acknowledgement_error: string }>();
  assert.equal(uncertainStored?.acknowledgement_message_id, 'msg_uncertain_504');
  assert.match(uncertainStored?.acknowledgement_error ?? '', /UNCERTAIN/i);

  const uncertainAudit = await db
    .prepare(
      `SELECT event_type, details_json FROM website_enquiry_audit_events
       WHERE workspace_id = 'smart_home' AND enquiry_id = ? AND event_type = 'ACK_EMAIL_FAILED'`
    )
    .bind(uncertainBody.enquiry.id)
    .first<{ event_type: string; details_json: string }>();
  assert.ok(uncertainAudit);
  assert.equal(JSON.parse(uncertainAudit.details_json).outcome, 'UNCERTAIN');

  // 9. End-to-end Worker enquiryEmailHook + emailService HTTPS relay 504 timeout preserves UNCERTAIN cleanly
  await db.exec(
    `UPDATE workspace_provider_configs SET smtp_transport_mode = 'http_relay' WHERE workspace_id = 'smart_home'`
  );
  const worker = createWorker();
  const workerEnv: EmailEnv = {
    DB: db,
    ENVIRONMENT: 'test',
    EMAIL_RELAY_URL: 'https://relay.example.invalid/send',
    EMAIL_RELAY_API_KEY: 'secret-relay-key',
    EMAIL_FETCH_OVERRIDE: async () => new Response('Gateway Timeout', { status: 504 }),
  };
  const workerRes = await worker.fetch(
    new Request('http://localhost/api/v1/public/enquiries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspace_id: 'smart_home',
        customer_name: 'Worker Timeout Client',
        email: 'worker-timeout@example.com',
        phone: '0477666555',
        service_requested: 'Smart lock setup',
      }),
    }),
    workerEnv
  );
  assert.equal(workerRes.status, 201);
  const workerBody = (await workerRes.json()) as {
    enquiry: {
      id: string;
      acknowledgement_status: string;
    };
    acknowledgement_outcome?: string;
  };
  assert.equal(workerBody.acknowledgement_outcome, 'UNCERTAIN');
  assert.equal(workerBody.enquiry.acknowledgement_status, 'PENDING');
  assert.deepEqual(Object.keys(workerBody.enquiry).sort(), ['acknowledgement_status', 'created_at', 'id', 'status']);
  const workerStored = await db.prepare('SELECT acknowledgement_message_id, acknowledgement_error FROM website_enquiries WHERE id=?')
    .bind(workerBody.enquiry.id).first<{ acknowledgement_message_id: string; acknowledgement_error: string }>();
  assert.ok(workerStored?.acknowledgement_message_id);
  assert.match(workerStored.acknowledgement_error, /UNCERTAIN/i);
  const deliveryRow = await db
    .prepare('SELECT status FROM email_deliveries WHERE workspace_id = ? AND id = ?')
    .bind('smart_home', workerStored.acknowledgement_message_id)
    .first<{ status: string }>();
  assert.equal(deliveryRow?.status, 'UNCERTAIN');

  // Provider accepted but delivery bookkeeping failed: the Worker must not report a confirmed failure.
  let providerCalls=0; const prepare=db.prepare.bind(db); let inject=true;
  db.prepare=(sql:string)=>{
    const statement=prepare(sql);
    if(inject && sql.includes('UPDATE email_deliveries')) {
      inject=false; const bind=statement.bind.bind(statement);
      statement.bind=(...args:unknown[])=>{const bound=bind(...args);bound.run=async()=>{throw new Error('synthetic bookkeeping error with qtok_secret')};return bound;};
    }
    return statement;
  };
  const acceptedEnv:EmailEnv={...workerEnv,EMAIL_FETCH_OVERRIDE:async()=>{providerCalls++;return Response.json({id:'synthetic-accepted'})}};
  const acceptedRes=await worker.fetch(new Request('http://localhost/api/v1/public/enquiries',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({workspace_id:'smart_home',customer_name:'Bookkeeping Fixture',email:'bookkeeping@example.invalid',phone:'0400123456',service_requested:'Fixture service'})}),acceptedEnv);
  assert.equal(acceptedRes.status,201);const acceptedBody=await acceptedRes.json() as {enquiry:{id:string;acknowledgement_status:string};acknowledgement_outcome:string};
  assert.equal(providerCalls,1);assert.equal(acceptedBody.acknowledgement_outcome,'UNCERTAIN');assert.equal(acceptedBody.enquiry.acknowledgement_status,'PENDING');
  const storedError=await db.prepare('SELECT acknowledgement_error FROM website_enquiries WHERE id=?').bind(acceptedBody.enquiry.id).first<string>('acknowledgement_error');
  assert.doesNotMatch(storedError || '',/qtok_secret/);
});

test('public website intake dispatches through the configured relay once and persists its receipt', async t => {
  const db = await setupEnquiriesDb();
  t.after(() => db.getSqliteHandle().close());
  await db.prepare("UPDATE workspace_provider_configs SET smtp_transport_mode='http_relay' WHERE workspace_id='solarcell'").run();
  let calls = 0;
  let sentPayload: Record<string, unknown> | undefined;
  const worker = createWorker();
  const env: EmailEnv = {
    DB: db,
    ENVIRONMENT: 'test',
    EMAIL_RELAY_URL: 'https://relay.example.invalid/send',
    EMAIL_RELAY_API_KEY: 'fixture-relay-secret',
    EMAIL_FETCH_OVERRIDE: async (_input, init) => {
      calls++;
      sentPayload = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({ id: 'relay-message-fixture' });
    },
  };
  const submit = () => worker.fetch(new Request('http://localhost/api/v1/public/enquiries', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'relay-dispatch-once' },
    body: JSON.stringify({ workspace_id: 'solarcell', customer_name: 'Relay Fixture',
      email: 'relay-fixture@example.invalid', phone: '0400123000', service_requested: 'Synthetic relay verification' }),
  }), env);

  const created = await submit();
  assert.equal(created.status, 201);
  const createdBody = await created.json() as { enquiry: { id: string; acknowledgement_status: string } };
  assert.equal(createdBody.enquiry.acknowledgement_status, 'SENT');
  assert.equal(calls, 1);
  assert.deepEqual(sentPayload?.to, ['Relay Fixture <relay-fixture@example.invalid>']);
  assert.match(String(sentPayload?.subject), new RegExp(createdBody.enquiry.id));
  const delivery = await db.prepare(`SELECT status, provider_message_id FROM email_deliveries
    WHERE workspace_id='solarcell' AND id=?`).bind(
      await db.prepare('SELECT acknowledgement_message_id FROM website_enquiries WHERE id=?')
        .bind(createdBody.enquiry.id).first('acknowledgement_message_id')
    ).first<{ status: string; provider_message_id: string }>();
  assert.equal(delivery?.status, 'SENT');
  assert.equal(delivery?.provider_message_id, 'relay-message-fixture');

  const replay = await submit();
  assert.equal(replay.status, 200);
  assert.equal(calls, 1, 'an idempotent replay must not dispatch another acknowledgement');
});

test('intake remembers alternate keys across dismissal and scopes raw keys by channel', async t => {
  const db = await setupEnquiriesDb();
  t.after(() => db.getSqliteHandle().close());
  const fixture = await createFirebaseFixture();
  const actor = G01_TEST_AUTH.officeStaff;
  const token = await fixture.token(actor.uid, actor.email);
  const auth = createAuthenticationService(fixture.transport);
  const env: EnquiriesEnv = { DB: db, ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test' };
  const payload = { workspace_id: 'solarcell', customer_name: 'Replay Fixture', email: 'replay@example.invalid',
    phone: '0410000123', service_requested: 'Synthetic fixture' };
  const body = (key: string, data = payload) => ({
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify(data),
  });
  const post = (key: string, data = payload) => handlePublicEnquiryIntake(
    new Request('http://localhost/api/v1/public/enquiries', body(key, data)), env, 'req_public');
  const first = await post('shared-key');
  assert.equal(first.status, 201);
  const { enquiry: original } = await first.json();
  const manual = await handleEnquiries(new Request('http://localhost/api/v1/workspaces/solarcell/website-enquiries',
    body('shared-key', { ...payload, email: 'manual@example.invalid' })),
    env, 'solarcell', undefined, undefined, 'req_manual', auth);
  assert.equal(manual.status, 201);
  assert.notEqual((await manual.json()).enquiry.id, original.id);
  assert.equal((await post('alternate-key')).status, 200);
  const dismissal = await handleEnquiries(new Request('http://localhost/dismiss', {
    method: 'POST', headers: { Authorization: `Bearer ${token}` },
  }), env, 'solarcell', original.id, 'dismiss', 'req_dismiss', auth);
  assert.equal(dismissal.status, 200);
  const replay = await post('alternate-key');
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).enquiry.id, original.id);
  assert.equal((await post('alternate-key', { ...payload, phone: '0410000333' })).status, 409);
});

test('an interrupted enquiry claim stays uncertain without invoking the provider again', async t => {
  const db = await setupEnquiriesDb();
  t.after(() => db.getSqliteHandle().close());
  const env: EnquiriesEnv = { DB: db, ENVIRONMENT: 'test' };
  let calls = 0;
  let start!: () => void;
  let finish!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const blocked = new Promise<void>(resolve => { finish = resolve; });
  const post = () => handlePublicEnquiryIntake(new Request('http://localhost/api/v1/public/enquiries', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'held-ack' },
    body: JSON.stringify({
      workspace_id: 'solarcell', customer_name: 'Held fixture', email: 'held@example.invalid',
      phone: '0410000222', service_requested: 'Synthetic fixture',
    }),
  }), env, 'req_held', async () => {
    calls++;
    start();
    await blocked;
    return { status: 'UNCERTAIN' };
  });
  const first = post();
  try {
    await Promise.race([started, first.then(() => assert.fail('Enquiry completed before the provider was reached'))]);
    const claimed = await db.prepare(`SELECT a.enquiry_id, a.delivery_id, a.claim_id
       FROM website_enquiry_acknowledgement_operations a JOIN email_deliveries d
       ON d.workspace_id=a.workspace_id AND d.id=a.delivery_id
       WHERE a.state='CLAIMED' AND d.category='ENQUIRY_REPLY'`)
      .first<{ enquiry_id: string; delivery_id: string; claim_id: string }>();
    assert.ok(claimed);
    await db.prepare("UPDATE website_enquiry_acknowledgement_operations SET claimed_at='2020-01-01T00:00:00Z' WHERE enquiry_id=?")
      .bind(claimed.enquiry_id).run();
    const repeated = await post();
    assert.equal(repeated.status, 200);
    assert.equal((await repeated.json()).enquiry.id, claimed.enquiry_id);
    assert.equal(await db.prepare("SELECT state FROM website_enquiry_acknowledgement_operations WHERE enquiry_id=?")
      .bind(claimed.enquiry_id).first('state'), 'UNCERTAIN');
    assert.equal(calls, 1);
    // A same-workspace receipt for another category cannot establish the enquiry outcome.
    await db.prepare("UPDATE email_deliveries SET category='GENERAL', status='SENT' WHERE id=?").bind(claimed.delivery_id).run();
    assert.equal((await post()).status, 200);
    assert.equal(await db.prepare("SELECT state FROM website_enquiry_acknowledgement_operations WHERE enquiry_id=?")
      .bind(claimed.enquiry_id).first('state'), 'UNCERTAIN');
    await db.prepare("UPDATE email_deliveries SET category='ENQUIRY_REPLY', status='FAILED' WHERE id=?").bind(claimed.delivery_id).run();
    const retry = await retryEmailDelivery(db, env, 'solarcell', claimed.delivery_id, 'fixture', 'retry');
    assert.equal(retry.ok, false);
    assert.equal(await db.prepare("SELECT attempt_count FROM email_deliveries WHERE id=?").bind(claimed.delivery_id).first('attempt_count'), 1);
  } finally {
    finish();
    await first;
  }
});

test('enquiry writes roll back when their transition audit cannot be stored', async t => {
  const db = await setupEnquiriesDb();
  t.after(() => db.getSqliteHandle().close());
  const fixture = await createFirebaseFixture();
  const actor = G01_TEST_AUTH.officeStaff;
  const token = await fixture.token(actor.uid, actor.email);
  const env: EnquiriesEnv = { DB: db, ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test' };
  const auth = createAuthenticationService(fixture.transport);
  const intake = () => handlePublicEnquiryIntake(new Request('http://localhost/api/v1/public/enquiries', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'atomic-audit-fixture' },
    body: JSON.stringify({
      workspace_id: 'solarcell', customer_name: 'Atomic fixture lead', email: 'atomic@example.invalid',
      phone: '0410000111', site_address: '17 Audit Street', service_requested: 'Synthetic service',
    }),
  }), env, 'req_atomic_intake');
  const rejectAudit = (event: string) => db.exec(`CREATE TRIGGER reject_audit BEFORE INSERT ON website_enquiry_audit_events
    WHEN NEW.event_type = '${event}' BEGIN SELECT RAISE(ABORT, 'fixture audit unavailable'); END;`);
  const removeAuditFault = () => db.exec('DROP TRIGGER reject_audit');
  await rejectAudit('INTAKE_CREATED');
  await assert.rejects(intake, /fixture audit unavailable/);
  assert.equal(await db.prepare("SELECT id FROM website_enquiries WHERE email='atomic@example.invalid'").first(), null);
  await removeAuditFault();
  const created = await intake();
  assert.equal(created.status, 201);
  const { enquiry } = await created.json() as { enquiry: { id: string } };
  const id = enquiry.id;
  const jobType = await seedActivePublishedJobType(db);
  const action = (name: 'convert' | 'dismiss') => handleEnquiries(new Request(`http://localhost/api/v1/workspaces/solarcell/website-enquiries/${id}/${name}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(name === 'convert' ? { body: JSON.stringify({ customer_mode: 'new', job_type_id: jobType }) } : {}),
  }), env, 'solarcell', id, name, `req_atomic_${name}`, auth);
  const status = () => db.prepare('SELECT status FROM website_enquiries WHERE id = ?').bind(id).first('status');
  for (const [name, event] of [['convert', 'ENQUIRY_CONVERTED'], ['dismiss', 'ENQUIRY_DISMISSED']] as const) {
    await rejectAudit(event);
    await assert.rejects(() => action(name), /fixture audit unavailable/);
    assert.equal(await status(), 'PENDING_REVIEW');
    assert.equal(await db.prepare('SELECT id FROM compliance_jobs WHERE job_type_id = ?').bind(jobType).first(), null);
    assert.equal(await db.prepare("SELECT id FROM customers WHERE email='atomic@example.invalid'").first(), null);
    await removeAuditFault();
  }
  assert.equal((await action('dismiss')).status, 200);
  assert.equal(await status(), 'DISMISSED');
  assert.ok(await db.prepare("SELECT id FROM website_enquiry_audit_events WHERE enquiry_id = ? AND event_type = 'ENQUIRY_DISMISSED'").bind(id).first());
});

test('enquiry lifecycle archive and restore are idempotent, audited, tenant scoped, and hidden by default', async t => {
 const db=await setupEnquiriesDb(); t.after(()=>db.getSqliteHandle().close());
 const fixture=await createFirebaseFixture(), actor=G01_TEST_AUTH.officeStaff, token=await fixture.token(actor.uid,actor.email), authentication=createAuthenticationService(fixture.transport);
 const env:EnquiriesEnv={DB:db,ENVIRONMENT:'test',FIREBASE_PROJECT_ID:'cabms-test'};
 const intake=await handlePublicEnquiryIntake(new Request('http://localhost/api/v1/public/enquiries',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':'life-cycle-1'},body:JSON.stringify({workspace_id:'solarcell',customer_name:'Lifecycle fixture',email:'lifecycle@example.invalid',phone:'0412345678',service_requested:'Synthetic lifecycle'})}),env,'life-intake');
 const {enquiry}=await intake.json() as {enquiry:{id:string}}; const id=enquiry.id;
 const dismiss=await handleEnquiries(new Request('http://localhost/dismiss',{method:'POST',headers:{Authorization:`Bearer ${token}`}}),env,'solarcell',id,'dismiss','life-dismiss',authentication); assert.equal(dismiss.status,200);
 const action=(a:'archive'|'restore',ws='solarcell')=>handleEnquiries(new Request(`http://localhost/api/v1/workspaces/${ws}/enquiries/${id}/${a}`,{method:'POST',headers:{Authorization:`Bearer ${token}`}}),env,ws,id,a,`life-${a}-${Math.random()}`,authentication);
 const spamIntake=await handlePublicEnquiryIntake(new Request('http://localhost/api/v1/public/enquiries',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':'life-cycle-spam'},body:JSON.stringify({workspace_id:'solarcell',customer_name:'Spam lifecycle fixture',email:'lifecycle-spam@example.invalid',phone:'0412345679',service_requested:'Synthetic lifecycle spam'})}),env,'life-spam-intake');
 const {enquiry:spam}=await spamIntake.json() as {enquiry:{id:string}};await db.prepare("UPDATE website_enquiries SET status='SPAM_BLOCKED' WHERE id=?").bind(spam.id).run();
 const spamArchive=()=>handleEnquiries(new Request(`http://localhost/${spam.id}/archive`,{method:'POST',headers:{Authorization:`Bearer ${token}`}}),env,'solarcell',spam.id,'archive','life-spam-archive',authentication);
 assert.equal((await spamArchive()).status,200,'terminal spam enquiries can be archived');
 const unauth=await handleEnquiries(new Request(`http://localhost/${id}/archive`,{method:'POST'}),env,'solarcell',id,'archive','life-unauth',authentication);assert.equal(unauth.status,401);
 const tech=G01_TEST_AUTH.technician,techToken=await fixture.token(tech.uid,tech.email);const denied=await handleEnquiries(new Request(`http://localhost/${id}/archive`,{method:'POST',headers:{Authorization:`Bearer ${techToken}`}}),env,'solarcell',id,'archive','life-tech',authentication);assert.equal(denied.status,403);
 await db.exec("CREATE TRIGGER reject_lifecycle_audit BEFORE INSERT ON website_enquiry_lifecycle_events BEGIN SELECT RAISE(ABORT,'lifecycle audit failure'); END");
 await assert.rejects(()=>action('archive'),/lifecycle audit failure/);
 assert.equal(await db.prepare('SELECT archived_at FROM website_enquiry_lifecycle_state WHERE enquiry_id=?').bind(id).first('archived_at'),null,'audit failure rolls back state insert');
 await db.exec('DROP TRIGGER reject_lifecycle_audit');
 await db.exec("CREATE TRIGGER ignore_lifecycle_audit BEFORE INSERT ON website_enquiry_lifecycle_events BEGIN SELECT RAISE(IGNORE); END");
 await assert.rejects(()=>action('archive'),/CHECK constraint failed/);
 assert.equal(await db.prepare('SELECT archived_at FROM website_enquiry_lifecycle_state WHERE enquiry_id=?').bind(id).first('archived_at'),null,'ignored audit insert rolls back lifecycle state');
 await db.exec('DROP TRIGGER ignore_lifecycle_audit');
 const concurrentArchive=await Promise.all([action('archive'),action('archive')]);assert.ok(concurrentArchive.every(r=>r.status===200||r.status===409));
 const archived=await action('archive');assert.equal(archived.status,200);assert.ok((await archived.json() as any).enquiry.archived_at);
 assert.equal((await action('archive')).status,200); assert.equal(await db.prepare('SELECT COUNT(*) n FROM website_enquiry_lifecycle_events WHERE enquiry_id=?').bind(id).first('n'),1);
 const hidden=await handleEnquiries(new Request('http://localhost/list',{headers:{Authorization:`Bearer ${token}`}}),env,'solarcell',undefined,undefined,'life-list',authentication); assert.equal((await hidden.json() as any).enquiries.some((e:any)=>e.id===id),false);
 const included=await handleEnquiries(new Request('http://localhost/list?archived=only',{headers:{Authorization:`Bearer ${token}`}}),env,'solarcell',undefined,undefined,'life-only',authentication); assert.equal((await included.json() as any).enquiries.some((e:any)=>e.id===id),true);
 const byStatus=await handleEnquiries(new Request('http://localhost/list?status=DISMISSED&archived=include',{headers:{Authorization:`Bearer ${token}`}}),env,'solarcell',undefined,undefined,'life-status',authentication);const statusBody=await byStatus.json() as any;assert.ok(statusBody.enquiries.some((e:any)=>e.id===id));assert.equal(statusBody.counts.total,2,'counts include archived and spam fixtures');assert.equal(statusBody.counts.archived,2);
 assert.equal((await action('archive','cctv')).status,403);
 const concurrentRestore=await Promise.all([action('restore'),action('restore')]);assert.ok(concurrentRestore.every(r=>r.status===200||r.status===409));
 assert.equal((await action('restore')).status,200);
 assert.equal(await db.prepare('SELECT COUNT(*) n FROM website_enquiry_lifecycle_events WHERE enquiry_id=?').bind(id).first('n'),2);
 const audit=await handleEnquiries(new Request(`http://localhost/${id}/lifecycle-audit?limit=2`,{headers:{Authorization:`Bearer ${token}`}}),env,'solarcell',id,'lifecycle-audit','life-audit',authentication);const auditBody=await audit.json() as {events:Array<Record<string,unknown>>;next_cursor:string|null};assert.equal(auditBody.events.length,2);assert.ok(auditBody.next_cursor);assert.ok(auditBody.events[0]!.actor_user_id);assert.equal(JSON.stringify(auditBody).includes('lifecycle@example.invalid'),false);
 const wrongScope=await handleEnquiries(new Request(`http://localhost/${id}/lifecycle-audit?cursor=${encodeURIComponent(auditBody.next_cursor!)}&limit=2`,{headers:{Authorization:`Bearer ${token}`}}),env,'solarcell',spam.id,'lifecycle-audit','life-audit-wrong-scope',authentication);assert.equal(wrongScope.status,422);
 const page2=await handleEnquiries(new Request(`http://localhost/${id}/lifecycle-audit?cursor=${encodeURIComponent(auditBody.next_cursor!)}&limit=2`,{headers:{Authorization:`Bearer ${token}`}}),env,'solarcell',id,'lifecycle-audit','life-audit-page2',authentication);const page2Body=await page2.json() as {events:Array<Record<string,unknown>>;next_cursor:string|null};assert.equal(page2Body.events.length,2);assert.equal(new Set([...auditBody.events,...page2Body.events].map(e=>e.id)).size,4,'strict source/id cursor ordering does not skip or duplicate tied events');
 const eventId=String(auditBody.events[0]!.id);
 const tie=await db.prepare('SELECT id,created_at,actor_user_id,request_id FROM website_enquiry_lifecycle_events WHERE enquiry_id=? ORDER BY created_at,id LIMIT 1').bind(id).first<any>();assert.ok(tie);
 await db.prepare(`INSERT INTO website_enquiry_audit_events(id,workspace_id,enquiry_id,event_type,actor_user_id,request_id,details_json,created_at) VALUES(?,?,?,'ACK_EMAIL_DISPATCHED',?,?, '{}',?)`).bind(tie.id,'solarcell',id,tie.actor_user_id,tie.request_id,tie.created_at).run();
 let cursor:string|null=null;const traversed:Array<{id:string;event_type:string}>=[];do{const q=new URLSearchParams({limit:'1'});if(cursor)q.set('cursor',cursor);const page=await handleEnquiries(new Request(`http://localhost/${id}/lifecycle-audit?${q}`,{headers:{Authorization:`Bearer ${token}`}}),env,'solarcell',id,'lifecycle-audit',`life-tie-${traversed.length}`,authentication);const body=await page.json() as {events:Array<{id:string;event_type:string}>;next_cursor:string|null};assert.equal(page.status,200);traversed.push(...body.events);cursor=body.next_cursor;}while(cursor);
 assert.equal(traversed.length,6);assert.equal(traversed.filter(e=>e.id===tie.id).length,2,'same ID and timestamp from separate audit sources both appear');assert.equal(new Set(traversed.map(e=>e.event_type)).size,5,'limit-one traversal returns every colliding event once');
 await assert.rejects(()=>db.prepare('UPDATE website_enquiry_lifecycle_events SET request_id=? WHERE id=?').bind('mutated',eventId).run(),/WEBSITE_ENQUIRY_LIFECYCLE_EVENT_IMMUTABLE/);
 await assert.rejects(()=>db.prepare('DELETE FROM website_enquiry_lifecycle_events WHERE id=?').bind(eventId).run(),/WEBSITE_ENQUIRY_LIFECYCLE_EVENT_IMMUTABLE/);
 await assert.rejects(()=>db.prepare('DELETE FROM website_enquiries WHERE id=?').bind(id).run(),/WEBSITE_ENQUIRY_LIFECYCLE_EVENT_IMMUTABLE/,'foreign-key cascade cannot erase lifecycle audit history');
 const preserved=await db.prepare('SELECT status,matched_customer_id,converted_job_id FROM website_enquiries WHERE id=?').bind(id).first<any>();assert.equal(preserved.status,'DISMISSED');assert.equal(preserved.matched_customer_id,null);assert.equal(preserved.converted_job_id,null);
 await db.exec('DROP TRIGGER IF EXISTS workspace_membership_user_admin_update_guard; DROP TRIGGER IF EXISTS workspace_membership_user_admin_delete_guard; DROP TRIGGER IF EXISTS workspace_membership_delete_guard;');
 const racedDatabase=new Proxy(db,{get(target,key){if(key==='batch')return async(statements:any[])=>{if(statements.some(s=>s.query.includes('INSERT INTO website_enquiry_lifecycle_state')))await db.prepare("UPDATE workspace_memberships SET role='technician' WHERE workspace_id=? AND user_id=?").bind('solarcell',actor.userId).run();return db.batch(statements);};const value=(target as any)[key];return typeof value==='function'?value.bind(target):value;}}) as typeof db;
 await db.prepare('DELETE FROM website_enquiry_lifecycle_state WHERE workspace_id=? AND enquiry_id=?').bind('solarcell',id).run();
 const racedEnv={...env,DB:racedDatabase};let revocationBatchCalls=0;const firstRaceDb=new Proxy(db,{get(target,key){if(key==='batch')return async(statements:any[])=>{if(statements.some(s=>s.query.includes('INSERT INTO website_enquiry_lifecycle_state'))){revocationBatchCalls++;assert.equal(await db.prepare('UPDATE workspace_memberships SET role=\'technician\' WHERE workspace_id=? AND user_id=?').bind('solarcell',actor.userId).run().then(r=>r.meta.changes),1);}return db.batch(statements);};const value=(target as any)[key];return typeof value==='function'?value.bind(target):value;}}) as typeof db;
 const revocationRace=await handleEnquiries(new Request(`http://localhost/${id}/archive`,{method:'POST',headers:{Authorization:`Bearer ${token}`}}),{...racedEnv,DB:firstRaceDb},'solarcell',id,'archive','life-revoked-race',authentication);assert.equal(revocationRace.status,409);assert.equal(revocationBatchCalls,1);assert.equal(await db.prepare('SELECT COUNT(*) n FROM website_enquiry_lifecycle_events WHERE enquiry_id=?').bind(id).first('n'),2,'revoked role before initial state batch creates no event');assert.equal(await db.prepare('SELECT COUNT(*) n FROM website_enquiry_lifecycle_state WHERE enquiry_id=?').bind(id).first('n'),0,'revoked role prevents initial state insert');
 await db.prepare("UPDATE workspace_memberships SET role='office_staff' WHERE workspace_id=? AND user_id=?").bind('solarcell',actor.userId).run();
 const establishArchive=await handleEnquiries(new Request(`http://localhost/${id}/archive`,{method:'POST',headers:{Authorization:`Bearer ${token}`}}),env,'solarcell',id,'archive','life-establish-archived',authentication);assert.equal(establishArchive.status,200);assert.equal(await db.prepare('SELECT COUNT(*) n FROM website_enquiry_lifecycle_events WHERE enquiry_id=?').bind(id).first('n'),3);
 const updateRaceDb=new Proxy(db,{get(target,key){if(key==='batch')return async(statements:any[])=>{if(statements.some(s=>s.query.includes('INSERT INTO website_enquiry_lifecycle_state')))await db.prepare("UPDATE workspace_memberships SET role='technician' WHERE workspace_id=? AND user_id=?").bind('solarcell',actor.userId).run();return db.batch(statements);};const value=(target as any)[key];return typeof value==='function'?value.bind(target):value;}}) as typeof db;
 const updateRace=await handleEnquiries(new Request(`http://localhost/${id}/restore`,{method:'POST',headers:{Authorization:`Bearer ${token}`}}),{...env,DB:updateRaceDb},'solarcell',id,'restore','life-revoked-update',authentication);assert.equal(updateRace.status,409);assert.equal(await db.prepare('SELECT COUNT(*) n FROM website_enquiry_lifecycle_events WHERE enquiry_id=?').bind(id).first('n'),3,'revoked role before existing-state update creates no unaudited transition');
 await db.prepare("UPDATE workspace_memberships SET role='office_staff' WHERE workspace_id=? AND user_id=?").bind('solarcell',actor.userId).run();
 await db.exec('DROP TABLE website_enquiry_lifecycle_events; DROP TABLE website_enquiry_lifecycle_state;');
 const unavailable=await handleEnquiries(new Request('http://localhost/list',{headers:{Authorization:`Bearer ${token}`}}),env,'solarcell',undefined,undefined,'life-storage-missing',authentication);assert.equal(unavailable.status,503,'missing lifecycle schema fails closed');
});

test('enquiry list does not disclose a nonzero archived count when membership is revoked before summary', async t => {
 const db=await setupEnquiriesDb(); t.after(()=>db.getSqliteHandle().close());
 const fixture=await createFirebaseFixture(),actor=G01_TEST_AUTH.officeStaff,token=await fixture.token(actor.uid,actor.email),authentication=createAuthenticationService(fixture.transport);
 const env:EnquiriesEnv={DB:db,ENVIRONMENT:'test',FIREBASE_PROJECT_ID:'cabms-test'};
 const intake=await handlePublicEnquiryIntake(new Request('http://localhost/api/v1/public/enquiries',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':'archive-count-revocation'},body:JSON.stringify({workspace_id:'solarcell',customer_name:'Revocation archive count fixture',email:'archive-count@example.invalid',phone:'0412345680',service_requested:'Synthetic lifecycle'})}),env,'archive-count-intake');
 const {enquiry}=await intake.json() as {enquiry:{id:string}};const id=enquiry.id;
 assert.equal((await handleEnquiries(new Request(`http://localhost/${id}/dismiss`,{method:'POST',headers:{Authorization:`Bearer ${token}`}}),env,'solarcell',id,'dismiss','archive-count-dismiss',authentication)).status,200);
 assert.equal((await handleEnquiries(new Request(`http://localhost/${id}/archive`,{method:'POST',headers:{Authorization:`Bearer ${token}`}}),env,'solarcell',id,'archive','archive-count-archive',authentication)).status,200);
 const before=await db.prepare('SELECT COUNT(*) n FROM website_enquiry_lifecycle_state WHERE workspace_id=? AND archived_at IS NOT NULL').bind('solarcell').first<number>('n');assert.ok(before!==null && before>=1,'synthetic fixture starts with archived records');
 await db.exec('DROP TRIGGER IF EXISTS workspace_membership_user_admin_update_guard');
 let revoked=false;const raceDb=new Proxy(db,{get(target,key){if(key==='prepare')return (sql:string)=>{if(!revoked&&sql.includes('SELECT COUNT(*) FROM website_enquiry_lifecycle_state')){revoked=true;db.getSqliteHandle().prepare("UPDATE workspace_memberships SET role='technician' WHERE workspace_id=? AND user_id=?").run('solarcell',actor.userId);}return db.prepare(sql);};const value=(target as any)[key];return typeof value==='function'?value.bind(target):value;}}) as typeof db;
 const response=await handleEnquiries(new Request('http://localhost/api/v1/workspaces/solarcell/website-enquiries',{headers:{Authorization:`Bearer ${token}`}}),{...env,DB:raceDb},'solarcell',undefined,undefined,'archive-count-revoked-list',authentication);
 assert.equal(revoked,true,'revocation occurs at the archived summary query after row authorization');assert.equal(response.status,200);
 const body=await response.json() as {counts:{archived:number}};assert.equal(body.counts.archived,0,'revoked membership cannot observe the workspace archived total');
});

test('authenticated enquiries: RBAC, workspace isolation, atomic conversion, and dismiss', async t => {
  const db = await setupEnquiriesDb();
  t.after(() => db.getSqliteHandle().close());

  const fixture = await createFirebaseFixture();
  const authService = createAuthenticationService(fixture.transport);
  const env: EnquiriesEnv = { DB: db, ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test' };

  const officeToken = await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);
  const techToken = await fixture.token(G01_TEST_AUTH.technician.uid, G01_TEST_AUTH.technician.email);

  // Unauthenticated -> 401
  const unauthRes = await handleEnquiries(
    new Request('http://localhost/api/v1/workspaces/solarcell/enquiries'),
    env,
    'solarcell',
    undefined,
    undefined,
    'req_unauth',
    authService
  );
  assert.equal(unauthRes.status, 401);

  // Technician -> 403
  const techRes = await handleEnquiries(
    new Request('http://localhost/api/v1/workspaces/solarcell/enquiries', {
      headers: { Authorization: `Bearer ${techToken}` },
    }),
    env,
    'solarcell',
    undefined,
    undefined,
    'req_tech',
    authService
  );
  assert.equal(techRes.status, 403);

  // Cross-workspace (officeStaff is in solarcell, not cctv) -> 403
  const crossRes = await handleEnquiries(
    new Request('http://localhost/api/v1/workspaces/cctv/enquiries', {
      headers: { Authorization: `Bearer ${officeToken}` },
    }),
    env,
    'cctv',
    undefined,
    undefined,
    'req_cross',
    authService
  );
  assert.equal(crossRes.status, 403);

  // Staff create enquiry
  const createRes = await handleEnquiries(
    new Request('http://localhost/api/v1/workspaces/solarcell/enquiries', {
      method: 'POST',
      headers: { Authorization: `Bearer ${officeToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customer_name: 'Claire Evans',
        email: 'claire@example.com',
        phone: '0412000111',
        site_address: '55 Bayview St, Gold Coast',
        service_requested: 'Inverter fault check',
      }),
    }),
    env,
    'solarcell',
    undefined,
    undefined,
    'req_create',
    authService
  );
  assert.equal(createRes.status, 201);
  const created = (await createRes.json()) as { enquiry: { id: string; acknowledgement_status: string } };
  assert.equal(created.enquiry.acknowledgement_status, 'SANDBOX_SIMULATED');

  // Conversion without job_type_id -> 422 and leaves enquiry PENDING_REVIEW
  const missingJtConv = await handleEnquiries(
    new Request(`http://localhost/api/v1/workspaces/solarcell/enquiries/${created.enquiry.id}/convert`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${officeToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ customer_mode: 'new' }),
    }),
    env,
    'solarcell',
    created.enquiry.id,
    'convert',
    'req_conv_missing_jt',
    authService
  );
  assert.equal(missingJtConv.status, 422);
  const stillPending = await db
    .prepare('SELECT status, converted_job_id FROM website_enquiries WHERE id = ?')
    .bind(created.enquiry.id)
    .first<{ status: string; converted_job_id: string | null }>();
  assert.equal(stillPending?.status, 'PENDING_REVIEW');
  assert.equal(stillPending?.converted_job_id, null);

  const jobTypeId = await seedActivePublishedJobType(db, { workspaceId: 'solarcell', jobTypeId: 'jt_auth_conv', name: 'Solar Fault' });

  // Concurrent conversion with valid active published job_type_id: exactly one succeeds (201), one gets 409
  const [c1, c2] = await Promise.all([
    handleEnquiries(
      new Request(`http://localhost/api/v1/workspaces/solarcell/enquiries/${created.enquiry.id}/convert`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${officeToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ customer_mode: 'new', job_type_id: jobTypeId }),
      }),
      env,
      'solarcell',
      created.enquiry.id,
      'convert',
      'req_conv_1',
      authService
    ),
    handleEnquiries(
      new Request(`http://localhost/api/v1/workspaces/solarcell/enquiries/${created.enquiry.id}/convert`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${officeToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ customer_mode: 'new', job_type_id: jobTypeId }),
      }),
      env,
      'solarcell',
      created.enquiry.id,
      'convert',
      'req_conv_2',
      authService
    ),
  ]);
  assert.deepEqual([c1.status, c2.status].sort(), [200, 201]);
  const customerCount = await db
    .prepare("SELECT COUNT(*) AS cnt FROM customers WHERE workspace_id = 'solarcell' AND email = 'claire@example.com'")
    .first<{ cnt: number }>();
  assert.equal(customerCount?.cnt, 1);
  const jobCount = await db
    .prepare("SELECT COUNT(*) AS cnt FROM compliance_jobs WHERE workspace_id = 'solarcell'")
    .first<{ cnt: number }>();
  assert.equal(jobCount?.cnt, 1);

  // Create second enquiry and dismiss it
  const create2Res = await handleEnquiries(
    new Request('http://localhost/api/v1/workspaces/solarcell/enquiries', {
      method: 'POST',
      headers: { Authorization: `Bearer ${officeToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customer_name: 'Dan Test',
        email: 'dan@example.com',
        phone: '0412000222',
        service_requested: 'Roof inspection',
      }),
    }),
    env,
    'solarcell',
    undefined,
    undefined,
    'req_create_2',
    authService
  );
  const created2 = (await create2Res.json()) as { enquiry: { id: string } };

  const dismissRes = await handleEnquiries(
    new Request(`http://localhost/api/v1/workspaces/solarcell/enquiries/${created2.enquiry.id}/dismiss`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${officeToken}` },
    }),
    env,
    'solarcell',
    created2.enquiry.id,
    'dismiss',
    'req_dismiss',
    authService
  );
  assert.equal(dismissRes.status, 200);

  // List verifies counts
  const listRes = await handleEnquiries(
    new Request('http://localhost/api/v1/workspaces/solarcell/enquiries', {
      headers: { Authorization: `Bearer ${officeToken}` },
    }),
    env,
    'solarcell',
    undefined,
    undefined,
    'req_list',
    authService
  );
  assert.equal(listRes.status, 200);
  const listBody = (await listRes.json()) as { counts: { pending: number; converted: number; dismissed: number; total: number } };
  assert.equal(listBody.counts.pending, 0);
  assert.equal(listBody.counts.converted, 1);
  assert.equal(listBody.counts.dismissed, 1);
  assert.equal(listBody.counts.total, 2);
});

test('public intake credentials bind each website to its workspace and fail closed without configuration', async t => {
  const db=await setupEnquiriesDb();t.after(()=>db.getSqliteHandle().close());
  const env:EnquiriesEnv={DB:db,ENVIRONMENT:'production',ENQUIRY_INTAKE_TOKEN_SOLARCELL:'fixture-solar',ENQUIRY_INTAKE_TOKEN_CCTV:'fixture-cctv'};
  const payload={workspace_id:'solarcell',customer_name:'Synthetic intake',email:'fixture-intake@example.invalid',phone:'0400123456',service_requested:'Fixture service'};
  const request=(body:Record<string,unknown>,token:string)=>new Request('http://localhost/api/v1/public/enquiries',{method:'POST',headers:{'Content-Type':'application/json','X-Enquiry-Intake-Token':token},body:JSON.stringify(body)});
  assert.equal((await handlePublicEnquiryIntake(request(payload,'fixture-cctv'),env,'cross-workspace')).status,403);
  assert.equal((await handlePublicEnquiryIntake(request({...payload,source_website:'goldcoastcctv.com.au'},'fixture-solar'),env,'cross-source')).status,403);
  const domainOnly={customer_name:'Synthetic intake',email:'domain-intake@example.invalid',phone:'0400123456',service_requested:'Fixture service'};
  const domainBindings=[
    ['https://solarcell.com.au/contact-us/','fixture-cctv','solarcell.com.au'],
    ['https://www.solarcell.com.au/contact-us/','fixture-cctv','www.solarcell.com.au'],
    ['https://solarcell.au/contact-us/','fixture-cctv','solarcell.au'],
    ['https://www.solarcell.au/contact-us/','fixture-cctv','www.solarcell.au'],
    ['https://goldcoastsmarthomesolutions.com.au/contact-us/','fixture-cctv','goldcoastsmarthomesolutions.com.au'],
    ['https://www.goldcoastsmarthomesolutions.com.au/contact-us/','fixture-cctv','www.goldcoastsmarthomesolutions.com.au'],
    ['https://smarthomesolutions.com.au/contact-us/','fixture-cctv','smarthomesolutions.com.au'],
    ['https://www.smarthomesolutions.com.au/contact-us/','fixture-cctv','www.smarthomesolutions.com.au'],
    ['https://goldcoastcctvsecurity.com.au/contact-us/','fixture-solar','goldcoastcctvsecurity.com.au'],
    ['https://www.goldcoastcctvsecurity.com.au/contact-us/','fixture-solar','www.goldcoastcctvsecurity.com.au'],
    ['https://goldcoastcctv.com.au/contact-us/','fixture-solar','goldcoastcctv.com.au'],
    ['https://www.goldcoastcctv.com.au/contact-us/','fixture-solar','www.goldcoastcctv.com.au'],
  ] as const;
  for (const [source_website,token,label] of domainBindings) {
    assert.equal((await handlePublicEnquiryIntake(request({...domainOnly,source_website},token),env,`domain-binding-${label}`)).status,403,label);
  }
  assert.equal((await handlePublicEnquiryIntake(request(payload,'fixture-solar'),env,'valid')).status,201);
  assert.notEqual((await handlePublicEnquiryIntake(request({...payload,email:'other@example.invalid'},''),{DB:db,ENVIRONMENT:'production'},'missing-config')).status,201);
  assert.notEqual((await handlePublicEnquiryIntake(request({...payload,email:'other@example.invalid'},'same'),{DB:db,ENVIRONMENT:'production',ENQUIRY_INTAKE_TOKEN_SOLARCELL:'same',ENQUIRY_INTAKE_TOKEN_CCTV:'same'},'ambiguous')).status,201);
});

test('authenticated enquiries logs denied access with the stable privacy-safe event name', async t => {
  const db = await setupEnquiriesDb();
  t.after(() => { mock.restoreAll(); db.getSqliteHandle().close(); });
  const fixture = await createFirebaseFixture();
  const authService = createAuthenticationService(fixture.transport);
  const techToken = await fixture.token(G01_TEST_AUTH.technician.uid, G01_TEST_AUTH.technician.email);
  const env: EnquiriesEnv = { DB: db, ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test' };
  const output: string[] = [];
  mock.method(console, 'warn', (value: string) => output.push(value));

  const response = await handleEnquiries(new Request('http://localhost/api/v1/workspaces/solarcell/enquiries', {
    headers: { Authorization: `Bearer ${techToken}` },
  }), env, 'solarcell', undefined, undefined, 'req_00000000-0000-4000-8000-000000000001', authService);

  assert.equal(response.status, 403);
  assert.equal(output.length, 1);
  const entry = JSON.parse(output[0]);
  assert.equal(entry.event, 'ACCESS_DENIED');
  assert.equal(entry.request_id, 'req_00000000-0000-4000-8000-000000000001');
  assert.equal(entry.workspace_id, 'solarcell');
});

test('EnquiriesView UI: enforces technician RBAC and supports create & convert', async t => {
  const db = await setupEnquiriesDb();
  t.after(() => db.getSqliteHandle().close());

  const fixture = await createFirebaseFixture();
  const authService = createAuthenticationService(fixture.transport);
  const env: EnquiriesEnv = { DB: db, ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test' };

  const officeToken = await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);
  const techToken = await fixture.token(G01_TEST_AUTH.technician.uid, G01_TEST_AUTH.technician.email);

  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' });
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  const keys = ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'IS_REACT_ACT_ENVIRONMENT'];
  const saved = new Map(keys.map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const k of keys) {
    Object.defineProperty(globalThis, k, {
      configurable: true,
      writable: true,
      value: k === 'IS_REACT_ACT_ENVIRONMENT' ? true : (dom.window as any)[k],
    });
  }
  t.after(async () => {
    await act(async () => root.unmount());
    mock.restoreAll();
    resetApiBase();
    dom.window.close();
    for (const k of keys) {
      const desc = saved.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete (globalThis as any)[k];
    }
  });

  setApiBase('http://localhost');
  const requestedUrls: string[] = [];
  const startJobContexts: EnquiryManualWorkflowContext[] = [];
  let loseNextConvertResponse = false;
  let customerLookupGate: Promise<void> | undefined;
  mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    requestedUrls.push(`${req.method} ${url.pathname}${url.search}`);
    const enqMatch = /^\/api\/v1\/workspaces\/([^/]+)\/website-enquiries(?:\/([^/]+)\/(convert|dismiss))?$/.exec(url.pathname);
    if (enqMatch) {
      const response = await handleEnquiries(req, env, enqMatch[1], enqMatch[2], enqMatch[3], `req_${crypto.randomUUID().slice(0, 6)}`, authService);
      if (loseNextConvertResponse && enqMatch[3] === 'convert') {
        loseNextConvertResponse = false;
        throw new TypeError('Synthetic transport interruption after conversion commit');
      }
      return response;
    }
    const cjMatch = /^\/api\/v1\/workspaces\/([^/]+)\/compliance-jobs(?:\/([^/]+))?$/.exec(url.pathname);
    if (cjMatch) {
      return handleComplianceJobs(req, env, cjMatch[1], cjMatch[2], `req_${crypto.randomUUID().slice(0, 6)}`, authService);
    }
    const custMatch = /^\/api\/v1\/workspaces\/([^/]+)\/customers(?:\/([^/]+))?$/.exec(url.pathname);
    if (custMatch) {
      await customerLookupGate;
      return handleCustomers(req, env, custMatch[1], custMatch[2], undefined, `req_${crypto.randomUUID().slice(0, 6)}`, authService);
    }
    return new Response('Not Found', { status: 404 });
  });

  // Technician sees Access Denied
  const techSession: Session = {
    profile: {
      user: { id: G01_TEST_AUTH.technician.userId, email: G01_TEST_AUTH.technician.email, display_name: 'Tech' },
      memberships: [{ workspace_id: 'solarcell', name: 'Solarcell', role: 'technician' }],
    },
    workspaceId: 'solarcell',
    selectWorkspace: () => {},
    token: async () => techToken,
    login: async () => {},
    logout: async () => {},
    invalidate: () => {},
    loading: false,
    error: '',
  };

  await act(async () => {
    root.render(
      React.createElement(
        SessionContext.Provider,
        { value: techSession },
        React.createElement(CabmsProvider, null, React.createElement(EnquiriesView))
      )
    );
  });
  assert.match(container.textContent!, /Access Denied|Restricted/i);

  // Office staff creates and converts an enquiry
  const officeSession: Session = {
    profile: {
      user: { id: G01_TEST_AUTH.officeStaff.userId, email: G01_TEST_AUTH.officeStaff.email, display_name: 'Office' },
      memberships: [{ workspace_id: 'solarcell', name: 'Solarcell', role: 'office_staff' }],
    },
    workspaceId: 'solarcell',
    selectWorkspace: () => {},
    token: async () => officeToken,
    login: async () => {},
    logout: async () => {},
    invalidate: () => {},
    loading: false,
    error: '',
  };

  await act(async () => {
    root.render(
      React.createElement(
        SessionContext.Provider,
        { value: officeSession },
        React.createElement(CabmsProvider, null, React.createElement(EnquiriesView, {
          onStartManualWorkflow: context => { startJobContexts.push(context); },
        }))
      )
    );
  });

  await waitForReact(() => assert.match(container.textContent!, /No pending enquiries/));
  const inputs = container.querySelector('form')!.querySelectorAll('input');
  const setVal = (node: HTMLInputElement, value: string) => {
    const propKey = Object.keys(node).find(k => k.startsWith('__reactProps$'))!;
    (node as any)[propKey].onChange({ target: { value } });
  };

  await act(async () => {
    setVal(inputs[0], 'Jordan Lee');
    setVal(inputs[1], 'jordan@example.com');
    setVal(inputs[2], '0412345678');
    setVal(inputs[3], 'Solar panel check');
  });

  await act(async () => {
    container.querySelector('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  });

  await waitForReact(() => assert.match(container.textContent!, /Jordan Lee/));
  assert.match(container.textContent!, /SANDBOX_SIMULATED/);
  const enquiryDate = container.querySelector('time');
  assert.ok(enquiryDate?.dateTime, 'saved enquiry timestamp is exposed as a semantic date');
  assert.ok(!Number.isNaN(Date.parse(enquiryDate.dateTime)), 'saved enquiry date is parseable');
  await act(async () => {
    Array.from(container.querySelectorAll('button')).find(button => button.textContent?.trim() === 'Start Job')?.click();
  });
  const savedEnquiry = db.getSqliteHandle().prepare("SELECT id FROM website_enquiries WHERE customer_name = 'Jordan Lee'").get() as { id: string };
  await waitForReact(() => assert.match(container.textContent!, new RegExp(`Convert Enquiry ${savedEnquiry.id}`)));
  assert.doesNotMatch(container.textContent!, /Use Job Template|Create New Job|Job type/);
  assert.match(container.textContent!, /Convert & Start Job/);
  assert.equal(startJobContexts.length, 0, 'an unconverted enquiry is not handed off as a job');
  assert.equal(await db.prepare("SELECT count(*) AS n FROM compliance_jobs WHERE workspace_id='solarcell'").first<{n:number}>().then(row=>row?.n), 0,
    'opening conversion does not create a job before confirmation');
  await act(async () => {
    Array.from(container.querySelectorAll('button')).find(button => button.textContent?.trim() === 'Cancel')?.click();
  });

  // Save & Start Job saves first and opens the same atomic conversion flow without creating a second job.
  await act(async () => {
    setVal(inputs[0], 'Start Flow Customer');
    setVal(inputs[1], 'start-flow@example.com');
    setVal(inputs[2], '0412345000');
    setVal(inputs[3], 'Roof inspection');
  });
  const confirmButton = () => Array.from(container.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Convert & Start Job')!;
  let releaseCustomerLookup!: () => void;
  const previousCustomerLookups = requestedUrls.filter(url => url.endsWith('/customers')).length;
  customerLookupGate = new Promise(resolve => { releaseCustomerLookup = resolve; });
  try {
    await act(async () => {
      Array.from(container.querySelectorAll('button')).find(button => button.textContent?.includes('Save & Start Job'))?.click();
    });
    await waitForReact(() => assert.match(container.textContent!, /Convert Enquiry/));
    assert.doesNotMatch(container.textContent!, /Use Job Template|Create New Job|Job type/);
    const startFlowEnquiry = db.getSqliteHandle().prepare("SELECT id FROM website_enquiries WHERE customer_name = 'Start Flow Customer'").get() as { id: string };
    assert.equal(await db.prepare("SELECT count(*) AS n FROM compliance_jobs WHERE workspace_id='solarcell'").first<{n:number}>().then(row=>row?.n), 0,
      'Save & Start does not create a job until atomic conversion is confirmed');
    const addressInput = container.querySelector<HTMLInputElement>('input[aria-label="Conversion site address"]')!;
    assert.ok(addressInput, 'a missing site address is requested before conversion');
    await act(async () => { setVal(addressInput, '17 Fixture Street'); });
    await waitForReact(() => {
      assert.equal(requestedUrls.filter(url => url.endsWith('/customers')).length, previousCustomerLookups + 1);
      assert.equal(confirmButton().disabled, false, 'manual conversion does not wait for the optional customer directory lookup');
    });
    assert.equal(requestedUrls.some(url => url.includes('/compliance-jobs?view=creation-options')), false,
      'manual conversion never loads job templates');
    await act(async () => {
      loseNextConvertResponse = true;
      confirmButton().click();
    });
    await waitForReact(() => assert.match(container.textContent!, /CONVERTED_TO_JOB/));
    assert.equal(startJobContexts.length, 1, 'Save & Start hands the manual draft to the workflow after reconciling a lost response');
    const startJobContext = startJobContexts.at(-1)!;
    const firstManualJob = await db.prepare("SELECT workflow_kind,status,job_type_id FROM compliance_jobs WHERE workspace_id='solarcell' AND id=?")
      .bind(startJobContext.jobId).first<{workflow_kind:string;status:string;job_type_id:string|null}>();
    assert.deepEqual({ ...firstManualJob }, { workflow_kind: 'MANUAL', status: 'DRAFT', job_type_id: null });
    assert.equal(startJobContext.jobTypeId, undefined);
    assert.equal(startJobContext.enquiryId, startFlowEnquiry.id);
    assert.ok(requestedUrls.filter(url => url === 'GET /api/v1/workspaces/solarcell/website-enquiries').length >= 2,
      'the uncertain conversion result is reconciled by refetching workspace enquiries');
  } finally {
    await act(async () => { releaseCustomerLookup(); });
  }

  const remainingEnquiry = await db.prepare("SELECT id FROM website_enquiries WHERE status='PENDING_REVIEW' AND workspace_id='solarcell'").first<string>('id');
  assert.ok(remainingEnquiry);
  await act(async () => {
    Array.from(container.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Start Job')!.click();
  });
  assert.doesNotMatch(container.textContent!, /Use Job Template|Create New Job|Job type/);
  assert.equal(container.querySelector('[aria-label="Job type"]'), null);
  const manualAddress = container.querySelector<HTMLInputElement>('[aria-label="Conversion site address"]');
  if (manualAddress) await act(async () => setVal(manualAddress, '18 Fixture Street'));
  const manualSubmit = Array.from(container.querySelectorAll('button')).find(b => b.textContent === 'Convert & Start Job')!;
  assert.equal(manualSubmit.disabled, false);
  const priorRequests = requestedUrls.filter(url => url.startsWith('POST') && url.endsWith('/convert')).length;
  await act(async () => { manualSubmit.click(); manualSubmit.click(); });
  await waitForReact(() => assert.equal(startJobContexts.length, 2));
  assert.equal(requestedUrls.filter(url => url.startsWith('POST') && url.endsWith('/convert')).length, priorRequests + 1);
  const manualContext = startJobContexts.at(-1)!;
  assert.equal(manualContext.jobTypeId, undefined);
  assert.equal(manualContext.enquiryId, remainingEnquiry);
  assert.equal(await db.prepare("SELECT workflow_kind FROM compliance_jobs WHERE id=?").bind(manualContext.jobId).first('workflow_kind'), 'MANUAL');
  assert.equal(await db.prepare("SELECT status FROM compliance_jobs WHERE id=?").bind(manualContext.jobId).first('status'), 'DRAFT');
  const processed = Array.from(container.querySelectorAll('button')).filter(button => button.textContent?.trim() === 'Continue Job');
  assert.equal(processed.length, 2);
  const manualContinue = processed.find(button => button.closest('.cabms-card-subtle')?.textContent?.includes(manualContext.jobId!));
  assert.ok(manualContinue);
  await act(async () => manualContinue.click());
  const continued = startJobContexts.at(-1)!;
  assert.deepEqual([continued.jobId, continued.enquiryId, continued.workspaceId, continued.customerId],
    [manualContext.jobId, manualContext.enquiryId, manualContext.workspaceId, manualContext.customerId],
    'Continue Job hands off the existing linked draft and customer');
  assert.equal(await db.prepare('SELECT site_address FROM compliance_jobs WHERE id=?').bind(continued.jobId).first('site_address'),
    manualContext.siteAddress, 'the reopened job retains the persisted site snapshot');
  assert.equal(requestedUrls.filter(url => url.startsWith('POST') && url.endsWith('/convert')).length, priorRequests + 1);

});

test('P1 #1 regression: enquiry conversion persists real customer & compliance job records atomically and rejects invalid/missing job_type_id', async t => {
  const db = await setupEnquiriesDb();
  t.after(() => db.getSqliteHandle().close());

  const fixture = await createFirebaseFixture();
  const authService = createAuthenticationService(fixture.transport);
  const env: EnquiriesEnv = { DB: db, ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test' };
  const officeToken = await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);

  // Seed a published form revision, active job type, and published policy in solarcell, plus an un-published draft job type
  await seedActivePublishedJobType(db, { workspaceId: 'solarcell', jobTypeId: 'jt_enq', name: 'Enquiry Job Type' });
  const now = new Date().toISOString();
  await db.exec(`
    INSERT INTO job_types (id, workspace_id, brand_id, code, name, status, created_at, updated_at)
    VALUES ('jt_draft_only', 'solarcell', 'solarcell', 'JT-DRAFT', 'Draft Job Type', 'ACTIVE', '${now}', '${now}');
    INSERT INTO job_type_compliance_policies (id, job_type_id, version, status, created_by, created_at, updated_at)
    VALUES ('pol_draft_only', 'jt_draft_only', '1.0', 'DRAFT', '${G01_TEST_AUTH.officeStaff.userId}', '${now}', '${now}');
    UPDATE job_types SET current_policy_version_id = 'pol_draft_only' WHERE id = 'jt_draft_only';
  `);
  await seedActivePublishedJobType(db, { workspaceId: 'cctv', jobTypeId: 'jt_other_ws', name: 'CCTV Job Type' });

  const intake = await handlePublicEnquiryIntake(
    new Request('http://localhost/api/v1/public/enquiries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspace_id: 'solarcell',
        source_website: 'https://solarcell.example.invalid',
        customer_name: 'Atomic Convert Customer',
        email: 'atomic@example.invalid',
        phone: '0411222333',
        site_address: '100 Solar Rd, Brisbane QLD',
        service_requested: 'Battery Install',
      }),
    }),
    env,
    'req_enq_intake'
  );
  assert.equal(intake.status, 201);
  const { enquiry } = (await intake.json()) as { enquiry: { id: string } };

  // Missing, invalid, draft, or cross-workspace job_type_id must be rejected with 422 and leave enquiry PENDING_REVIEW
  for (const [label, body] of [
    ['missing', { customer_mode: 'new' }],
    ['invalid', { customer_mode: 'new', job_type_id: 'jt_nonexistent' }],
    ['draft', { customer_mode: 'new', job_type_id: 'jt_draft_only' }],
    ['cross_workspace', { customer_mode: 'new', job_type_id: 'jt_other_ws' }],
  ] as const) {
    const res = await handleEnquiries(
      new Request(`http://localhost/api/v1/workspaces/solarcell/website-enquiries/${enquiry.id}/convert`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${officeToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      env,
      'solarcell',
      enquiry.id,
      'convert',
      `req_enq_bad_${label}`,
      authService
    );
    assert.equal(res.status, 422, `${label} job_type_id must return 422`);
    const enqRow = await db
      .prepare('SELECT status, converted_job_id FROM website_enquiries WHERE id = ?')
      .bind(enquiry.id)
      .first<{ status: string; converted_job_id: string | null }>();
    assert.equal(enqRow?.status, 'PENDING_REVIEW', `${label}: enquiry remains PENDING_REVIEW`);
    assert.equal(enqRow?.converted_job_id, null, `${label}: converted_job_id remains null`);
    const custCnt = await db.prepare(`SELECT COUNT(*) AS cnt FROM customers WHERE email = 'atomic@example.invalid'`).first<{ cnt: number }>();
    assert.equal(custCnt?.cnt, 0, `${label}: no orphan customer created`);
  }

  // Valid conversion creates real customer + brand affiliation + compliance_job + compliance_requirements
  const goodConv = await handleEnquiries(
    new Request(`http://localhost/api/v1/workspaces/solarcell/website-enquiries/${enquiry.id}/convert`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${officeToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ customer_mode: 'new', job_type_id: 'jt_enq' }),
    }),
    env,
    'solarcell',
    enquiry.id,
    'convert',
    'req_enq_good_conv',
    authService
  );
  assert.equal(goodConv.status, 201);
  const convData = (await goodConv.json()) as { customer_id: string; job_id: string; enquiry: { converted_job_id: string; status: string } };
  assert.ok(convData.customer_id);
  assert.ok(convData.job_id);
  assert.equal(convData.enquiry.status, 'CONVERTED_TO_JOB');
  assert.equal(convData.enquiry.converted_job_id, convData.job_id);

  const persistedCust = await db.prepare(`SELECT id, myob_customer_id, sync_status FROM customers WHERE workspace_id = 'solarcell' AND id = ?`).bind(convData.customer_id).first<{ id: string; myob_customer_id: string; sync_status: string }>();
  assert.ok(persistedCust);
  assert.match(persistedCust.myob_customer_id, /^MYOB-SBX-/);

  const affiliation = await db
    .prepare(`SELECT customer_id, workspace_id, brand_id FROM customer_brand_affiliations WHERE customer_id = ? AND brand_id = 'solarcell'`)
    .bind(convData.customer_id)
    .first<{ customer_id: string; workspace_id: string; brand_id: string }>();
  assert.ok(affiliation);
  assert.equal(affiliation.workspace_id, 'solarcell');

  const persistedJob = await db.prepare(`SELECT id, status, title, brand_id FROM compliance_jobs WHERE workspace_id = 'solarcell' AND id = ?`).bind(convData.job_id).first<{ id: string; status: string; title: string; brand_id: string | null }>();
  assert.ok(persistedJob);
  assert.equal(persistedJob.status, 'OPEN');
  assert.equal(persistedJob.brand_id, 'solarcell', 'conversion pins the validated job type brand onto the typed job');

  const reqCount = await db
    .prepare(`SELECT COUNT(*) AS cnt FROM compliance_requirements WHERE workspace_id = 'solarcell' AND job_id = ?`)
    .bind(convData.job_id)
    .first<{ cnt: number }>();
  assert.equal(reqCount?.cnt, 1);
});

test('public enquiry intake rejects oversized request bodies with 413', async t => {
  const db = await setupEnquiriesDb();
  t.after(() => db.getSqliteHandle().close());
  const env: EnquiriesEnv = {
    DB: db,
    ENVIRONMENT: 'test',
    ENQUIRY_INTAKE_TOKEN: 'secret-intake-token',
  };
  const oversized = JSON.stringify({
    workspace_id: 'solarcell',
    customer_name: 'Oversized',
    email: 'oversized@example.invalid',
    phone: '0411222333',
    service_requested: 'Solar',
    notes: 'x'.repeat(70 * 1024),
  });
  const res = await handlePublicEnquiryIntake(
    new Request('http://localhost/api/v1/public/enquiries', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Enquiry-Intake-Token': 'secret-intake-token',
      },
      body: oversized,
    }),
    env,
    'req_oversized'
  );
  assert.equal(res.status, 413);
});

test('enquiry deduplication preserves distinct site addresses and same-key replay', async t => {
 const db=await setupEnquiriesDb();t.after(()=>db.getSqliteHandle().close());const env:EnquiriesEnv={DB:db,ENVIRONMENT:'test',ENQUIRY_INTAKE_TOKEN:'fixture-secret'};
 const payload={source_website:'solarcell.com.au',customer_name:'Synthetic Person',email:'unique-enquiry@example.invalid',phone:'0411222333',service_requested:'Synthetic service'};
 const submit=(key:string,site:string)=>handlePublicEnquiryIntake(new Request('http://localhost/api/v1/public/enquiries',{method:'POST',headers:{'Content-Type':'application/json','X-Enquiry-Intake-Token':'fixture-secret','Idempotency-Key':key},body:JSON.stringify({...payload,site_address:site})}),env,`req-${key}`,async()=>({status:'SENT',messageId:'synthetic'}));
 const first=await submit('site-a','10 Solar Street'),second=await submit('site-b','20 Solar Street');assert.equal(first.status,201);assert.equal(second.status,201,'a different site must not be coalesced');
 const a=await first.json() as {enquiry:{id:string}},b=await second.json() as {enquiry:{id:string}};assert.notEqual(a.enquiry.id,b.enquiry.id);const replay=await submit('site-b','20 Solar Street');assert.equal(replay.status,200);assert.equal((await replay.json() as {enquiry:{id:string}}).enquiry.id,b.enquiry.id);
});

test('enquiry intake does not preselect an ambiguous customer match', async t => {
 const db=await setupEnquiriesDb();t.after(()=>db.getSqliteHandle().close());const env:EnquiriesEnv={DB:db,ENVIRONMENT:'test',ENQUIRY_INTAKE_TOKEN:'fixture-secret'};
 for(const [id,email,phone] of [['AMB-A','match-a@example.invalid','0400111111'],['AMB-B','match-b@example.invalid','0400222222']]) await db.prepare(`INSERT INTO customers(id,workspace_id,myob_customer_id,name,contact_person,email,phone,billing_address,sync_status,created_at,updated_at) VALUES(?,'solarcell',?,'Fixture','Fixture',?,?, 'Fixture','SYNCED','2026','2026')`).bind(id,`myob-${id}`,email,phone).run();
 const req=new Request('http://localhost/api/v1/public/enquiries',{method:'POST',headers:{'Content-Type':'application/json','X-Enquiry-Intake-Token':'fixture-secret'},body:JSON.stringify({source_website:'solarcell.com.au',customer_name:'Ambiguous Fixture',email:'match-a@example.invalid',phone:'0400222222',site_address:'Fixture road',service_requested:'Synthetic service'})});
 const res=await handlePublicEnquiryIntake(req,env,'req-ambiguous',async()=>({status:'SENT',messageId:'synthetic'}));assert.equal(res.status,201);const body=await res.json() as {enquiry:{id:string}};assert.equal(await db.prepare('SELECT matched_customer_id FROM website_enquiries WHERE id=?').bind(body.enquiry.id).first('matched_customer_id'),null);
});

test('expired enquiry claim before dispatch recovers and old caller cannot send', async t => {
 const db=await setupEnquiriesDb(); t.after(()=>db.getSqliteHandle().close());
 let release!:()=>void, notify!:()=>void;const held=new Promise<void>(r=>release=r), claimed=new Promise<void>(r=>notify=r);let intercepted=false,calls=0;
 const wrapper=new Proxy(db,{get(target,key,receiver){if(key==='batch')return async (statements:any[])=>{const result=await target.batch(statements);if(!intercepted && /SET state = 'CLAIMED', claim_id/.test(statements[0]?.query??'')){intercepted=true;notify();await held;}return result};const x=Reflect.get(target,key,receiver);return typeof x==='function'?x.bind(target):x;}});
 const makeReq=()=>new Request('http://localhost/api/v1/public/enquiries',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':'before-dispatch'},body:JSON.stringify({workspace_id:'solarcell',customer_name:'Recovery Fixture',email:'recovery@example.invalid',phone:'0400222299',service_requested:'Recovery fixture'})});
 const hook=async()=>{calls++;return {status:'SENT' as const,messageId:'synthetic'}};
 const first=handlePublicEnquiryIntake(makeReq(),{DB:wrapper,ENVIRONMENT:'test'},'held-before-dispatch',hook);
 try {await claimed;await db.prepare("UPDATE website_enquiry_acknowledgement_operations SET claimed_at='2020-01-01T00:00:00Z' WHERE state='CLAIMED'").run();
 const second=await handlePublicEnquiryIntake(makeReq(),{DB:db,ENVIRONMENT:'test'},'recovered-before-dispatch',hook);
 assert.equal(second.status,200); assert.equal(await db.prepare("SELECT state FROM website_enquiry_acknowledgement_operations WHERE enquiry_id=?").bind((await second.json()).enquiry.id).first('state'),'SENT');assert.equal(calls,1);
 } finally {release();await first;}
 assert.equal(calls,1,'the superseded request may not dispatch after the claim is reclaimed');
});

test('conversion requires a real address and snapshots a supplied address', async t=>{
 const db=await setupEnquiriesDb();t.after(()=>db.getSqliteHandle().close());await seedActivePublishedJobType(db,{workspaceId:'solarcell',jobTypeId:'jt_address',name:'Address Test'});
 const fixture=await createFirebaseFixture();const auth=createAuthenticationService(fixture.transport);const token=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email);const env:EnquiriesEnv={DB:db,ENVIRONMENT:'test',FIREBASE_PROJECT_ID:'cabms-test'};
 const intake=await handlePublicEnquiryIntake(new Request('http://localhost/api/v1/public/enquiries',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({workspace_id:'solarcell',customer_name:'Address Fixture',email:'address-test@example.invalid',phone:'0400123000',service_requested:'Address fixture'})}),env,'address-intake',async()=>({status:'SENT'}));
 const id=(await intake.json()).enquiry.id; const convert=(site_address?:unknown)=>handleEnquiries(new Request(`http://localhost/api/v1/workspaces/solarcell/website-enquiries/${id}/convert`,{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify({customer_mode:'new',job_type_id:'jt_address',...(site_address===undefined?{}:{site_address})})}),env,'solarcell',id,'convert','address-convert',auth);
 for(const value of [undefined,'  ',123]){assert.equal((await convert(value)).status,422);assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM customers WHERE email=?').bind('address-test@example.invalid').first('n'),0);}
 const ok=await convert('  17 Sample Street, Brisbane  ');assert.equal(ok.status,201);const result=await ok.json();
 assert.equal(await db.prepare('SELECT site_address FROM compliance_jobs WHERE id=?').bind(result.job_id).first('site_address'),'17 Sample Street, Brisbane');
});


test('template and manual enquiry handoffs are atomic and replay-safe across all businesses', async t => {
  const db = await setupEnquiriesDb();
  t.after(() => db.getSqliteHandle().close());
  const firebase = await createFirebaseFixture();
  const worker = createWorker(createAuthenticationService(firebase.transport));
  const env: EnquiriesEnv = { DB: db, ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test' };
  const admin = G01_TEST_AUTH.superAdmin;
  const token = await firebase.token(admin.uid, admin.email);
  const office = G01_TEST_AUTH.officeStaff;
  const officeToken = await firebase.token(office.uid, office.email);
  const post = (ws: string, path: string, body: object, bearer = token) => worker.fetch(new Request(
    `http://localhost/api/v1/workspaces/${ws}/website-enquiries${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
      body: JSON.stringify(body),
    }), env);

  for (const ws of ['solarcell', 'smart_home', 'cctv']) {
    const jobType = await seedActivePublishedJobType(db, { workspaceId: ws, jobTypeId: `jt_entry_${ws}` });
    const baselineId = `baseline_${ws}`;
    const baseline = await worker.fetch(new Request(`http://localhost/api/v1/workspaces/${ws}/compliance-jobs?operation=SET_BASELINE`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': baselineId, 'If-Match': '"0"' },
      body: JSON.stringify({
        brand_id: ws, context_key: 'GENERAL', revision_ids: [`rev_${jobType}`],
        reason: 'Enquiry entry test baseline', approval_reference: 'TEST-BASELINE',
      }),
    }), env);
    assert.ok(baseline.ok, await baseline.clone().text());
    const pinned = (await baseline.json() as { baseline_id: string }).baseline_id;

    for (const kind of ['TYPED', 'MANUAL']) {
      const email = `${ws}-${kind.toLowerCase()}@example.invalid`;
      const intake = await post(ws, '', {
        workspace_id: ws, customer_name: `Fixture ${ws} ${kind}`, email,
        phone: '0411222333', site_address: '17 Fixture Street', service_requested: 'Inspection',
      });
      assert.equal(intake.status, 201, await intake.clone().text());
      const { enquiry } = await intake.json() as { enquiry: { id: string } };
      const path = `/${enquiry.id}/convert`;
      const body = kind === 'MANUAL' ? { workflow_kind: kind, customer_mode: 'new' }
        : { job_type_id: jobType, customer_mode: 'new' };

      if (ws !== 'solarcell') assert.equal((await post(ws, path, body, officeToken)).status, 403);
      if (kind === 'MANUAL') {
        await db.exec("CREATE TRIGGER reject_enquiry_link BEFORE UPDATE OF converted_job_id ON website_enquiries BEGIN SELECT RAISE(ABORT,'TEST_ENQUIRY_LINK_FAILURE'); END");
        try {
          const failed = await post(ws, path, body);
          assert.equal(failed.status, 500);
        } finally {
          await db.exec('DROP TRIGGER reject_enquiry_link');
        }
        assert.equal(await db.prepare('SELECT converted_job_id FROM website_enquiries WHERE id=?').bind(enquiry.id).first('converted_job_id'), null);
        assert.equal(await db.prepare('SELECT count(*) FROM customers WHERE email=?').bind(email).first('count(*)'), 0);
      }

      const responses = await Promise.all([post(ws, path, body), post(ws, path, body)]);
      assert.deepEqual(responses.map(response => response.status).sort(), [200, 201]);
      const payloads = await Promise.all(responses.map(response => response.json())) as Array<{ job_id: string; customer_id: string }>;
      const [{ job_id: job, customer_id: customer }] = payloads;
      assert.equal(payloads[1].job_id, job);
      assert.equal(payloads[1].customer_id, customer);
      const row = await db.prepare('SELECT workflow_kind,status,job_type_id,manual_baseline_id FROM compliance_jobs WHERE workspace_id=? AND id=?')
        .bind(ws, job).first<Record<string, unknown>>();
      assert.deepEqual({ ...row }, kind === 'MANUAL'
        ? { workflow_kind: 'MANUAL', status: 'DRAFT', job_type_id: null, manual_baseline_id: pinned }
        : { workflow_kind: 'TYPED', status: 'OPEN', job_type_id: jobType, manual_baseline_id: null });
      assert.equal(await db.prepare('SELECT matched_customer_id FROM website_enquiries WHERE id=?').bind(enquiry.id).first('matched_customer_id'), customer);
      assert.equal(await db.prepare('SELECT count(*) FROM customers WHERE email=?').bind(email).first('count(*)'), 1);
      if (kind === 'MANUAL') {
        assert.equal(await db.prepare('SELECT customer_id FROM accounting_job_billing_customer WHERE workspace_id=? AND job_id=?')
          .bind(ws, job).first('customer_id'), customer);
      }
      const otherPath = kind === 'MANUAL' ? { job_type_id: jobType } : { workflow_kind: 'MANUAL' };
      const replay = await post(ws, path, otherPath);
      assert.equal(replay.status, 200);
      assert.equal((await replay.json() as { job_id: string }).job_id, job);
    }
    assert.equal(await db.prepare('SELECT count(*) FROM compliance_jobs WHERE workspace_id=?').bind(ws).first('count(*)'), 2);
  }
});
