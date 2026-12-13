import type { Env, WorkspaceAuthContext } from '../../types.ts';
import { PdfPreviewError, renderSyntheticPdfPreview, storeSyntheticPdfPreview, type StoredSyntheticPdfPreview } from './pdfPreview.ts';

const SYNTHETIC_ISSUER = 'SYNTHETIC TEST ISSUER (NO LEGAL ENTITY)';
const ALLOWED_PREVIEW_ROLES = new Set(['owner_admin', 'super_admin']);

export function syntheticDocumentPreviewModeEnabled(env: Pick<Env, 'ENVIRONMENT' | 'SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED'>): boolean {
  return env.SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED === 'true'
    && ['test', 'development', 'sandbox'].includes(env.ENVIRONMENT ?? '');
}

export interface SyntheticDocumentPreviewRequest {
  workspace_id: string;
  job_id: string;
  occurrence_key: string;
  answer_version: number;
  template_revision_id: string;
}

export interface RevisionBoundSyntheticPreview extends StoredSyntheticPdfPreview {
  workspace_id: string;
  job_id: string;
  occurrence_key: string;
  answer_version: number;
  template_revision_id: string;
  document_type_id: string;
}

export interface SyntheticDocumentLifecycleRequest extends SyntheticDocumentPreviewRequest {
  idempotency_key: string;
}

export interface SyntheticDocumentReceipt {
  id: string;
  workspace_id: string;
  job_id: string;
  template_revision_id: string;
  document_type_id: string;
  issuer_label: typeof SYNTHETIC_ISSUER;
  source_sha256: string;
  content_sha256: string;
  storage_key: string;
  byte_length: number;
  state: 'READY_FOR_TEST_DELIVERY';
  retention_until_ms: number;
}

interface SyntheticReceiptRow {
  preview_id: string;
  workspace_id: string;
  job_id: string;
  template_revision_id: string;
  document_type_id: string;
  issuer_label: typeof SYNTHETIC_ISSUER;
  source_sha256: string;
  content_sha256: string;
  private_object_key: string;
  byte_length: number;
  state: string;
  retention_until_ms: number;
}

function sha256(bytes: Uint8Array): Promise<string> {
  return crypto.subtle.digest('SHA-256', Uint8Array.from(bytes)).then(hash =>
    Array.from(new Uint8Array(hash), value => value.toString(16).padStart(2, '0')).join(''));
}

function retentionForDocument(code: string, nowMs: number): { policy: string; until: number } {
  const normalized = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const isCotc = normalized.includes('COTC') || normalized.includes('CERTIFICATEOFTEST') || normalized.includes('TESTINGANDCOMPLIANCE');
  const years = isCotc ? 5 : 1;
  const end = new Date(nowMs);
  end.setUTCFullYear(end.getUTCFullYear() + years);
  return { policy: isCotc ? 'COTC_MINIMUM_5_YEARS' : normalized === 'TCA2' ? 'TCA2_MINIMUM_12_MONTHS' : 'DEFAULT_1_YEAR', until: end.getTime() };
}

function complianceTemplateSections(documentCode: string, jobId: string, retentionPolicy: string, contentLines: string[]) {
  const shared = [
    { heading: 'Synthetic issuer and status', lines: [SYNTHETIC_ISSUER, 'NOT APPROVED OR VALID FOR ISSUE', 'NO CUSTOMER DATA OR SIGNATURE IS PRESENT'] },
    { heading: 'Document identity and retention', lines: [
      `Document type: ${documentCode}`, `Job reference: ${jobId}`,
      'Certificate / notice number: [SYNTHETIC REFERENCE]', 'Test date: [NOT POPULATED]',
      `Retention policy: ${retentionPolicy}`,
    ] },
  ];
  const normalized = documentCode.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const specific = normalized === 'TCA2'
    ? [
        { heading: 'Cabler and site details', lines: ['Synthetic cabler: [NOT POPULATED]', 'Customer and site: [SYNTHETIC PLACEHOLDERS]'] },
        { heading: 'Cabling inspected and non-compliance', lines: ['Cabling type and location: [NOT POPULATED]', 'Observed non-compliance: [NOT POPULATED]', 'Applicable requirement: [REVIEW AGAINST APPROVED SOURCE]'] },
        { heading: 'Risk, action and customer acknowledgement', lines: ['Risk and urgency: [NOT POPULATED]', 'Rectification required: [NOT POPULATED]', 'Customer acknowledgement: NOT COLLECTED', 'Related TCA1 / quote reference: [NOT POPULATED]'] },
        { heading: 'TCA2 retention', lines: ['Keep a copy on file for at least 12 months (source template requirement).'] },
      ]
    : [
        { heading: 'Customer, installation and licensed electrician', lines: ['Customer and installation: [SYNTHETIC PLACEHOLDERS]', 'Licensed electrician: [NOT POPULATED]', 'Electrical contractor credentials: [NOT POPULATED]'] },
        { heading: 'Electrical work tested and standards', lines: ['Work and test results: [NOT POPULATED]', 'Standards referenced in supplied form: AS/NZS 3000; AS/NZS 3017; AS/NZS 5033; AS/NZS 4777'] },
        { heading: 'Certification, limitations and sign-off', lines: ['Certification: NOT MADE - SYNTHETIC PREVIEW', 'Limitations: [REVIEW AGAINST APPROVED SOURCE]', 'Electrician and customer signatures: NOT COLLECTED'] },
        { heading: 'CoTC retention', lines: ['Keep a copy on file for at least 5 years (source template requirement).'] },
      ];
  return [
    ...shared,
    ...specific,
    { heading: 'Published template revision text (unexpanded)', lines: contentLines.length ? contentLines : ['No revision text'] },
  ];
}

function canonicalHashInput(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

function isStoredObject(value: unknown): value is { size?: number; arrayBuffer(): Promise<ArrayBuffer> } {
  return !!value && typeof value === 'object' && typeof (value as { arrayBuffer?: unknown }).arrayBuffer === 'function';
}

/**
 * Persist an opt-in synthetic preview receipt in test, development or sandbox.
 * It cannot create an issued document or initiate delivery.
 */
export async function createSyntheticDocumentLifecycle(
  env: Pick<Env, 'DB' | 'ENVIRONMENT' | 'PRIVATE_EVIDENCE' | 'SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED'>,
  actor: WorkspaceAuthContext,
  input: SyntheticDocumentLifecycleRequest,
  options: { now?: () => number } = {},
): Promise<SyntheticDocumentReceipt> {
  if (!syntheticDocumentPreviewModeEnabled(env)) throw new PdfPreviewError('STORAGE_DISABLED');
  const idPattern = /^[A-Za-z0-9_:-]{1,128}$/;
  if (!input || !idPattern.test(input.workspace_id) || !idPattern.test(input.job_id)
    || !idPattern.test(input.occurrence_key) || !idPattern.test(input.template_revision_id)
    || !Number.isSafeInteger(input.answer_version) || input.answer_version < 1
    || typeof input.idempotency_key !== 'string' || !/^[A-Za-z0-9._:-]{16,128}$/.test(input.idempotency_key)) {
    throw new PdfPreviewError('INVALID_INPUT');
  }
  if (!actor || !ALLOWED_PREVIEW_ROLES.has(actor.role) || actor.workspaceId !== input.workspace_id) {
    throw new PdfPreviewError('ACCESS_DENIED');
  }
  const store = env.PRIVATE_EVIDENCE;
  if (!store) throw new PdfPreviewError('STORAGE_UNAVAILABLE');

  const revision = await env.DB.prepare(`SELECT r.id, r.version, r.content, d.id AS document_type_id,
      d.code AS document_type_code, d.title AS document_title
    FROM template_revisions r
    JOIN document_templates t ON t.id=r.template_id
    JOIN template_revision_output o ON o.revision_id=r.id AND o.workspace_id=t.workspace_id
    JOIN document_type_catalog d ON d.id=o.document_type_id AND d.workspace_id=t.workspace_id
    WHERE r.id=? AND t.workspace_id=? AND t.status='ACTIVE' AND r.status='PUBLISHED'
      AND o.category='Compliance' AND d.status='PUBLISHED'`).bind(input.template_revision_id, input.workspace_id)
    .first<{ id: string; version: string; content: string; document_type_id: string; document_type_code: string; document_title: string }>();
  if (!revision) throw new PdfPreviewError('REVISION_UNAVAILABLE');

  const signoff = await env.DB.prepare(`SELECT s.digest, s.snapshot_json FROM compliance_signoffs s
    JOIN compliance_jobs j ON j.workspace_id=s.workspace_id AND j.id=s.job_id AND j.status='COMPLETED'
    WHERE s.workspace_id=? AND s.job_id=? AND s.occurrence_key=? AND s.answer_version=?`)
    .bind(input.workspace_id, input.job_id, input.occurrence_key, input.answer_version)
    .first<{ digest: string; snapshot_json: string }>();
  if (!signoff || !/^[a-f0-9]{64}$/.test(signoff.digest)) throw new PdfPreviewError('SIGNOFF_REQUIRED');

  const contentLines = revision.content.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (contentLines.length > 36 || contentLines.some(line => line.length > 240 || /[\u0000-\u001f\u007f-\uffff]/.test(line))) {
    throw new PdfPreviewError('INVALID_INPUT');
  }
  const source = {
    workspace_id: input.workspace_id, job_id: input.job_id, occurrence_key: input.occurrence_key,
    answer_version: input.answer_version, signoff_digest: signoff.digest,
    template_revision_id: revision.id, template_version: revision.version,
    template_content: revision.content, document_type_id: revision.document_type_id,
    idempotency_key: input.idempotency_key,
  };
  const sourceDigest = await sha256(canonicalHashInput(source));
  const nowMs = (options.now ?? Date.now)();
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new PdfPreviewError('INVALID_INPUT');
  const retention = retentionForDocument(revision.document_type_code, nowMs);
  const bytes = await renderSyntheticPdfPreview({
    title: `SYNTHETIC DOCUMENT: ${revision.document_title}`,
    sections: [
      ...complianceTemplateSections(revision.document_type_code, input.job_id, retention.policy, contentLines),
      { heading: 'Pinned source revision and completed signoff', lines: [
        `Template revision: ${revision.id}`, `Template version: ${revision.version}`,
        `Occurrence: ${input.occurrence_key}`, `Answer version: ${input.answer_version}`,
        `Snapshot digest: ${signoff.digest}`,
      ] },
    ],
  });
  const contentDigest = await sha256(bytes);
  const candidateId = crypto.randomUUID();
  const candidateKey = `private/synthetic-document-previews/${candidateId}.pdf`;
  await env.DB.prepare(`INSERT INTO synthetic_document_preview_receipts
      (preview_id, workspace_id, job_id, occurrence_key, answer_version, template_revision_id,
       document_type_id, idempotency_key, issuer_label, source_sha256, content_sha256,
       private_object_key, byte_length, state, created_by, created_at_ms, retention_policy, retention_until_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'RESERVED', ?, ?, ?, ?)
    ON CONFLICT(workspace_id, idempotency_key) DO NOTHING`)
    .bind(candidateId, input.workspace_id, input.job_id, input.occurrence_key, input.answer_version,
      revision.id, revision.document_type_id, input.idempotency_key, SYNTHETIC_ISSUER, sourceDigest,
      contentDigest, candidateKey, bytes.length, actor.userId, nowMs, retention.policy, retention.until).run();
  const reserved = await env.DB.prepare(`SELECT preview_id, workspace_id, job_id, template_revision_id,
      document_type_id, issuer_label, source_sha256, content_sha256, private_object_key, byte_length,
      state, retention_until_ms
    FROM synthetic_document_preview_receipts WHERE workspace_id=? AND idempotency_key=?`)
    .bind(input.workspace_id, input.idempotency_key)
    .first<SyntheticReceiptRow>();
  if (!reserved) throw new PdfPreviewError('RECEIPT_UNAVAILABLE');
  if (reserved.source_sha256 !== sourceDigest || reserved.content_sha256 !== contentDigest
    || reserved.template_revision_id !== revision.id || reserved.job_id !== input.job_id) {
    throw new PdfPreviewError('IDEMPOTENCY_CONFLICT');
  }
  const existing = await store.get(reserved.private_object_key);
  if (!isStoredObject(existing) || existing.size !== undefined && existing.size !== bytes.length
    || await sha256(new Uint8Array(await existing.arrayBuffer())) !== contentDigest) {
    if (reserved.state !== 'RESERVED') throw new PdfPreviewError('STORAGE_VERIFY_FAILED');
    if (existing) await store.delete(reserved.private_object_key).catch(() => undefined);
    await store.put(reserved.private_object_key, bytes);
  }
  const verified = await store.get(reserved.private_object_key);
  if (!isStoredObject(verified) || verified.size !== undefined && verified.size !== bytes.length
    || await sha256(new Uint8Array(await verified.arrayBuffer())) !== contentDigest) {
    throw new PdfPreviewError('STORAGE_VERIFY_FAILED');
  }
  if (reserved.state === 'RESERVED') {
    await env.DB.prepare(`UPDATE synthetic_document_preview_receipts
      SET state='READY_FOR_TEST_DELIVERY' WHERE preview_id=? AND state='RESERVED' AND content_sha256=?`)
      .bind(reserved.preview_id, contentDigest).run();
  }
  const ready = await env.DB.prepare(`SELECT preview_id, workspace_id, job_id, template_revision_id,
      document_type_id, issuer_label, source_sha256, content_sha256, private_object_key, byte_length,
      state, retention_until_ms FROM synthetic_document_preview_receipts WHERE preview_id=? AND workspace_id=?`)
    .bind(reserved.preview_id, input.workspace_id)
    .first<SyntheticReceiptRow>();
  if (!ready || ready.state !== 'READY_FOR_TEST_DELIVERY') throw new PdfPreviewError('RECEIPT_UNAVAILABLE');
  return {
    id: ready.preview_id, workspace_id: ready.workspace_id, job_id: ready.job_id,
    template_revision_id: ready.template_revision_id, document_type_id: ready.document_type_id,
    issuer_label: ready.issuer_label, source_sha256: ready.source_sha256,
    content_sha256: ready.content_sha256, storage_key: ready.private_object_key,
    byte_length: ready.byte_length, state: 'READY_FOR_TEST_DELIVERY', retention_until_ms: ready.retention_until_ms,
  };
}

/** Authenticated synthetic retrieval. It verifies the private bytes before returning them. */
export async function retrieveSyntheticDocumentLifecycle(
  env: Pick<Env, 'DB' | 'ENVIRONMENT' | 'PRIVATE_EVIDENCE' | 'SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED'>,
  actor: WorkspaceAuthContext,
  workspaceId: string,
  receiptId: string,
): Promise<{ receipt: SyntheticDocumentReceipt; bytes: Uint8Array }> {
  if (!syntheticDocumentPreviewModeEnabled(env)) throw new PdfPreviewError('STORAGE_DISABLED');
  if (!actor || !ALLOWED_PREVIEW_ROLES.has(actor.role) || actor.workspaceId !== workspaceId) throw new PdfPreviewError('ACCESS_DENIED');
  const store = env.PRIVATE_EVIDENCE;
  if (!store) throw new PdfPreviewError('STORAGE_UNAVAILABLE');
  const row = await env.DB.prepare(`SELECT preview_id, workspace_id, job_id, template_revision_id,
      document_type_id, issuer_label, source_sha256, content_sha256, private_object_key, byte_length,
      state, retention_until_ms FROM synthetic_document_preview_receipts
    WHERE preview_id=? AND workspace_id=? AND state='READY_FOR_TEST_DELIVERY'`)
    .bind(receiptId, workspaceId)
    .first<SyntheticReceiptRow>();
  if (!row) throw new PdfPreviewError('RECEIPT_UNAVAILABLE');
  const object = await store.get(row.private_object_key);
  if (!isStoredObject(object)) throw new PdfPreviewError('STORAGE_VERIFY_FAILED');
  const bytes = new Uint8Array(await object.arrayBuffer());
  if (bytes.length !== row.byte_length || await sha256(bytes) !== row.content_sha256) throw new PdfPreviewError('STORAGE_VERIFY_FAILED');
  return { receipt: {
    id: row.preview_id, workspace_id: row.workspace_id, job_id: row.job_id,
    template_revision_id: row.template_revision_id, document_type_id: row.document_type_id,
    issuer_label: row.issuer_label, source_sha256: row.source_sha256,
    content_sha256: row.content_sha256, storage_key: row.private_object_key,
    byte_length: row.byte_length, state: 'READY_FOR_TEST_DELIVERY', retention_until_ms: row.retention_until_ms,
  }, bytes };
}

/**
 * Render and privately store a revision-bound synthetic preview. This helper
 * is not routed by the Worker, refuses non-test environments, creates no
 * delivery record, and always labels the synthetic issuer as unapproved.
 */
export async function createRevisionBoundSyntheticDocumentPreview(
  env: Pick<Env, 'DB' | 'ENVIRONMENT' | 'PRIVATE_EVIDENCE'>,
  actor: WorkspaceAuthContext,
  input: SyntheticDocumentPreviewRequest,
): Promise<RevisionBoundSyntheticPreview> {
  if (env.ENVIRONMENT !== 'test') throw new PdfPreviewError('STORAGE_DISABLED');
  const idPattern = /^[A-Za-z0-9_:-]{1,128}$/;
  if (!input || !idPattern.test(input.workspace_id) || !idPattern.test(input.job_id)
    || !idPattern.test(input.occurrence_key) || !idPattern.test(input.template_revision_id)
    || !Number.isSafeInteger(input.answer_version) || input.answer_version < 1) {
    throw new PdfPreviewError('INVALID_INPUT');
  }
  if (!actor || !ALLOWED_PREVIEW_ROLES.has(actor.role)
    || actor.workspaceId !== input.workspace_id) throw new PdfPreviewError('ACCESS_DENIED');
  const store = env.PRIVATE_EVIDENCE;
  if (!store) throw new PdfPreviewError('STORAGE_UNAVAILABLE');

  const revision = await env.DB.prepare(`SELECT r.id, r.version, r.content, d.id AS document_type_id, d.title AS document_title
    FROM template_revisions r
    JOIN document_templates t ON t.id=r.template_id
    JOIN template_revision_output o ON o.revision_id=r.id AND o.workspace_id=t.workspace_id
    JOIN document_type_catalog d ON d.id=o.document_type_id AND d.workspace_id=t.workspace_id
    WHERE r.id=? AND t.workspace_id=? AND t.status='ACTIVE' AND r.status='PUBLISHED'
      AND o.category='Compliance' AND d.status='PUBLISHED'`).bind(input.template_revision_id, input.workspace_id)
    .first<{ id: string; version: string; content: string; document_type_id: string; document_title: string }>();
  if (!revision) throw new PdfPreviewError('REVISION_UNAVAILABLE');

  const signoff = await env.DB.prepare(`SELECT s.digest FROM compliance_signoffs s
    JOIN compliance_jobs j ON j.workspace_id=s.workspace_id AND j.id=s.job_id AND j.status='COMPLETED'
    WHERE s.workspace_id=? AND s.job_id=? AND s.occurrence_key=? AND s.answer_version=?`)
    .bind(input.workspace_id, input.job_id, input.occurrence_key, input.answer_version)
    .first<{ digest: string }>();
  if (!signoff || !/^[a-f0-9]{64}$/.test(signoff.digest)) throw new PdfPreviewError('SIGNOFF_REQUIRED');

  const contentLines = revision.content.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (contentLines.length > 36 || contentLines.some(line => line.length > 240 || /[\u0000-\u001f\u007f-\uffff]/.test(line))) {
    throw new PdfPreviewError('INVALID_INPUT');
  }
  const preview = await storeSyntheticPdfPreview(env, {
    title: `SYNTHETIC DOCUMENT PREVIEW: ${revision.document_title}`,
    sections: [
      { heading: 'Issuer status', lines: [SYNTHETIC_ISSUER, 'NOT APPROVED FOR ISSUE'] },
      { heading: 'Pinned published revision', lines: [
        `Template revision: ${revision.id}`,
        `Template version: ${revision.version}`,
        `Document type: ${revision.document_type_id}`,
      ] },
      { heading: 'Completed signoff reference', lines: [
        `Job: ${input.job_id}`,
        `Occurrence: ${input.occurrence_key}`,
        `Answer version: ${input.answer_version}`,
        `Snapshot digest: ${signoff.digest}`,
      ] },
      { heading: 'Revision content (unexpanded preview text)', lines: contentLines.length ? contentLines : ['No content'] },
    ],
  });
  return {
    ...preview,
    workspace_id: input.workspace_id,
    job_id: input.job_id,
    occurrence_key: input.occurrence_key,
    answer_version: input.answer_version,
    template_revision_id: revision.id,
    document_type_id: revision.document_type_id,
  };
}
