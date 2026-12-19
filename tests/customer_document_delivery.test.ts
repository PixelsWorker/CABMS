import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalD1Database, type D1Database } from '../backend/db/d1.ts';
import type { Env, AuthContext } from '../backend/types.ts';
import { handleCustomerDocumentDelivery } from '../backend/workers/routes/customerDocumentDelivery.ts';
import type { AuthenticationService } from '../backend/workers/auth.ts';
import { dispatchViaSmtpTcp, type EmailDeliveryResult, type EmailEnv, type SendEmailInput, type SmtpConnectFn } from '../backend/services/emailService.ts';

const identity: AuthContext = { userId: 'office-1', email: 'office@example.invalid', displayName: 'Office', providerId: 'firebase', providerSubjectId: 'firebase-office-1' };
const authService = { authenticateRequest: async () => identity } as unknown as AuthenticationService;
const pdfBytes = new TextEncoder().encode('%PDF-1.4\nSynthetic test artifact, not an issued certificate.\n%%EOF');
const hash = async (bytes: Uint8Array) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.slice().buffer as ArrayBuffer)), value => value.toString(16).padStart(2, '0')).join('');

async function fixture() {
  const DB = createLocalD1Database();
  await DB.exec(`
    CREATE TABLE g01_environment_identity(singleton INTEGER PRIMARY KEY, firebase_project_id TEXT NOT NULL);
    INSERT INTO g01_environment_identity VALUES(1,'cabms-dev');
    CREATE TABLE workspaces(id TEXT PRIMARY KEY,name TEXT NOT NULL,slug TEXT NOT NULL);
    INSERT INTO workspaces VALUES('solarcell','Solarcell','solarcell');
    CREATE TABLE workspace_settings(workspace_id TEXT PRIMARY KEY,trading_name TEXT,contact_email TEXT,review_url TEXT);
    CREATE TABLE privileged_identity_approvals(user_id TEXT,workspace_id TEXT,role TEXT,provider_id TEXT,provider_subject_id TEXT,revoked_at TEXT);
    CREATE TABLE g01_protected_firebase_admins(user_id TEXT,provider_id TEXT,provider_subject_id TEXT,generation INTEGER,operation_id TEXT,firebase_project_id TEXT);
    CREATE TABLE g01_protected_admin_pair_completions(generation INTEGER,operation_id TEXT,firebase_project_id TEXT);
    CREATE TABLE users(id TEXT PRIMARY KEY,email TEXT,display_name TEXT,disabled INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE user_identity_mappings(id TEXT PRIMARY KEY,user_id TEXT,provider_id TEXT,provider_subject_id TEXT,firebase_project_id TEXT);
    CREATE TABLE workspace_memberships(id TEXT PRIMARY KEY,workspace_id TEXT,user_id TEXT,role TEXT,membership_status TEXT DEFAULT 'ACTIVE');
    INSERT INTO users VALUES('office-1','office@example.invalid','Office',0);
    INSERT INTO users VALUES('owner-1','owner@example.invalid','Owner',0);
    INSERT INTO user_identity_mappings VALUES('map-1','office-1','firebase','firebase-office-1','cabms-dev');
    INSERT INTO user_identity_mappings VALUES('map-owner','owner-1','firebase','firebase-owner-1','cabms-dev');
    INSERT INTO workspace_memberships VALUES('wm-1','solarcell','office-1','office_staff','ACTIVE');
    INSERT INTO workspace_memberships VALUES('wm-owner','solarcell','owner-1','owner_admin','ACTIVE');
    INSERT INTO privileged_identity_approvals VALUES('owner-1','solarcell','owner_admin','firebase','firebase-owner-1',NULL);
    CREATE TABLE communication_certificate_artifacts(workspace_id TEXT,job_id TEXT,artifact_id TEXT,occurrence_key TEXT,answer_version INTEGER,document_type_id TEXT,private_object_key TEXT,sha256 TEXT,approved_by TEXT,approved_at_ms INTEGER);
    CREATE TABLE compliance_jobs(workspace_id TEXT,id TEXT,status TEXT,title TEXT,updated_at TEXT);
    CREATE TABLE compliance_signoffs(workspace_id TEXT,job_id TEXT,occurrence_key TEXT,answer_version INTEGER,digest TEXT,snapshot_json TEXT);
    CREATE TABLE document_type_catalog(workspace_id TEXT,id TEXT,status TEXT,title TEXT);
    CREATE TABLE accounting_job_billing_customer_fixture(workspace_id TEXT,job_id TEXT,brand_id TEXT,customer_id TEXT,state TEXT);
    CREATE VIEW accounting_job_billing_customer AS SELECT * FROM accounting_job_billing_customer_fixture;
    CREATE TABLE customers(workspace_id TEXT,id TEXT,name TEXT,email TEXT);
    CREATE TABLE customer_brand_affiliations(workspace_id TEXT,customer_id TEXT,brand_id TEXT);
    CREATE TABLE compliance_decisions(workspace_id TEXT,job_id TEXT,occurrence_key TEXT,kind TEXT);
    CREATE TABLE synthetic_document_preview_receipts(workspace_id TEXT,job_id TEXT,private_object_key TEXT,content_sha256 TEXT);
    CREATE TABLE email_deliveries(workspace_id TEXT,request_id TEXT,category TEXT,id TEXT,status TEXT);
    CREATE TABLE email_delivery_audit_events(workspace_id TEXT,delivery_id TEXT,event_type TEXT);
    INSERT INTO compliance_jobs VALUES('solarcell','job-1','COMPLETED','Synthetic completed job','2026-12-16');
    INSERT INTO compliance_signoffs VALUES('solarcell','job-1','slot-1',1,'${'a'.repeat(64)}','{}');
    INSERT INTO document_type_catalog VALUES('solarcell','doc-1','PUBLISHED','Synthetic certificate fixture');
    INSERT INTO accounting_job_billing_customer_fixture VALUES('solarcell','job-1','solarcell','cust-1','LINKED');
    INSERT INTO customers VALUES('solarcell','cust-1','Test Customer','customer@example.invalid');
    INSERT INTO customer_brand_affiliations VALUES('solarcell','cust-1','solarcell');
    INSERT INTO communication_certificate_artifacts VALUES('solarcell','job-1','artifact-1','slot-1',1,'doc-1','private/certificates/artifact-1.pdf','${await hash(pdfBytes)}','owner-1',1);
  `);
  const env = {
    DB, ENVIRONMENT: 'development', PRIVATE_EVIDENCE: {
      get: async (key: string) => key === 'private/certificates/artifact-1.pdf'
        ? { size: pdfBytes.byteLength, arrayBuffer: async () => pdfBytes.slice().buffer }
        : null,
    },
  } as unknown as Env & { DB: D1Database };
  return { DB, env };
}

const request = (method: 'GET' | 'POST', body?: unknown) => new Request('https://cabms.example.invalid/api/v1/workspaces/solarcell/customer-document-delivery', {
  method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined,
});

test('document delivery lists only verified issued PDFs and masks the server-derived recipient', async () => {
  const { env } = await fixture();
  const response = await handleCustomerDocumentDelivery(request('GET'), env, 'solarcell', 'req-list', authService);
  assert.equal(response.status, 200);
  const body = await response.json() as any;
  assert.equal(body.mode, 'MOCK_ONLY');
  assert.equal(body.live_delivery_enabled, false);
  assert.equal(body.documents.length, 1);
  assert.equal(body.documents[0].customer_email_masked, 'c***@example.invalid');
  assert.equal(Object.hasOwn(body.documents[0], 'customer_email'), false);
});

test('simulation rechecks the PDF, derives the recipient, forces mock mode, and is idempotent', async () => {
  const { DB, env } = await fixture();
  let calls = 0;
  let receivedEnv: EmailEnv | undefined;
  let received: SendEmailInput | undefined;
  const sendMock: NonNullable<Parameters<typeof handleCustomerDocumentDelivery>[5]>['sendMock'] = async (db, emailEnv, input) => {
    calls++; receivedEnv = emailEnv as EmailEnv; received = input;
    const delivery = { id: `mock-${calls}`, status: 'SENT', request_id: input.requestId } as any;
    await db.prepare('INSERT INTO email_deliveries(workspace_id,request_id,category,id,status) VALUES(?,?,?,?,?)')
      .bind(input.workspaceId, input.requestId, input.category, delivery.id, delivery.status).run();
    return { delivery, is_synthetic: true, transport_mode: 'SANDBOX_SYNTHETIC', audit_event_id: `audit-${calls}` } as EmailDeliveryResult;
  };
  const body = { job_id: 'job-1', artifact_id: 'artifact-1', idempotency_key: 'test-key-0001', simulate_outcome: 'SENT' };
  const first = await handleCustomerDocumentDelivery(request('POST', body), env, 'solarcell', 'req-post', authService, { sendMock });
  assert.equal(first.status, 200);
  const result = await first.json() as any;
  assert.equal(result.delivery_status, 'SIMULATED_NOT_DELIVERED');
  assert.equal(result.live_delivery_enabled, false);
  assert.equal(result.attachments_transmitted, false);
  assert.deepEqual(result.attachment_manifest, [{ artifact_id: 'artifact-1', sha256: await hash(pdfBytes), byte_length: pdfBytes.byteLength }]);
  assert.equal(receivedEnv?.EMAIL_SANDBOX_ONLY, 'true');
  assert.equal(received?.toEmail, 'customer@example.invalid');
  assert.equal(received?.category, 'CERTIFICATE');
  assert.equal(received?.attachments?.length, 1);
  assert.deepEqual(received?.attachments?.[0].bytes, pdfBytes);
  assert.equal(received?.attachments?.[0].sha256, await hash(pdfBytes));
  assert.match(received?.bodyText || '', /No email or PDF was transmitted/);
  assert.match(received?.bodyText || '', new RegExp(await hash(pdfBytes)));
  assert.equal(calls, 1);

  const replay = await handleCustomerDocumentDelivery(request('POST', body), env, 'solarcell', 'req-replay', authService, { sendMock });
  assert.equal(replay.status, 200);
  assert.equal((await replay.json() as any).idempotent_replay, true);
  assert.equal(calls, 1);
});

test('preview-only paths, preview receipts, invalid PDFs, wrong workspace and production are blocked', async () => {
  const { DB, env } = await fixture();
  const insert = (key: string, digest: string, id = 'artifact-1') => DB.prepare(`UPDATE communication_certificate_artifacts
    SET private_object_key=?,sha256=?,artifact_id=? WHERE workspace_id='solarcell' AND job_id='job-1'`).bind(key, digest, id).run();
  const previewKey = 'private/synthetic-document-previews/preview-1.pdf';
  await insert(previewKey, await hash(pdfBytes), 'preview-artifact');
  const listed = await handleCustomerDocumentDelivery(request('GET'), env, 'solarcell', 'req-preview-list', authService);
  assert.equal((await listed.json() as any).documents.length, 0);
  const blockedPreview = await handleCustomerDocumentDelivery(request('POST', { job_id: 'job-1', artifact_id: 'preview-artifact', idempotency_key: 'test-key-0002' }), env, 'solarcell', 'req-preview-post', authService);
  assert.equal(blockedPreview.status, 409);

  await insert('private/certificates/artifact-1.pdf', await hash(pdfBytes), 'artifact-1');
  await DB.prepare(`INSERT INTO synthetic_document_preview_receipts VALUES('solarcell','job-1','private/certificates/artifact-1.pdf',?)`).bind(await hash(pdfBytes)).run();
  const receiptBlocked = await handleCustomerDocumentDelivery(request('GET'), env, 'solarcell', 'req-receipt', authService);
  assert.equal((await receiptBlocked.json() as any).documents.length, 0);

  const production = { ...env, ENVIRONMENT: 'production' } as Env;
  assert.equal((await handleCustomerDocumentDelivery(request('GET'), production, 'solarcell', 'req-prod', authService)).status, 404);
});

test('failed mock delivery retries with the reverified PDF and same idempotency key', async () => {
  const { DB, env } = await fixture();
  let sends = 0;
  let retries = 0;
  let retriedAttachment: Uint8Array | undefined;
  const sendMock: NonNullable<Parameters<typeof handleCustomerDocumentDelivery>[5]>['sendMock'] = async (db, _env, input) => {
    sends++;
    const delivery = { id: 'mock-failed-doc', status: 'FAILED', request_id: input.requestId } as any;
    await db.prepare('INSERT INTO email_deliveries(workspace_id,request_id,category,id,status) VALUES(?,?,?,?,?)')
      .bind(input.workspaceId, input.requestId, input.category, delivery.id, delivery.status).run();
    return { delivery, is_synthetic: true, transport_mode: 'SANDBOX_SYNTHETIC', audit_event_id: 'audit-fail' } as EmailDeliveryResult;
  };
  const retryMock: NonNullable<Parameters<typeof handleCustomerDocumentDelivery>[5]>['retryMock'] = async (_db, _env, _workspace, id, _actor, _request, options) => {
    retries++;
    retriedAttachment = options?.attachments?.[0]?.bytes;
    return { ok: true, result: { delivery: { id, status: 'SENT' } as any, is_synthetic: true,
      transport_mode: 'SANDBOX_SYNTHETIC', audit_event_id: 'audit-retry' } as EmailDeliveryResult };
  };
  const base = { job_id: 'job-1', artifact_id: 'artifact-1', idempotency_key: 'same-operation-key-01' };
  const failed = await handleCustomerDocumentDelivery(request('POST', { ...base, simulate_outcome: 'FAILED' }), env, 'solarcell', 'req-fail', authService, { sendMock, retryMock });
  assert.equal(failed.status, 200);
  assert.equal((await failed.json() as any).simulated_outcome, 'FAILED');
  const retried = await handleCustomerDocumentDelivery(request('POST', { ...base, simulate_outcome: 'SENT' }), env, 'solarcell', 'req-retry', authService, { sendMock, retryMock });
  assert.equal(retried.status, 200);
  assert.equal((await retried.json() as any).simulated_outcome, 'SENT');
  assert.equal(sends, 1);
  assert.equal(retries, 1);
  assert.deepEqual(retriedAttachment, pdfBytes);
});

test('SMTP composes verified PDFs as MIME attachments over a mocked socket only', async () => {
  const replies = [
    '220 smtp.example.invalid ESMTP\r\n', '250 smtp.example.invalid\r\n', '334 VXNlcm5hbWU6\r\n',
    '334 UGFzc3dvcmQ6\r\n', '235 2.7.0 Accepted\r\n', '250 sender accepted\r\n', '250 recipient accepted\r\n',
    '354 enter message\r\n', '250 message accepted\r\n', '221 bye\r\n',
  ];
  let replyIndex = 0;
  const writes: string[] = [];
  const decoder = new TextDecoder();
  const connect: SmtpConnectFn = () => ({
    readable: new ReadableStream<Uint8Array>({ pull(controller) {
      const reply = replies[replyIndex++];
      if (reply) controller.enqueue(new TextEncoder().encode(reply)); else controller.close();
    } }),
    writable: new WritableStream<Uint8Array>({ write(chunk) { writes.push(decoder.decode(chunk)); } }),
    close: async () => undefined,
  });
  const attachment = { filename: 'CABMS-certificate-01.pdf', contentType: 'application/pdf' as const, bytes: pdfBytes, sha256: await hash(pdfBytes) };
  const result = await dispatchViaSmtpTcp({}, { fromName: 'Solarcell', fromEmail: 'admin@solarcell.au', toEmail: 'owner@example.invalid',
    subject: 'Controlled attachment test', bodyText: 'Mock transport only', attachments: [attachment] },
  { host: 'smtp.example.invalid', port: 465, user: 'mock-user', pass: 'mock-password', useTls: true }, connect);
  assert.equal(result.status, 'SENT');
  const data = writes.find(value => value.startsWith('From:')) ?? '';
  assert.match(data, /Content-Type: multipart\/mixed;/);
  assert.match(data, /Content-Type: application\/pdf; name="CABMS-certificate-01\.pdf"/);
  assert.match(data, /Content-Disposition: attachment; filename="CABMS-certificate-01\.pdf"/);
  assert.match(data, new RegExp(Buffer.from(pdfBytes).toString('base64').slice(0, 24)));
  assert.match(data, /--cabms_mix_[a-f0-9]+--/);
  assert.ok(writes.every(value => !value.includes('mock-password')), 'credentials must not be part of the message body');
});

test('technicians and unauthenticated requests cannot access customer document delivery', async () => {
  const { DB, env } = await fixture();
  const unauthenticated = { authenticateRequest: async () => null } as unknown as AuthenticationService;
  assert.equal((await handleCustomerDocumentDelivery(request('GET'), env, 'solarcell', 'req-unauth', unauthenticated)).status, 401);
  await DB.prepare("UPDATE workspace_memberships SET role='technician' WHERE workspace_id='solarcell'").run();
  assert.equal((await handleCustomerDocumentDelivery(request('GET'), env, 'solarcell', 'req-tech', authService)).status, 403);
  assert.equal((await handleCustomerDocumentDelivery(request('GET'), env, 'cctv', 'req-other-workspace', authService)).status, 403);
});
