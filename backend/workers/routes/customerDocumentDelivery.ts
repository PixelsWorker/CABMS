import type { Env } from '../../types.ts';
import { resolveSenderIdentity, retryEmailDelivery, sendEmail, type EmailAttachment, type EmailEnv } from '../../services/emailService.ts';
import { authorizeWorkspaceAccess, type AuthenticationService } from '../auth.ts';
import { accessDeniedResponse, authenticationRequiredResponse, createProblemResponse, validationErrorResponse } from '../problem.ts';
import { approvedMembership } from '../privilegedApproval.ts';

const maxPdfBytes = 10 * 1024 * 1024;
const json = (value: unknown, status: number, requestId: string) => Response.json(value, {
  status, headers: { 'Cache-Control': 'no-store', 'X-Request-Id': requestId },
});

interface ArtifactRow {
  artifact_id: string;
  job_id: string;
  job_title: string;
  customer_id: string;
  customer_name: string;
  customer_email: string;
  document_type_id: string;
  document_title: string;
  private_object_key: string;
  sha256: string;
  approved_by: string;
  approved_at_ms: number;
}

export interface VerifiedCustomerDocument {
  artifact_id: string;
  job_id: string;
  job_title: string;
  customer_id: string;
  customer_name: string;
  customer_email: string;
  document_type_id: string;
  document_title: string;
  sha256: string;
  byte_length: number;
}

export interface CustomerDocumentDeliveryDependencies {
  sendMock?: typeof sendEmail;
  retryMock?: typeof retryEmailDelivery;
}

interface LoadedCustomerDocument extends VerifiedCustomerDocument {
  privatePdfBytes: Uint8Array;
}

function maskEmail(email: string): string {
  const [local = '', domain = ''] = email.split('@');
  return `${local.slice(0, 1)}${local.length > 1 ? '***' : ''}@${domain}`;
}

async function isSyntheticPreviewReceiptTable(env: Env): Promise<boolean> {
  return !!await env.DB.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='synthetic_document_preview_receipts'").first();
}

async function findVerifiedDocument(env: Env, workspaceId: string, jobId: string, artifactId: string): Promise<LoadedCustomerDocument | null> {
  if (!env.PRIVATE_EVIDENCE) return null;
  const previewReceiptsExist = await isSyntheticPreviewReceiptTable(env);
  const previewExclusion = previewReceiptsExist
    ? `AND NOT EXISTS (SELECT 1 FROM synthetic_document_preview_receipts p
        WHERE p.workspace_id=a.workspace_id AND p.job_id=a.job_id AND p.private_object_key=a.private_object_key
          AND p.content_sha256=a.sha256)`
    : '';
  const row = await env.DB.prepare(`SELECT a.artifact_id,a.job_id,j.title AS job_title,c.id AS customer_id,c.name AS customer_name,
      lower(trim(c.email)) AS customer_email,a.document_type_id,d.title AS document_title,a.private_object_key,a.sha256,
      a.approved_by,a.approved_at_ms
    FROM communication_certificate_artifacts a
    JOIN compliance_jobs j ON j.workspace_id=a.workspace_id AND j.id=a.job_id AND j.status='COMPLETED'
    JOIN compliance_signoffs s ON s.workspace_id=a.workspace_id AND s.job_id=a.job_id
      AND s.occurrence_key=a.occurrence_key AND s.answer_version=a.answer_version
    JOIN document_type_catalog d ON d.workspace_id=a.workspace_id AND d.id=a.document_type_id AND d.status='PUBLISHED'
    JOIN accounting_job_billing_customer b ON b.workspace_id=j.workspace_id AND b.job_id=j.id AND b.state='LINKED'
    JOIN customers c ON c.workspace_id=b.workspace_id AND c.id=b.customer_id
    JOIN customer_brand_affiliations ca ON ca.workspace_id=c.workspace_id AND ca.customer_id=c.id AND ca.brand_id=b.brand_id
    WHERE a.workspace_id=? AND a.job_id=? AND a.artifact_id=? AND a.approved_at_ms>0
      AND length(a.sha256)=64 AND a.sha256 NOT GLOB '*[^0-9a-f]*'
      AND length(trim(c.email)) BETWEEN 3 AND 254 AND instr(c.email,'@')>1
      AND a.private_object_key NOT LIKE 'private/synthetic-document-previews/%'
      AND EXISTS (SELECT 1 FROM workspace_memberships wm JOIN users u ON u.id=wm.user_id AND u.disabled=0
        JOIN user_identity_mappings im ON im.user_id=wm.user_id AND im.provider_id='firebase'
        WHERE wm.workspace_id=a.workspace_id AND wm.user_id=a.approved_by
          AND wm.role IN ('owner_admin','super_admin') AND ${approvedMembership})
      AND NOT EXISTS (SELECT 1 FROM compliance_decisions x WHERE x.workspace_id=s.workspace_id AND x.job_id=s.job_id
        AND x.occurrence_key=s.occurrence_key AND x.kind='WITHDRAW')
      AND NOT EXISTS (SELECT 1 FROM compliance_signoffs newer WHERE newer.workspace_id=s.workspace_id
        AND newer.job_id=s.job_id AND newer.occurrence_key=s.occurrence_key AND newer.answer_version>s.answer_version)
      ${previewExclusion}
    LIMIT 1`).bind(workspaceId, jobId, artifactId).first<ArtifactRow>();
  if (!row || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(row.customer_email)) return null;

  try {
    const object = await env.PRIVATE_EVIDENCE.get(row.private_object_key);
    if (!object || (object.size !== undefined && (object.size <= 0 || object.size > maxPdfBytes))) return null;
    const bytes = new Uint8Array(await object.arrayBuffer());
    if (!bytes.length || bytes.length > maxPdfBytes || new TextDecoder().decode(bytes.subarray(0, 5)) !== '%PDF-') return null;
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), value => value.toString(16).padStart(2, '0')).join('');
    if (digest !== row.sha256) return null;
    const rawText = new TextDecoder().decode(bytes);
    if (/DRAFT\s*[—-]\s*SYNTHETIC DATA|NOT FOR ISSUE|PREVIEW_ONLY/i.test(rawText)) return null;
    return {
      artifact_id: row.artifact_id, job_id: row.job_id, job_title: row.job_title,
      customer_id: row.customer_id, customer_name: row.customer_name, customer_email: row.customer_email,
      document_type_id: row.document_type_id, document_title: row.document_title,
      sha256: row.sha256, byte_length: bytes.byteLength, privatePdfBytes: bytes,
    };
  } catch {
    return null;
  }
}

async function listVerifiedDocuments(env: Env, workspaceId: string): Promise<VerifiedCustomerDocument[]> {
  const rows = await env.DB.prepare(`SELECT a.job_id,a.artifact_id FROM communication_certificate_artifacts a
    JOIN compliance_jobs j ON j.workspace_id=a.workspace_id AND j.id=a.job_id AND j.status='COMPLETED'
    WHERE a.workspace_id=? AND a.approved_at_ms>0 ORDER BY j.updated_at DESC,a.artifact_id LIMIT 100`)
    .bind(workspaceId).all<{ job_id: string; artifact_id: string }>();
  const verified: VerifiedCustomerDocument[] = [];
  for (const row of rows.results) {
    const candidate = await findVerifiedDocument(env, workspaceId, row.job_id, row.artifact_id);
    if (candidate) verified.push(candidate);
  }
  return verified;
}

function safeCandidate(document: VerifiedCustomerDocument) {
  return {
    job_id: document.job_id,
    job_title: document.job_title,
    customer_id: document.customer_id,
    customer_name: document.customer_name,
    customer_email_masked: maskEmail(document.customer_email),
    artifact_id: document.artifact_id,
    document_type_id: document.document_type_id,
    document_title: document.document_title,
    sha256: document.sha256,
    byte_length: document.byte_length,
  };
}

/** Development-only simulated document delivery. Verified PDFs are supplied in memory to the forced mock transport. */
export async function handleCustomerDocumentDelivery(
  request: Request,
  env: Env,
  workspaceId: string,
  requestId: string,
  authentication: AuthenticationService,
  dependencies: CustomerDocumentDeliveryDependencies = {},
): Promise<Response> {
  if (env.ENVIRONMENT !== 'development' && env.ENVIRONMENT !== 'test') {
    return createProblemResponse(404, 'RESOURCE_NOT_FOUND', 'resource-not-found', 'Not Found', 'Customer document delivery is unavailable in this environment.', requestId);
  }
  const auth = await authentication.authenticateRequest(env.DB, request, env);
  if (!auth) return authenticationRequiredResponse('Valid staff authentication token is required', requestId);
  const membership = await authorizeWorkspaceAccess(env.DB, workspaceId, auth);
  if (!membership) return accessDeniedResponse('You do not have access to this workspace', requestId);
  if (membership.role === 'technician') return accessDeniedResponse('Customer document delivery requires office or administrator access', requestId);
  if (!env.PRIVATE_EVIDENCE) return createProblemResponse(503, 'PRIVATE_STORAGE_UNAVAILABLE', 'private-storage-unavailable', 'Private Storage Unavailable', 'Customer document storage is unavailable.', requestId);

  const tablesReady = await env.DB.prepare(`SELECT count(*) AS count FROM sqlite_master WHERE
      (type='table' AND name IN ('communication_certificate_artifacts','compliance_signoffs','document_type_catalog','customers','customer_brand_affiliations','email_deliveries','email_delivery_audit_events'))
      OR (type='view' AND name='accounting_job_billing_customer')`)
    .first<{ count: number }>();
  if ((tablesReady?.count ?? 0) !== 8) return createProblemResponse(503, 'DOCUMENT_SCHEMA_NOT_READY', 'document-schema-not-ready', 'Documents Unavailable', 'Customer issued documents or email audit records are not configured.', requestId);

  if (request.method === 'GET') {
    const documents = await listVerifiedDocuments(env, workspaceId);
    const sender = await resolveSenderIdentity(env.DB, workspaceId);
    return json({ mode: 'MOCK_ONLY', live_delivery_enabled: false,
      sender: { sender_name: sender.sender_name, sender_email: sender.sender_email }, documents: documents.map(safeCandidate),
      blocked_reason: documents.length ? null : 'No verified customer-eligible issued PDF is available. Synthetic preview PDFs are never selectable.' }, 200, requestId);
  }
  if (request.method !== 'POST') return new Response(null, { status: 405 });

  let body: unknown;
  try { body = await request.json(); } catch { return validationErrorResponse('Invalid JSON', [], requestId); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return validationErrorResponse('Request must be an object', [], requestId);
  const input = body as Record<string, unknown>;
  const rawIds = Array.isArray(input.artifact_ids) ? input.artifact_ids
    : typeof input.artifact_id === 'string' ? [input.artifact_id] : null;
  if (typeof input.job_id !== 'string' || !rawIds || rawIds.length < 1 || rawIds.length > 5
    || rawIds.some(id => typeof id !== 'string' || !/^[\w-]{1,160}$/.test(id))
    || new Set(rawIds).size !== rawIds.length
    || typeof input.idempotency_key !== 'string' || !/^[\w-]{8,128}$/.test(input.idempotency_key)
    || (input.simulate_outcome !== undefined && !['SENT','FAILED','UNCERTAIN'].includes(String(input.simulate_outcome)))
    || Object.keys(input).some(key => !['job_id','artifact_id','artifact_ids','idempotency_key','simulate_outcome'].includes(key))) {
    return validationErrorResponse('Choose one to five verified customer PDFs from one completed job and a unique operation key.', [], requestId);
  }
  const documents = await Promise.all(rawIds.map(id => findVerifiedDocument(env, workspaceId, input.job_id as string, id as string)));
  if (documents.some(document => !document)) return createProblemResponse(409, 'CUSTOMER_DOCUMENT_UNAVAILABLE', 'customer-document-unavailable', 'Document Unavailable', 'One or more selected PDFs are not verified customer-eligible issued documents. Preview and synthetic PDFs cannot be delivered.', requestId);
  const selected = documents as LoadedCustomerDocument[];
  const recipient = selected[0];
  if (selected.some(document => document.job_id !== recipient.job_id || document.customer_id !== recipient.customer_id
    || document.customer_email.toLowerCase() !== recipient.customer_email.toLowerCase())) {
    return validationErrorResponse('Selected PDFs must belong to the same job and customer.', [], requestId);
  }
  const manifest = selected.map(document => ({ artifact_id: document.artifact_id, sha256: document.sha256, byte_length: document.byte_length }));
  const manifestHash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(manifest))));
  const operationHash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(
    `${workspaceId}\0${auth.userId}\0${recipient.job_id}\0${Array.from(manifestHash).join(',')}\0${input.idempotency_key}`)));
  const deterministicRequestId = `docmail_${Array.from(operationHash, value => value.toString(16).padStart(2, '0')).join('')}`;
  const existing = await env.DB.prepare(`SELECT id,status FROM email_deliveries WHERE workspace_id=? AND request_id=? AND category='CERTIFICATE' LIMIT 1`)
    .bind(workspaceId, deterministicRequestId).first<{ id: string; status: string }>();
  if (existing?.status === 'SENT') return json({ mode: 'MOCK_ONLY', delivery_status: 'SIMULATED_NOT_DELIVERED', simulated_outcome: 'SENT',
    delivery_id: existing.id, idempotent_replay: true, live_delivery_enabled: false, attachment_manifest: manifest,
    attachments_transmitted: false, note: 'Mock transport accepted the operation; no email or PDF was transmitted.' }, 200, requestId);
  if (existing?.status === 'UNCERTAIN' || existing?.status === 'QUEUED') return createProblemResponse(409, 'DELIVERY_REQUIRES_RECONCILIATION', 'conflict', 'Delivery Requires Reconciliation', 'The previous delivery is uncertain or still in progress and will not be retried automatically.', requestId);

  const attachments: EmailAttachment[] = selected.map((document, index) => ({
    filename: `CABMS-certificate-${String(index + 1).padStart(2, '0')}.pdf`, contentType: 'application/pdf',
    bytes: document.privatePdfBytes, sha256: document.sha256,
  }));
  const outcome = input.simulate_outcome === 'FAILED' || input.simulate_outcome === 'UNCERTAIN' ? input.simulate_outcome : 'SENT';
  let mockResult: Awaited<ReturnType<typeof sendEmail>>;
  try {
    if (existing?.status === 'FAILED') {
      const retry = dependencies.retryMock ?? retryEmailDelivery;
      const retried = await retry(env.DB, { ...env, EMAIL_SANDBOX_ONLY: 'true' } as EmailEnv, workspaceId,
        existing.id, auth.userId, deterministicRequestId, { simulateOutcome: outcome, attachments });
      if (!retried.ok) return createProblemResponse(409, 'DELIVERY_RETRY_REJECTED', 'conflict', 'Delivery Retry Rejected', retried.message, requestId);
      mockResult = retried.result;
    } else {
      const sendMock = dependencies.sendMock ?? sendEmail;
      mockResult = await sendMock(env.DB, { ...env, EMAIL_SANDBOX_ONLY: 'true' } as EmailEnv, {
        workspaceId, category: 'CERTIFICATE', toEmail: recipient.customer_email, toName: recipient.customer_name,
        subject: `[SIMULATED - NOT DELIVERED] ${recipient.document_title} for ${recipient.job_title}`,
        bodyText: ['SIMULATED - NOT DELIVERED. No email or PDF was transmitted.', `Job: ${recipient.job_id}`,
          ...selected.map(document => `Document: ${document.document_title}; sha256=${document.sha256}; bytes=${document.byte_length}`)].join('\n'),
        jobId: recipient.job_id, actorUserId: auth.userId, requestId: deterministicRequestId, simulateOutcome: outcome, attachments,
      });
    }
  } catch {
    return createProblemResponse(503, 'MOCK_DELIVERY_UNAVAILABLE', 'mock-delivery-unavailable', 'Simulation Unavailable', 'The simulated email result could not be recorded.', requestId);
  }
  if (!mockResult.is_synthetic) return createProblemResponse(503, 'MOCK_TRANSPORT_REQUIRED', 'mock-transport-required', 'Simulation Unavailable', 'The mock email transport could not be confirmed.', requestId);
  return json({ mode: 'MOCK_ONLY', delivery_status: 'SIMULATED_NOT_DELIVERED', simulated_outcome: mockResult.delivery.status,
    delivery_id: mockResult.delivery.id, audit_event_id: mockResult.audit_event_id, idempotent_replay: false,
    live_delivery_enabled: false, attachment_manifest: manifest, attachments_transmitted: false,
    note: 'Verified PDFs were passed only to the in-memory mock contract; no email or attachment was transmitted.' }, 200, requestId);
}
