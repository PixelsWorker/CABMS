import type { Env } from '../../types.ts';
import { createSyntheticDocumentLifecycle, retrieveSyntheticDocumentLifecycle, syntheticDocumentPreviewModeEnabled,
  verifiedSignoffSnapshot } from '../../modules/documents/syntheticDocumentPreview.ts';
import { authorizeWorkspaceAccess, type AuthenticationService } from '../auth.ts';
import { accessDeniedResponse, authenticationRequiredResponse, createProblemResponse, validationErrorResponse } from '../problem.ts';

const adminRoles = new Set(['owner_admin', 'super_admin']);
const reply = (value: unknown, status: number, requestId: string) =>
  Response.json(value, { status, headers: { 'X-Request-Id': requestId, 'Cache-Control': 'no-store' } });

function safeReceipt(receipt: Awaited<ReturnType<typeof createSyntheticDocumentLifecycle>>) {
  return {
    receipt_id: receipt.id,
    workspace_id: receipt.workspace_id,
    job_id: receipt.job_id,
    template_revision_id: receipt.template_revision_id,
    document_type_id: receipt.document_type_id,
    issuer_label: receipt.issuer_label,
    source_sha256: receipt.source_sha256,
    content_sha256: receipt.content_sha256,
    byte_length: receipt.byte_length,
    status: 'PREVIEW_ONLY' as const,
    delivery_eligible: false as const,
    preview_state: receipt.state,
    retention_until_ms: receipt.retention_until_ms,
  };
}

function pdfPreviewError(error: unknown, requestId: string): Response {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as { code: unknown }).code) : '';
  if (code === 'ACCESS_DENIED') return accessDeniedResponse('Synthetic document preview access denied', requestId);
  if (code === 'INVALID_INPUT') return validationErrorResponse('Invalid synthetic preview request', [], requestId);
  if (code === 'REVISION_UNAVAILABLE' || code === 'SIGNOFF_REQUIRED') {
    return createProblemResponse(422, code, 'synthetic-preview-source-unavailable', 'Preview Source Unavailable', 'Select a published compliance revision and a completed signed occurrence in this workspace.', requestId);
  }
  if (code === 'IDEMPOTENCY_CONFLICT') {
    return createProblemResponse(409, code, 'synthetic-preview-idempotency-conflict', 'Preview Request Conflict', 'This idempotency key belongs to different preview content. Start a new preview request.', requestId);
  }
  if (code === 'RECEIPT_UNAVAILABLE') {
    return createProblemResponse(503, code, 'synthetic-preview-receipt-unavailable', 'Preview Receipt Unavailable', 'The synthetic preview receipt could not be verified.', requestId);
  }
  if (code === 'STORAGE_VERIFY_FAILED' || code === 'STORAGE_UNAVAILABLE') {
    return createProblemResponse(503, code, 'synthetic-preview-storage-unavailable', 'Private Preview Storage Unavailable', 'The private synthetic preview could not be verified.', requestId);
  }
  return createProblemResponse(500, 'SYNTHETIC_PREVIEW_FAILED', 'synthetic-preview-failed', 'Synthetic Preview Failed', 'The preview could not be completed.', requestId);
}

/**
 * Private, workspace-scoped synthetic preview API. The route is disabled by
 * default and cannot run in production; it never initiates real issue/delivery.
 */
export async function handleSyntheticDocumentPreviews(
  request: Request,
  env: Env,
  workspaceId: string,
  receiptId: string | undefined,
  action: string | undefined,
  requestId: string,
  authentication: AuthenticationService,
): Promise<Response> {
  if (!syntheticDocumentPreviewModeEnabled(env)) {
    return createProblemResponse(404, 'RESOURCE_NOT_FOUND', 'resource-not-found', 'Not Found', 'Synthetic document previews are unavailable in this environment.', requestId);
  }
  const auth = await authentication.authenticateRequest(env.DB, request, env);
  if (!auth) return authenticationRequiredResponse('Valid staff authentication token is required', requestId);
  const member = await authorizeWorkspaceAccess(env.DB, workspaceId, auth);
  if (!member || !adminRoles.has(member.role)) return accessDeniedResponse('Synthetic document previews require workspace administrator access', requestId);
  if (!env.PRIVATE_EVIDENCE) {
    return createProblemResponse(503, 'PRIVATE_STORAGE_UNAVAILABLE', 'private-storage-unavailable', 'Private Storage Unavailable', 'Private synthetic preview storage is not configured.', requestId);
  }
  const schemaReady = await env.DB.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='synthetic_document_preview_receipts'`).first();
  if (!schemaReady) {
    return createProblemResponse(503, 'PREVIEW_SCHEMA_NOT_READY', 'preview-schema-not-ready', 'Preview Schema Unavailable', 'The proposal-only synthetic preview receipt schema is not installed in this disposable environment.', requestId);
  }

  if (request.method === 'GET' && action === 'options' && !receiptId) {
    const templates = await env.DB.prepare(`SELECT r.id AS template_revision_id, r.version AS template_version,
        t.id AS template_id, t.name AS template_name, d.id AS document_type_id, d.code AS document_type_code,
        d.title AS document_title, o.linked_form_revision_id
      FROM template_revisions r
      JOIN document_templates t ON t.id=r.template_id
      JOIN template_revision_output o ON o.revision_id=r.id AND o.workspace_id=t.workspace_id
      JOIN document_type_catalog d ON d.id=o.document_type_id AND d.workspace_id=t.workspace_id
      WHERE t.workspace_id=? AND t.status='ACTIVE' AND r.status='PUBLISHED'
        AND o.category='Compliance' AND d.status='PUBLISHED'
      ORDER BY d.title,t.name,r.version LIMIT 100`).bind(workspaceId)
      .all<{ template_revision_id: string; template_version: string; template_id: string; template_name: string;
        document_type_id: string; document_type_code: string; document_title: string; linked_form_revision_id: string | null }>();
    const signoffs = await env.DB.prepare(`SELECT j.id AS job_id, j.title AS job_title,
        s.occurrence_key, s.answer_version, s.digest, s.snapshot_json, q.revision_id AS form_revision_id
      FROM compliance_jobs j JOIN compliance_signoffs s ON s.workspace_id=j.workspace_id AND s.job_id=j.id
      JOIN compliance_requirements q ON q.workspace_id=s.workspace_id AND q.job_id=s.job_id AND q.occurrence_key=s.occurrence_key
      WHERE j.workspace_id=? AND j.status='COMPLETED' AND length(s.digest)=64 AND s.digest NOT GLOB '*[^a-f0-9]*'
        AND json_valid(s.snapshot_json)
        AND json_extract(s.snapshot_json,'$.schema_version')=1
        AND json_extract(s.snapshot_json,'$.workspace_id')=s.workspace_id
        AND json_extract(s.snapshot_json,'$.job_id')=s.job_id
        AND json_extract(s.snapshot_json,'$.occurrence_key')=s.occurrence_key
        AND json_extract(s.snapshot_json,'$.answer_version')=s.answer_version
        AND json_extract(s.snapshot_json,'$.form_revision_id')=q.revision_id
        AND NOT EXISTS (SELECT 1 FROM compliance_decisions d WHERE d.workspace_id=s.workspace_id AND d.job_id=s.job_id
          AND d.occurrence_key=s.occurrence_key AND d.kind='WITHDRAW')
        AND NOT EXISTS (SELECT 1 FROM compliance_signoffs newer WHERE newer.workspace_id=s.workspace_id AND newer.job_id=s.job_id
          AND newer.occurrence_key=s.occurrence_key AND newer.answer_version>s.answer_version)
      ORDER BY j.updated_at DESC,j.id,s.occurrence_key,s.answer_version DESC LIMIT 100`).bind(workspaceId)
      .all<{ job_id: string; job_title: string; occurrence_key: string; answer_version: number;
        digest: string; snapshot_json: string; form_revision_id: string }>();
    const verifiedSignoffs = (await Promise.all(signoffs.results.map(async signoff =>
      await verifiedSignoffSnapshot(signoff, { workspace_id: workspaceId, job_id: signoff.job_id,
        occurrence_key: signoff.occurrence_key, answer_version: signoff.answer_version }, signoff.form_revision_id)
        ? signoff : null))).filter((signoff): signoff is NonNullable<typeof signoff> => signoff !== null);
    const signoffChoices = verifiedSignoffs.map(({ job_id, job_title, occurrence_key, answer_version, form_revision_id }) => ({
      job_id, job_title, occurrence_key, answer_version, form_revision_id,
    }));
    const templatesWithChoices = templates.results.map(template => ({
      ...template,
      compatible_signoff_keys: template.linked_form_revision_id
        ? signoffChoices.filter(signoff => signoff.form_revision_id === template.linked_form_revision_id)
          .map(signoff => `${signoff.job_id}\0${signoff.occurrence_key}\0${signoff.answer_version}`)
        : [],
    }));
    return reply({
      workspace_id: workspaceId,
      status: 'SYNTHETIC_PREVIEW_MODE',
      notice: 'Preview only. No legal document is issued and no email or external delivery occurs.',
      published_template_count: templates.results.length,
      verified_signoff_count: signoffChoices.length,
      compatible_pair_count: templatesWithChoices.reduce((sum, template) => sum + template.compatible_signoff_keys.length, 0),
      template_revisions: templatesWithChoices,
      completed_signoffs: signoffChoices,
    }, 200, requestId);
  }

  if (request.method === 'POST' && !receiptId && !action) {
    let body: unknown;
    try { body = await request.json(); } catch { return validationErrorResponse('Invalid JSON', [], requestId); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return validationErrorResponse('Preview request must be an object', [], requestId);
    const input = body as Record<string, unknown>;
    if (typeof input.job_id !== 'string' || typeof input.occurrence_key !== 'string'
      || typeof input.template_revision_id !== 'string' || typeof input.idempotency_key !== 'string'
      || !Number.isSafeInteger(input.answer_version)) return validationErrorResponse('Job, occurrence, published template revision, answer version and idempotency key are required', [], requestId);
    try {
      const receipt = await createSyntheticDocumentLifecycle(env, member, {
        workspace_id: workspaceId,
        job_id: input.job_id,
        occurrence_key: input.occurrence_key,
        answer_version: input.answer_version as number,
        template_revision_id: input.template_revision_id,
        idempotency_key: input.idempotency_key,
      });
      return reply({ ...safeReceipt(receipt), content_path: `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/documents/previews/${encodeURIComponent(receipt.id)}/content` }, 201, requestId);
    } catch (error) { return pdfPreviewError(error, requestId); }
  }

  if (request.method === 'GET' && receiptId && action === 'content' && /^[0-9a-f-]{36}$/.test(receiptId)) {
    try {
      const result = await retrieveSyntheticDocumentLifecycle(env, member, workspaceId, receiptId);
      const pdfBytes = new Uint8Array(result.bytes.byteLength);
      pdfBytes.set(result.bytes);
      return new Response(pdfBytes.buffer, { status: 200, headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': 'inline; filename="synthetic-preview.pdf"',
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Preview-Status': 'PREVIEW_ONLY',
        'X-Preview-SHA256': result.receipt.content_sha256,
        'X-Preview-Retention-Until': String(result.receipt.retention_until_ms),
        'X-Request-Id': requestId,
      } });
    } catch (error) { return pdfPreviewError(error, requestId); }
  }
  return createProblemResponse(404, 'RESOURCE_NOT_FOUND', 'resource-not-found', 'Not Found', 'Synthetic preview endpoint not found.', requestId);
}
