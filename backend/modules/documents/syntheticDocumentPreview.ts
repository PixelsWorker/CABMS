import type { Env, WorkspaceAuthContext } from '../../types.ts';
import { PdfPreviewError, renderSyntheticPdfPreview, storeSyntheticPdfPreview, type StoredSyntheticPdfPreview } from './pdfPreview.ts';
import { embeddedWorkspaceLogoPng } from './brandLogoPng.ts';

const SYNTHETIC_ISSUER = 'SYNTHETIC TEST ISSUER (NO LEGAL ENTITY)';
const ALLOWED_PREVIEW_ROLES = new Set(['owner_admin', 'super_admin']);
const MAX_STATIC_LOGO_BYTES = 180_000;
const WORKSPACE_BRANDING = {
  solarcell: { theme: 'solarcell' as const, label: 'SOLARCELL', logo: 'solarcell_logo.png' },
  smart_home: { theme: 'smart_home' as const, label: 'GOLD COAST SMART HOME SOLUTIONS', logo: 'gold_coast_smarthome_solutions.png' },
  cctv: { theme: 'cctv' as const, label: 'GOLD COAST CCTV', logo: 'gold_coast_cctv_logo.png' },
} as const;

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
  occurrence_key: string;
  answer_version: number;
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
  const isJsaOrSmoke = normalized === 'JSA' || normalized.includes('JSAASSESSMENT')
    || normalized === 'SMOKE' || normalized === 'SMOKEALARM' || normalized.includes('SMOKEALARMCERTIFICATE');
  const years = isCotc || isJsaOrSmoke ? 5 : 1;
  const end = new Date(nowMs);
  end.setUTCFullYear(end.getUTCFullYear() + years);
  return { policy: isCotc ? 'COTC_MINIMUM_5_YEARS' : isJsaOrSmoke ? 'GENERAL_JOB_RECORD_MINIMUM_5_YEARS' : normalized === 'TCA2' ? 'TCA2_MINIMUM_12_MONTHS' : 'DEFAULT_1_YEAR', until: end.getTime() };
}

interface PreviewAnswerField { key: string; label: string; type: string; section: string; value: string; }
interface PreviewSection { heading: string; lines?: string[]; table?: { columns: string[]; rows: string[][] }; }

// Keep each answer table within the PDF renderer's row limit.
const SAVED_ANSWER_ROWS_PER_SECTION = 32;
const MAX_PUBLISHED_FORM_FIELDS = 64;
const NON_TEXT_ANSWER_TYPES = new Set(['PHOTO', 'FILE', 'SIGNATURE']);

function pdfFormLabel(label: string): string {
  // The grouped form schemas use these characters in names and headings.
  return label.replaceAll('\u2014', '-').replaceAll('\u00d7', 'x');
}

function complianceFamily(normalized: string): string {
  if (normalized.includes('COTC') || normalized.includes('CERTIFICATEOFTEST')
    || normalized.includes('TESTINGANDCOMPLIANCE')) return 'Electrical testing and compliance';
  if (normalized === 'TCA1' || normalized.includes('TCA1TELECOMMUNICATION')) return 'TCA1 cabling advice';
  if (normalized === 'TCA2' || normalized.includes('TCA2NONCOMPLIANCE')) return 'TCA2 cabling non-compliance notice';
  if (normalized === 'JSA' || normalized === 'JSA001' || normalized.includes('JSARISKASSESSMENT')) return 'Job safety analysis';
  if (normalized === 'SMOKE' || normalized === 'SMOKEALARM'
    || normalized.includes('SMOKEALARMCERTIFICATE')) return 'Smoke alarm compliance';
  return 'Compliance document';
}

function complianceTemplateSections(documentCode: string, workspaceId: string, jobId: string, retentionPolicy: string,
  contentLines: string[], answerFields: PreviewAnswerField[], identity: { signerId: string; signerName?: string; signedAt: string;
    customerName: string; siteAddress: string; tradingName: string; brandId: string; assignedTechnician: string;
    snapshotDigest: string; templateRevisionId: string; templateVersion: string; occurrenceKey: string; answerVersion: number }): PreviewSection[] {
  const normalized = documentCode.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const workspaceName = workspaceId === 'solarcell' ? 'Solarcell'
    : workspaceId === 'smart_home' ? 'Gold Coast Smart Home Solutions'
      : workspaceId === 'cctv' ? 'Gold Coast CCTV' : 'Workspace details [CONFIRM]';
  const shared: PreviewSection[] = [
    { heading: 'DRAFT - synthetic issuer and status', lines: [SYNTHETIC_ISSUER, 'SYNTHETIC DATA - NOT APPROVED OR VALID FOR ISSUE',
      'RECORDED CUSTOMER AND SIGNOFF VALUES ARE PREVIEW-ONLY; THIS IS NOT AN ISSUED SIGNATURE'] },
    { heading: 'Document and workspace identity - confirmation required', table: {
      columns: ['Field', 'Preview value'], rows: [
        ['Workspace trading name', `${workspaceName} [SYNTHETIC BRAND LABEL]`],
        ['Issuing business (workspace profile)', identity.tradingName],
        ['Job brand (workspace-scoped record)', identity.brandId],
        ['Legal entity', '[CONFIRM LEGAL ENTITY BEFORE ISSUE]'],
        ['ABN / licence / contact', '[CONFIRM AGAINST APPROVED WORKSPACE PROFILE]'],
        ['Document number / date', '[SYNTHETIC REFERENCE] / [SYNTHETIC DATE]'],
        ['Job reference', jobId],
        ['Customer recorded on job', identity.customerName],
        ['Site recorded on job', identity.siteAddress],
        ['Assigned internal technician (active workspace membership)', identity.assignedTechnician],
        ['Third-party technician', '[NOT RECORDED IN VERIFIED WORKSPACE RECORDS]'],
        ['Preview retention setting', retentionPolicy],
      ],
    } },
  ];

  if (answerFields.length > MAX_PUBLISHED_FORM_FIELDS) throw new PdfPreviewError('INVALID_INPUT');
  const savedSections: PreviewSection[] = [{
    heading: complianceFamily(normalized),
    lines: [
      `Published document type: ${documentCode}`,
      'Saved answers shown below are from the signed form revision. Unanswered fields are unreported.',
      'Attachment and signature payloads are omitted from this preview.',
      ...(answerFields.length ? [] : ['No displayable answers were recorded.']),
    ],
  }];
  for (let offset = 0; offset < answerFields.length; offset += SAVED_ANSWER_ROWS_PER_SECTION) {
    const fields = answerFields.slice(offset, offset + SAVED_ANSWER_ROWS_PER_SECTION);
    savedSections.push({
      heading: offset === 0 ? 'Saved form answers' : 'Saved form answers (continued)',
      table: {
        columns: ['Form section', 'Published form field', 'Signed answer'],
        rows: fields.map(field => [pdfFormLabel(field.section), pdfFormLabel(field.label), field.value]),
      },
    });
  }
  const isJsa = normalized === 'JSA' || normalized === 'JSA001' || normalized.includes('JSARISKASSESSMENT');
  const jsaSections: Array<{ heading: string; keys: string[]; lines?: string[] }> = [
    { heading: '1. Job and site details', keys: ['job_reference', 'assessment_date', 'client_name', 'site_contact_phone', 'site_address', 'suburb_postcode', 'task_description', 'assets'] },
    { heading: '2. Personnel and competency', keys: ['person_name', 'person_role', 'licence_ticket', 'licence_expiry', 'competency_verified'] },
    { heading: '3. Risk assessment matrix', keys: ['likelihood', 'consequence', 'risk_rating'], lines: [
      'Source matrix (rows are likelihood; columns are consequence):',
      'Likelihood | Insignificant | Minor | Moderate | Major | Severe',
      'Almost certain | M | H | H | E | E', 'Likely | M | M | H | H | E',
      'Possible | L | M | M | H | E', 'Unlikely | L | L | M | M | H', 'Rare | L | L | L | M | M',
      'Source guidance: high risk requires senior sign-off; extreme-risk work requires approval before work starts.',
    ] },
    { heading: '4. Task, hazards and controls', keys: ['task_step', 'hazards', 'initial_risk', 'controls', 'residual_risk', 'responsible'] },
    { heading: '5. PPE and equipment', keys: ['ppe_item', 'ppe_available', 'ppe_notes'] },
    { heading: '6. Isolation, permits and high-risk work', keys: ['permit_item', 'permit_required', 'permit_details'] },
    { heading: '7. Emergency preparedness', keys: ['nearest_hospital', 'emergency_contact', 'first_aid_officer', 'first_aid_location', 'assembly_point', 'mobile_reception'] },
    { heading: '8. Worker declarations', keys: ['worker_name', 'worker_signature', 'worker_role', 'worker_datetime'], lines: [
      'Worker declarations are preview-only references; the PDF does not contain a signature image or payload.',
      'Source instruction: each person doing the work reads and signs before starting; stop and contact the supervisor if a hazard cannot be controlled.',
    ] },
    { heading: '9. Document control', keys: ['form_number', 'revision', 'issued_by', 'issue_date', 'next_review_date', 'trading_name', 'business_abn', 'contractor_number'] },
  ];
  const allJsaKeys = new Set(jsaSections.flatMap(group => group.keys));
  const additionalJsaFields = answerFields.filter(field => !allJsaKeys.has(field.key));
  const specializedSections: PreviewSection[] = isJsa ? [savedSections[0], ...jsaSections.flatMap(group => {
    const fields = answerFields.filter(field => group.keys.includes(field.key));
    const firstSection = group.heading.startsWith('1.');
    const rows = firstSection ? [
      ['Document identity', 'Workspace name (display label)', workspaceName],
      ['Document identity', 'Issuing business (workspace profile)', identity.tradingName],
      ['Document identity', 'Job brand (workspace record)', identity.brandId],
      ['Document identity', 'Legal entity', '[CONFIRM AGAINST APPROVED WORKSPACE PROFILE BEFORE ISSUE]'],
      ['Document identity', 'ABN / licence / contact', '[CONFIRM AGAINST APPROVED WORKSPACE PROFILE BEFORE ISSUE]'],
      ['Document identity', 'Document number / date', '[SYNTHETIC REFERENCE] / [SYNTHETIC DATE]'],
      ['Document identity', 'Job reference', jobId],
      ['Job snapshot', 'Customer recorded on job', identity.customerName],
      ['Job snapshot', 'Site recorded on job', identity.siteAddress],
      ['Job snapshot', 'Assigned internal technician', identity.assignedTechnician],
      ['Job snapshot', 'Third-party technician', '[NOT RECORDED IN VERIFIED WORKSPACE RECORDS]'],
      ['Document identity', 'Preview retention setting', retentionPolicy],
      ...fields.map(field => [pdfFormLabel(field.section), pdfFormLabel(field.label), field.value]),
    ] : fields.map(field => [pdfFormLabel(field.section), pdfFormLabel(field.label), field.value]);
    const additionalRows = group.heading.startsWith('9.') ? additionalJsaFields.map(field => [
      `Additional saved field / ${pdfFormLabel(field.section)}`, pdfFormLabel(field.label), field.value,
    ]) : [];
    const section: PreviewSection = { heading: group.heading,
      lines: [
        ...(firstSection ? [...(shared[0].lines ?? []), 'Third-party technician: [NOT RECORDED IN VERIFIED WORKSPACE RECORDS]'] : []),
        ...(group.lines ?? []),
        ...(group.heading.startsWith('9.') && additionalRows.length
          ? ['Additional saved fields not in the JSA source-key map are retained below with their published section labels.'] : []),
        ...(!fields.length && !additionalRows.length ? ['No displayable signed answers recorded for this section.'] : []),
      ],
      ...(rows.length || additionalRows.length ? { table: { columns: ['Record / form section', 'Published field', 'Recorded value'], rows: [...rows, ...additionalRows].slice(0, SAVED_ANSWER_ROWS_PER_SECTION) } } : {}),
    };
    const allRows = [...rows, ...additionalRows];
    const continuationSections: PreviewSection[] = [];
    for (let offset = SAVED_ANSWER_ROWS_PER_SECTION; offset < allRows.length; offset += SAVED_ANSWER_ROWS_PER_SECTION) {
      continuationSections.push({ heading: `${group.heading} (continued)`, table: {
        columns: ['Record / form section', 'Published field', 'Recorded value'],
        rows: allRows.slice(offset, offset + SAVED_ANSWER_ROWS_PER_SECTION),
      } });
    }
    return [section, ...continuationSections];
  })] : savedSections;
  if (isJsa) {
    return [...specializedSections,
      { heading: 'Signed record integrity and published template text', lines: [
        'Published template revision text (unexpanded preview text):', ...contentLines,
        'Snapshot digest (SHA-256):', identity.snapshotDigest,
      ], table: { columns: ['Field', 'Recorded value'], rows: [
        ['Signer', identity.signerName ?? '[HISTORICAL SIGNER NAME NOT RECORDED]'],
        ['Signer user ID', identity.signerId], ['Signed at', identity.signedAt],
        ['Template revision', identity.templateRevisionId], ['Template version', identity.templateVersion],
        ['Occurrence', identity.occurrenceKey], ['Answer version', String(identity.answerVersion)],
      ] } },
    ];
  }
  return [
    ...shared,
    ...specializedSections,
    { heading: 'Signed record identity and integrity', table: { columns: ['Field', 'Verified value'], rows: [
      ['Signer', identity.signerName ?? '[HISTORICAL SIGNER NAME NOT RECORDED]'],
      ['Signer user ID', identity.signerId], ['Signed at', identity.signedAt], ['Snapshot digest', '[See pinned record details below]'],
    ] } },
    { heading: 'Published template revision text (unexpanded)', lines: contentLines.length ? contentLines : ['No revision text'] },
  ];
}

export async function renderSyntheticComplianceDocumentPreview(input: {
  document_code: string;
  document_title: string;
  workspace_id: string;
  job_id: string;
  retention_policy: string;
  template_content_lines: string[];
  template_revision_id: string;
  template_version: string;
  occurrence_key: string;
  answer_version: number;
  snapshot_digest: string;
  answer_fields?: PreviewAnswerField[];
  signer_id?: string;
  signer_name?: string;
  signed_at?: string;
  customer_name?: string;
  site_address?: string;
  trading_name?: string;
  brand_id?: string;
  assigned_technician?: string;
}, assets?: Env['ASSETS']): Promise<Uint8Array> {
  const normalized = input.document_code.toUpperCase().replace(/[^A-Z0-9]/g, '');
  // The built-in PDF font cannot encode an em dash. Render it as a plain
  // hyphen in synthetic previews; the persisted template and digest input
  // remain byte-for-byte unchanged.
  const pdfDocumentTitle = input.document_title.replaceAll('\u2014', '-');
  const pdfTemplateLines = input.template_content_lines.map(line => line.replaceAll('\u2014', '-'));
  const branding = WORKSPACE_BRANDING[input.workspace_id as keyof typeof WORKSPACE_BRANDING];
  let logoPng = embeddedWorkspaceLogoPng(input.workspace_id);
  if (!logoPng && branding && assets) {
    try {
      const response = await assets.fetch(new Request(`https://cabms-static-assets.invalid/assets/branding/${branding.logo}`));
      if (response.ok && response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'image/png') {
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.byteLength <= MAX_STATIC_LOGO_BYTES && bytes.byteLength >= 8
          && bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71
          && bytes[4] === 13 && bytes[5] === 10 && bytes[6] === 26 && bytes[7] === 10) logoPng = bytes;
      }
    } catch {
      // Branding is optional when the static asset binding is unavailable; preview safeguards remain intact.
    }
  }
  const isJsa = normalized === 'JSA' || normalized === 'JSA001' || normalized.includes('JSARISKASSESSMENT');
  const safePdfDisplay = (v?: string) => v ? v.replaceAll('\u2014', '-').replace(/[^\x20-\x7e]/g, '?') : undefined;
  const sections = complianceTemplateSections(input.document_code, input.workspace_id, input.job_id,
    input.retention_policy, pdfTemplateLines, input.answer_fields ?? [],
    { signerId: input.signer_id ?? '[SIGNED USER ID UNAVAILABLE]', signerName: safePdfDisplay(input.signer_name), signedAt: input.signed_at ?? '[SIGNED TIME UNAVAILABLE]',
      customerName: input.customer_name ?? '[NOT RECORDED ON JOB]', siteAddress: input.site_address ?? '[NOT RECORDED ON JOB]',
      tradingName: input.trading_name ?? '[NOT RECORDED IN WORKSPACE PROFILE]',
      brandId: input.brand_id ?? '[NOT VERIFIED ON JOB]',
      assignedTechnician: safePdfDisplay(input.assigned_technician) ?? '[NO VERIFIED INTERNAL TECHNICIAN ASSIGNMENT]',
      snapshotDigest: input.snapshot_digest, templateRevisionId: input.template_revision_id,
      templateVersion: input.template_version, occurrenceKey: input.occurrence_key, answerVersion: input.answer_version });
  return renderSyntheticPdfPreview({
    title: `SYNTHETIC PREVIEW-ONLY DOCUMENT: ${pdfDocumentTitle}`,
    orientation: normalized.includes('COTC') || normalized.includes('CERTIFICATEOFTEST') ? 'landscape' : 'portrait',
    theme: branding?.theme,
    workspace_label: branding?.label,
    logo_png: logoPng,
    sections: [
      ...sections,
      ...(!isJsa ? [{ heading: 'Pinned source revision and completed signoff', lines: [
        `Template revision: ${input.template_revision_id}`, `Template version: ${input.template_version}`,
        `Occurrence: ${input.occurrence_key}`, `Answer version: ${input.answer_version}`,
        'Snapshot digest (SHA-256):', input.snapshot_digest,
      ] }] : []),
    ],
  });
}

function canonicalHashInput(value: unknown): Uint8Array {
  // Keep the established source-receipt serialization stable for idempotent retries.
  return new TextEncoder().encode(JSON.stringify(value));
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function printableSignedAnswer(value: unknown): string {
  const raw = typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean'
    ? String(value) : JSON.stringify(value);
  if (typeof raw !== 'string') return '[ANSWER NOT DISPLAYABLE]';
  return raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim() || '[BLANK]';
}

function wrapStoredTemplateLine(line: string, maxLength = 240): string[] {
  const result: string[] = [];
  let remaining = line;
  while (remaining.length > maxLength) {
    let boundary = remaining.lastIndexOf(' ', maxLength);
    if (boundary < 1) boundary = maxLength;
    result.push(remaining.slice(0, boundary));
    remaining = remaining.slice(boundary).trimStart();
  }
  result.push(remaining);
  return result;
}

export async function verifiedSignoffSnapshot(signoff: { digest: string; snapshot_json: string },
  input: Pick<SyntheticDocumentPreviewRequest, 'workspace_id' | 'job_id' | 'occurrence_key' | 'answer_version'>,
  revisionId: string): Promise<boolean> {
  if (!/^[a-f0-9]{64}$/.test(signoff.digest)) return false;
  try {
    const snapshot: unknown = JSON.parse(signoff.snapshot_json);
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return false;
    const value = snapshot as Record<string, unknown>;
    return value.schema_version === 1 && value.workspace_id === input.workspace_id
      && value.job_id === input.job_id && value.occurrence_key === input.occurrence_key
      && value.answer_version === input.answer_version && value.form_revision_id === revisionId
      && await sha256(new TextEncoder().encode(canonicalJson(snapshot))) === signoff.digest;
  } catch {
    return false;
  }
}

function isStoredObject(value: unknown): value is { size?: number; arrayBuffer(): Promise<ArrayBuffer> } {
  return !!value && typeof value === 'object' && typeof (value as { arrayBuffer?: unknown }).arrayBuffer === 'function';
}

/**
 * Persist an opt-in synthetic preview receipt in test, development or sandbox.
 * It cannot create an issued document or initiate delivery.
 */
export async function createSyntheticDocumentLifecycle(
  env: Pick<Env, 'DB' | 'ENVIRONMENT' | 'PRIVATE_EVIDENCE' | 'SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED' | 'ASSETS'>,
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

  const revision = await env.DB.prepare(`SELECT r.id, r.version, r.content, o.linked_form_revision_id,
      d.id AS document_type_id, d.code AS document_type_code, d.title AS document_title
    FROM template_revisions r
    JOIN document_templates t ON t.id=r.template_id
    JOIN template_revision_output o ON o.revision_id=r.id AND o.workspace_id=t.workspace_id
    JOIN document_type_catalog d ON d.id=o.document_type_id AND d.workspace_id=t.workspace_id
    WHERE r.id=? AND t.workspace_id=? AND t.status='ACTIVE' AND r.status='PUBLISHED'
      AND o.category='Compliance' AND d.status='PUBLISHED'`).bind(input.template_revision_id, input.workspace_id)
    .first<{ id: string; version: string; content: string; linked_form_revision_id: string | null;
      document_type_id: string; document_type_code: string; document_title: string }>();
  if (!revision) throw new PdfPreviewError('REVISION_UNAVAILABLE');

  const signoffQuery = (withOperationalDetail:boolean) => `SELECT s.digest, s.snapshot_json, q.revision_id,
      j.customer_name, ${withOperationalDetail ? 'COALESCE(d.site_address,j.site_address)' : 'j.site_address'} AS site_address, j.brand_id, ws.trading_name,
      CASE WHEN j.assignee_id IS NOT NULL AND m.user_id IS NOT NULL AND u.disabled=0
        THEN u.display_name ELSE NULL END AS assigned_technician
    FROM compliance_signoffs s
    JOIN compliance_jobs j ON j.workspace_id=s.workspace_id AND j.id=s.job_id AND j.status='COMPLETED'
    ${withOperationalDetail ? 'LEFT JOIN job_effective_detail d ON d.primary_workspace_id=j.workspace_id AND d.job_id=j.id' : ''}
    JOIN compliance_requirements q ON q.workspace_id=s.workspace_id AND q.job_id=s.job_id AND q.occurrence_key=s.occurrence_key
    LEFT JOIN workspace_settings ws ON ws.workspace_id=j.workspace_id
    LEFT JOIN workspace_memberships m ON m.workspace_id=j.workspace_id AND m.user_id=j.assignee_id
      AND m.role='technician' AND m.membership_status='ACTIVE'
    LEFT JOIN users u ON u.id=m.user_id
    WHERE s.workspace_id=? AND s.job_id=? AND s.occurrence_key=? AND s.answer_version=?
      AND NOT EXISTS (SELECT 1 FROM compliance_decisions d WHERE d.workspace_id=s.workspace_id AND d.job_id=s.job_id
        AND d.occurrence_key=s.occurrence_key AND d.kind='WITHDRAW')
      AND NOT EXISTS (SELECT 1 FROM compliance_signoffs newer WHERE newer.workspace_id=s.workspace_id AND newer.job_id=s.job_id
        AND newer.occurrence_key=s.occurrence_key AND newer.answer_version>s.answer_version)`;
  let signoff: { digest: string; snapshot_json: string; revision_id: string; customer_name: string; site_address: string;
    brand_id: string | null; trading_name: string | null; assigned_technician: string | null } | null;
  try {
    signoff = await env.DB.prepare(signoffQuery(true))
      .bind(input.workspace_id, input.job_id, input.occurrence_key, input.answer_version)
      .first<{ digest: string; snapshot_json: string; revision_id: string; customer_name: string; site_address: string;
        brand_id: string | null; trading_name: string | null; assigned_technician: string | null }>();
  } catch (error) {
    if (!/no such (table|view).*job_effective_detail/i.test(String(error))) throw error;
    signoff = await env.DB.prepare(signoffQuery(false))
      .bind(input.workspace_id, input.job_id, input.occurrence_key, input.answer_version)
      .first<{ digest: string; snapshot_json: string; revision_id: string; customer_name: string; site_address: string;
        brand_id: string | null; trading_name: string | null; assigned_technician: string | null }>();
  }
  if (!signoff || !await verifiedSignoffSnapshot(signoff, input, signoff.revision_id)) throw new PdfPreviewError('SIGNOFF_REQUIRED');
  if (!revision.linked_form_revision_id || revision.linked_form_revision_id !== signoff.revision_id) {
    throw new PdfPreviewError('REVISION_UNAVAILABLE');
  }

  let signedSnapshot: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(signoff.snapshot_json);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid signed snapshot');
    signedSnapshot = parsed as Record<string, unknown>;
  } catch { throw new PdfPreviewError('SIGNOFF_REQUIRED'); }
  const savedAnswers = signedSnapshot.answers;
  if (!savedAnswers || typeof savedAnswers !== 'object' || Array.isArray(savedAnswers)
    || typeof signedSnapshot.signer !== 'string' || !signedSnapshot.signer
    || typeof signedSnapshot.signed_at !== 'string' || !signedSnapshot.signed_at) {
    throw new PdfPreviewError('SIGNOFF_REQUIRED');
  }
  let autofillFields: {results:Array<{field_key:string;autofill_source:string|null}>} = {results:[]};
  try {
    autofillFields = await env.DB.prepare(`SELECT f.field_key,f.autofill_source
      FROM form_sections s JOIN form_fields f ON f.section_id=s.id
      WHERE f.workspace_id=? AND s.revision_id=? AND f.field_type='READONLY_AUTOFILL'
      ORDER BY s.display_order,s.id,f.display_order,f.id LIMIT 65`)
      .bind(input.workspace_id, signoff.revision_id).all<{field_key:string;autofill_source:string|null}>();
  } catch (error) {
    if (!/no such column.*autofill_source/i.test(String(error))) throw error;
  }
  const snapshotAnswers = savedAnswers as Record<string, unknown>;
  const snapshotValue = (sourceName: string) => {
    const field = autofillFields.results.find(f => f.autofill_source === sourceName);
    const value = field ? snapshotAnswers[field.field_key] : undefined;
    return typeof value === 'string' && value.trim() ? value : null;
  };
  const source = {
    workspace_id: input.workspace_id, job_id: input.job_id, occurrence_key: input.occurrence_key,
    answer_version: input.answer_version, signoff_digest: signoff.digest,
    job_identity: { customer_name: snapshotValue('customer.name') ?? signoff.customer_name,
      site_address: snapshotValue('site.address') ?? signoff.site_address,
      brand_id: signoff.brand_id,
      assigned_technician: (typeof signedSnapshot.technician_name === 'string' && signedSnapshot.technician_name.trim() ? signedSnapshot.technician_name.trim() : null)
        ?? snapshotValue('technician.name') ?? signoff.assigned_technician },
    issuer_profile: { trading_name: signoff.trading_name },
    template_revision_id: revision.id, template_version: revision.version,
    template_content: revision.content, document_type_id: revision.document_type_id,
    idempotency_key: input.idempotency_key,
  };
  const sourceDigest = await sha256(canonicalHashInput(source));
  // Receipts written before workspace/job identity was included in source_sha256
  // used this exact JSON.stringify payload. Keep its field order for safe replay.
  const legacySourceDigest = await sha256(canonicalHashInput({
    workspace_id: input.workspace_id, job_id: input.job_id, occurrence_key: input.occurrence_key,
    answer_version: input.answer_version, signoff_digest: signoff.digest,
    template_revision_id: revision.id, template_version: revision.version,
    template_content: revision.content, document_type_id: revision.document_type_id,
    idempotency_key: input.idempotency_key,
  }));
  let reserved: SyntheticReceiptRow | null;
  reserved = await env.DB.prepare(`SELECT preview_id, workspace_id, job_id, occurrence_key, answer_version, template_revision_id,
      document_type_id, issuer_label, source_sha256, content_sha256, private_object_key, byte_length,
      state, retention_until_ms
    FROM synthetic_document_preview_receipts WHERE workspace_id=? AND idempotency_key=?`)
    .bind(input.workspace_id, input.idempotency_key)
    .first<SyntheticReceiptRow>();
  const matches = (row: SyntheticReceiptRow) => row.workspace_id === input.workspace_id && row.job_id === input.job_id
    && row.occurrence_key === input.occurrence_key && row.answer_version === input.answer_version
    && row.template_revision_id === revision.id && row.document_type_id === revision.document_type_id
    && row.issuer_label === SYNTHETIC_ISSUER;
  if (reserved && (!matches(reserved) || reserved.source_sha256 !== sourceDigest && reserved.source_sha256 !== legacySourceDigest)) {
    throw new PdfPreviewError('IDEMPOTENCY_CONFLICT');
  }
  // Existing digests do not directly bind field definitions or document metadata;
  // retain the existing generation eligibility gate until full identity is provable.
  let candidateBytes: Uint8Array | undefined;
  let candidateDigest: string | undefined;
  let candidateId: string | undefined;
  {
    const fieldResult = await env.DB.prepare(`SELECT f.field_key AS key,f.label,f.field_type AS type,s.title AS section
      FROM form_sections s JOIN form_fields f ON f.workspace_id=s.workspace_id AND f.section_id=s.id
      WHERE s.workspace_id=? AND s.revision_id=?
      ORDER BY s.display_order,s.id,f.display_order,f.id LIMIT ${MAX_PUBLISHED_FORM_FIELDS + 1}`)
      .bind(input.workspace_id, signoff.revision_id).all<{key:string;label:string;type:string;section:string}>();
    if (fieldResult.results.length > MAX_PUBLISHED_FORM_FIELDS) throw new PdfPreviewError('INVALID_INPUT');
    const answers = savedAnswers as Record<string, unknown>;
    const answerFields: PreviewAnswerField[] = fieldResult.results
      .filter(field => !NON_TEXT_ANSWER_TYPES.has(field.type) && Object.hasOwn(answers, field.key))
      .map(field => ({ key: field.key, label: field.label, type: field.type, section: field.section, value: printableSignedAnswer(answers[field.key]) }));

    const rawContentLines = revision.content.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const contentLines = rawContentLines.flatMap(line => wrapStoredTemplateLine(line));
    if (rawContentLines.length > 36 || contentLines.length > 36
      || rawContentLines.reduce((total, line) => total + line.length, 0) > 8640
      || rawContentLines.some(line => /[\u0000-\u001f\u007f-\uffff]/.test(line.replaceAll('\u2014', '')))) {
      throw new PdfPreviewError('INVALID_INPUT');
    }
    // Preview output may wrap long source lines for the PDF library's bounded
    // text field. Hashing and stored template content below still use the
    // exact published revision; only this presentation copy is wrapped.
    const pdfContentLines = contentLines.map(line => line.replaceAll('\u2014', '-'));
    const nowMs = (options.now ?? Date.now)();
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new PdfPreviewError('INVALID_INPUT');
    const retention = retentionForDocument(revision.document_type_code, nowMs);
    const bytes = await renderSyntheticComplianceDocumentPreview({
      document_code: revision.document_type_code, document_title: revision.document_title,
      workspace_id: input.workspace_id, job_id: input.job_id,
      retention_policy: retention.policy, template_content_lines: pdfContentLines,
      template_revision_id: revision.id, template_version: revision.version,
      occurrence_key: input.occurrence_key, answer_version: input.answer_version, snapshot_digest: signoff.digest,
      answer_fields: answerFields, signer_id: signedSnapshot.signer,
      signer_name: typeof signedSnapshot.signer_name === 'string' && signedSnapshot.signer_name.trim() ? printableSignedAnswer(signedSnapshot.signer_name) : undefined,
      signed_at: signedSnapshot.signed_at,
      customer_name: printableSignedAnswer(source.job_identity.customer_name), site_address: printableSignedAnswer(source.job_identity.site_address),
      trading_name: signoff.trading_name ? printableSignedAnswer(signoff.trading_name) : undefined,
      brand_id: source.job_identity.brand_id ? printableSignedAnswer(source.job_identity.brand_id) : undefined,
      assigned_technician: (typeof signedSnapshot.technician_name === 'string' && signedSnapshot.technician_name.trim() ? printableSignedAnswer(signedSnapshot.technician_name) : undefined)
        ?? (source.job_identity.assigned_technician ? printableSignedAnswer(source.job_identity.assigned_technician) : undefined),
    }, env.ASSETS);
    const contentDigest = await sha256(bytes);
    candidateBytes = bytes;
    candidateDigest = contentDigest;
    if (!reserved) {
      candidateId = crypto.randomUUID();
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
      reserved = await env.DB.prepare(`SELECT preview_id, workspace_id, job_id, occurrence_key, answer_version, template_revision_id,
        document_type_id, issuer_label, source_sha256, content_sha256, private_object_key, byte_length,
        state, retention_until_ms
      FROM synthetic_document_preview_receipts WHERE workspace_id=? AND idempotency_key=?`)
      .bind(input.workspace_id, input.idempotency_key)
      .first<SyntheticReceiptRow>();
    }
  }
  if (!reserved) throw new PdfPreviewError('RECEIPT_UNAVAILABLE');
  const receiptMatchesRequest = matches(reserved);
  const legacyReplay = receiptMatchesRequest && reserved.source_sha256 === legacySourceDigest;
  const currentReplay = receiptMatchesRequest && reserved.source_sha256 === sourceDigest;
  if (!receiptMatchesRequest || !currentReplay && !legacyReplay) throw new PdfPreviewError('IDEMPOTENCY_CONFLICT');
  const existing = await store.get(reserved.private_object_key);
  if (existing !== null) {
    if (!isStoredObject(existing) || existing.size !== undefined && existing.size !== reserved.byte_length) {
      throw new PdfPreviewError('STORAGE_VERIFY_FAILED');
    }
    const existingBytes = new Uint8Array(await existing.arrayBuffer());
    if (existingBytes.length !== reserved.byte_length || await sha256(existingBytes) !== reserved.content_sha256) {
      throw new PdfPreviewError('STORAGE_VERIFY_FAILED');
    }
  } else if (reserved.state === 'RESERVED' && candidateBytes && candidateDigest === reserved.content_sha256
    && candidateBytes.length === reserved.byte_length && (reserved.preview_id === candidateId || currentReplay)) {
    // Conditional creation prevents a racing writer's object from being overwritten.
    // A current reservation is recoverable only if regenerated bytes match exactly.
    const conditionalStore = store as typeof store & { put(key: string, body: Uint8Array, options: { onlyIf: Headers }): Promise<unknown> };
    await conditionalStore.put(reserved.private_object_key, candidateBytes, { onlyIf: new Headers({ 'If-None-Match': '*' }) });
  } else {
    throw new PdfPreviewError('STORAGE_VERIFY_FAILED');
  }
  const verified = await store.get(reserved.private_object_key);
  if (!isStoredObject(verified) || verified.size !== undefined && verified.size !== reserved.byte_length) {
    throw new PdfPreviewError('STORAGE_VERIFY_FAILED');
  }
  const verifiedBytes = new Uint8Array(await verified.arrayBuffer());
  if (verifiedBytes.length !== reserved.byte_length || await sha256(verifiedBytes) !== reserved.content_sha256) {
    throw new PdfPreviewError('STORAGE_VERIFY_FAILED');
  }
  if (reserved.state === 'RESERVED') {
    await env.DB.prepare(`UPDATE synthetic_document_preview_receipts
      SET state='READY_FOR_TEST_DELIVERY' WHERE preview_id=? AND state='RESERVED' AND content_sha256=?`)
      .bind(reserved.preview_id, reserved.content_sha256).run();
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

  const revision = await env.DB.prepare(`SELECT r.id, r.version, r.content, o.linked_form_revision_id,
      d.id AS document_type_id, d.title AS document_title
    FROM template_revisions r
    JOIN document_templates t ON t.id=r.template_id
    JOIN template_revision_output o ON o.revision_id=r.id AND o.workspace_id=t.workspace_id
    JOIN document_type_catalog d ON d.id=o.document_type_id AND d.workspace_id=t.workspace_id
    WHERE r.id=? AND t.workspace_id=? AND t.status='ACTIVE' AND r.status='PUBLISHED'
      AND o.category='Compliance' AND d.status='PUBLISHED'`).bind(input.template_revision_id, input.workspace_id)
    .first<{ id: string; version: string; content: string; linked_form_revision_id: string | null;
      document_type_id: string; document_title: string }>();
  if (!revision) throw new PdfPreviewError('REVISION_UNAVAILABLE');

  const signoff = await env.DB.prepare(`SELECT s.digest, s.snapshot_json, q.revision_id FROM compliance_signoffs s
    JOIN compliance_jobs j ON j.workspace_id=s.workspace_id AND j.id=s.job_id AND j.status='COMPLETED'
    JOIN compliance_requirements q ON q.workspace_id=s.workspace_id AND q.job_id=s.job_id AND q.occurrence_key=s.occurrence_key
    WHERE s.workspace_id=? AND s.job_id=? AND s.occurrence_key=? AND s.answer_version=?
      AND NOT EXISTS (SELECT 1 FROM compliance_decisions d WHERE d.workspace_id=s.workspace_id AND d.job_id=s.job_id
        AND d.occurrence_key=s.occurrence_key AND d.kind='WITHDRAW')
      AND NOT EXISTS (SELECT 1 FROM compliance_signoffs newer WHERE newer.workspace_id=s.workspace_id AND newer.job_id=s.job_id
        AND newer.occurrence_key=s.occurrence_key AND newer.answer_version>s.answer_version)`)
    .bind(input.workspace_id, input.job_id, input.occurrence_key, input.answer_version)
    .first<{ digest: string; snapshot_json: string; revision_id: string }>();
  if (!signoff || !await verifiedSignoffSnapshot(signoff, input, signoff.revision_id)) throw new PdfPreviewError('SIGNOFF_REQUIRED');
  if (!revision.linked_form_revision_id || revision.linked_form_revision_id !== signoff.revision_id) {
    throw new PdfPreviewError('REVISION_UNAVAILABLE');
  }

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
