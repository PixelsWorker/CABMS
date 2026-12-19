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

function complianceTemplateSections(documentCode: string, workspaceId: string, jobId: string, retentionPolicy: string,
  contentLines: string[], answerFields: PreviewAnswerField[], identity: { signerId: string; signedAt: string;
    customerName: string; siteAddress: string; tradingName: string; brandId: string; assignedTechnician: string }) {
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
  const isTca1 = normalized === 'TCA1' || normalized.includes('TCA1TELECOMMUNICATION');
  const isTca2 = normalized === 'TCA2' || normalized.includes('TCA2NONCOMPLIANCE');
  const isCotc = normalized.includes('COTC') || normalized.includes('CERTIFICATEOFTEST')
    || normalized.includes('TESTINGANDCOMPLIANCE');
  const isJsa = normalized === 'JSA' || normalized.includes('JSARISKASSESSMENT');
  const isSmokeAlarm = normalized === 'SMOKE' || normalized === 'SMOKEALARM' || normalized.includes('SMOKEALARMCERTIFICATE');
  const answerRows = answerFields.map(field => [field.label, field.value]).slice(0, 31);
  const matchingRows = (pattern: RegExp) => answerFields.filter(field => pattern.test(`${field.label} ${field.key} ${field.section}`))
    .map(field => [field.label, field.value]).slice(0, 31);
  const unmatchedRows = (used: Set<string>) => answerFields.filter(field => !used.has(field.key))
    .map(field => [field.label, field.value]).slice(0, 31);
  const specific: PreviewSection[] = isTca1
    ? [
        { heading: 'Registered cabling provider', table: { columns: ['Field', 'Synthetic example / status'], rows: [
          ['Name', 'Synthetic cabler example'], ['Registration number', 'SYN-CABLER-0001'],
          ['Registration expiry', '31 Dec 2027 - synthetic date'], ['Address and contact', '[SYNTHETIC PLACEHOLDERS]'],
          ['Employer', '[CONFIRM WORKSPACE EMPLOYER]'],
        ] } },
        { heading: 'Customer, building and cabling work', table: { columns: ['Field', 'Synthetic example / status'], rows: [
          ['Customer / site', `${identity.customerName} / ${identity.siteAddress}`],
          ['Work type', '[x] Installed  [ ] Altered  [ ] Repaired  [ ] Relocated  [x] Tested'],
          ['Cabling type and scope', 'Cat6A structured data cabling - 4 outlets [SYNTHETIC]'],
          ['Building location / supervision', '[SYNTHETIC PLACEHOLDERS]'],
        ] } },
        { heading: 'Certification and cabler sign-off', lines: [
          'Client template reference: AS/CA S009:2020.',
          'Declaration wording: [CONFIRM AGAINST APPROVED CLIENT TEMPLATE BEFORE USE].',
        ], table: { columns: ['Signature field', 'Synthetic preview status'], rows: [
          ['Cabler signature', 'BLANK - NOT SIGNED'], ['Date', 'NOT POPULATED'],
        ] } },
        { heading: 'TCA1 retention confirmation', lines: [
          `Preview storage setting: ${retentionPolicy}. The supplied TCA1 source discusses 12 months; confirm the approved workspace rule before issue.`,
        ] },
      ]
    : isTca2
      ? [
          { heading: 'Cabler, customer and inspected site', table: { columns: ['Field', 'Synthetic example / status'], rows: [
            ['Cabler', 'Synthetic cabler example - registration SYN-CABLER-0001'],
            ['Customer / site', `${identity.customerName} / ${identity.siteAddress}`],
            ['Cabling type / location', 'Cat6A data outlet - office 2 [SYNTHETIC]'],
          ] } },
          { heading: 'Non-compliance and risk', lines: [
            'Risk: [x] Non-compliant - rectification required  [ ] Immediate safety risk',
            'Observation: Synthetic example - outlet identification and termination test did not match the recorded schedule.',
            'Applicable requirement: [CONFIRM AGAINST APPROVED SOURCE].',
            'Required action and due date: [SYNTHETIC PLACEHOLDER].',
          ] },
          { heading: 'Customer notice and acknowledgement', lines: [
            'Who may carry out the work: [CONFIRM EXACT SECTION 6 NOTICE AGAINST APPROVED CLIENT TEMPLATE].',
            'Electronic acknowledgement: NOT SENT. Recipient: [NOT POPULATED]. Status: NOT COLLECTED.',
            'Related TCA1 / quotation reference: [SYNTHETIC PLACEHOLDER].',
          ] },
          { heading: 'TCA2 retention confirmation', lines: [
            `Preview storage setting: ${retentionPolicy}. Client-supplied source notes a minimum of 12 months; confirm before issue.`,
          ] },
        ]
      : isJsa
        ? (() => {
          const personnel = matchingRows(/person|licen[cs]|competenc|worker|cabler/i);
          const safety = matchingRows(/ppe|isolation|permit|emergency|contact/i);
          const taskRisk = matchingRows(/task|step|hazard|risk|control|residual|responsible/i);
          const assigned = new Set([...personnel, ...safety, ...taskRisk].map(row => row[0]));
          const remaining = answerFields.filter(field => !assigned.has(field.label)).map(field => [field.label, field.value]).slice(0, 31);
          return [
            { heading: 'JSA - job and site identity', table: { columns: ['Field', 'Verified saved value'], rows: [
              ['Job reference', jobId], ['Workspace', `${workspaceName} [SYNTHETIC BRAND LABEL]`],
              ['Customer / site', 'Values below are from this completed, signed form snapshot.'],
            ] } },
            { heading: 'Personnel and licences', table: { columns: ['Form field', 'Signed answer'], rows: personnel.length ? personnel : [['Personnel / licence details', '[NOT ENTERED IN SIGNED FORM]']] } },
            { heading: 'PPE, isolations, permits and emergency contacts', table: { columns: ['Form field', 'Signed answer'], rows: safety.length ? safety : [['PPE / isolation / permit details', '[NOT ENTERED IN SIGNED FORM]']] } },
            { heading: 'Task steps and risk controls', table: { columns: ['Task / hazard field', 'Signed answer'], rows: taskRisk.length ? taskRisk : [['Task / hazard / control details', '[NOT ENTERED IN SIGNED FORM]']] } },
            { heading: 'Other saved JSA answers', table: { columns: ['Form field', 'Signed answer'], rows: remaining.length ? remaining : [['Additional answers', '[NONE]']] } },
            { heading: 'JSA retention confirmation', lines: [`Preview storage setting: ${retentionPolicy}. The supplied privacy policy describes a five-year general job-record period; confirm applicability before issue.`] },
          ];
        })()
        : isSmokeAlarm
          ? (() => {
            const property = matchingRows(/property|dwelling|storey|bedroom|rental|address/i);
            const alarms = matchingRows(/room|alarm|make|model|power|interconnect|install|expiry|pass|fail|test|hardwire|electrical/i);
            const used = new Set([...property, ...alarms].map(row => row[0]));
            const remaining = answerFields.filter(field => !used.has(field.label)).map(field => [field.label, field.value]).slice(0, 31);
            return [
              { heading: 'Smoke alarm compliance status', lines: [
                `Preview result: ${matchingRows(/compliance status|overall result|inspection result/i)[0]?.[1] ?? '[STATUS NOT ENTERED IN SIGNED FORM]'}`,
                'DRAFT PREVIEW ONLY - not an issued certificate or determination of legal compliance.',
              ] },
              { heading: 'Property details', table: { columns: ['Form field', 'Signed answer'], rows: property.length ? property : [['Property details', '[NOT ENTERED IN SIGNED FORM]']] } },
              { heading: 'Smoke alarm schedule and test answers', table: { columns: ['Form field', 'Signed answer'], rows: alarms.length ? alarms : [['Alarm schedule / test details', '[NOT ENTERED IN SIGNED FORM]']] } },
              { heading: 'Other saved smoke alarm answers', table: { columns: ['Form field', 'Signed answer'], rows: remaining.length ? remaining : [['Additional answers', '[NONE]']] } },
              { heading: 'Hardwired installation cross-reference', lines: [
                alarms.some(row => /hard.?wired/i.test(row[1])) ? `Linked electrical CoTC: ${matchingRows(/CoTC|certificate of test and compliance/i)[0]?.[1] ?? '[NOT ENTERED IN SIGNED FORM]'}` : 'No hardwired installation is identified in the signed answers.',
              ] },
              { heading: 'Smoke alarm retention confirmation', lines: [`Preview storage setting: ${retentionPolicy}. The supplied privacy policy describes a five-year electrical/compliance record period; confirm applicability before issue.`] },
            ];
          })()
        : isCotc
        ? [
            { heading: 'Part A - work and standards (synthetic)', table: { columns: ['Field', 'Example / status'], rows: [
              ['Customer / installation', 'Example Customer / 1 Example Street [SYNTHETIC]'],
              ['Work scope', 'Lighting circuit repair and safety checks [SYNTHETIC]'],
              ['Standards', '[x] AS/NZS 3000  [x] AS/NZS 3017  [ ] AS/NZS 5033  [ ] AS/NZS 4777'],
            ] } },
            { heading: 'Part B - test results (synthetic only)', table: { columns: [
              'Circuit', 'Earth continuity (ohm)', 'Insulation resistance (Mohm)', 'Polarity', 'RCD trip (ms)', 'Result',
            ], rows: [
              ['Lighting 1', '0.18', '250', 'Pass', '22', 'PASS - SYNTHETIC'],
              ['Power 1', '0.12', '200', 'Pass', '19', 'PASS - SYNTHETIC'],
            ] } },
            { heading: 'Test instrument and certification', table: { columns: ['Field', 'Synthetic example / status'], rows: [
              ['Instrument make / model / serial', '[SYNTHETIC PLACEHOLDER]'],
              ['Calibration date', 'NOT POPULATED - synthetic placeholder; verify the instrument record'],
              ['Licensed electrician signature / date', 'NOT PRESENT - synthetic preview only'],
              ['Contractor / QTP signature / date', 'NOT PRESENT - synthetic preview only'],
              ['Legal entity', '[CONFIRM BEFORE ISSUE]'],
            ] } },
            { heading: 'CoTC retention confirmation', lines: [
              `Preview storage setting: ${retentionPolicy}. Client-supplied privacy policy states at least 5 years; confirm the issuer profile before issue.`,
            ] },
          ]
        : [
            { heading: 'Document content not mapped', lines: [
              `No dedicated renderer exists for document code ${documentCode}.`,
              'The electrical CoTC fields are intentionally not used as a fallback.',
            ] },
          ];
  return [
    ...shared,
    { heading: 'Saved answers from this signed form revision', table: { columns: ['Published form field', 'Signed answer'], rows: answerRows.length ? answerRows : [['Saved answers', '[NO DISPLAYABLE ANSWERS]']] } },
    ...specific,
    { heading: 'Signed record identity and integrity', table: { columns: ['Field', 'Verified value'], rows: [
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
  return renderSyntheticPdfPreview({
    title: `SYNTHETIC DOCUMENT: ${pdfDocumentTitle}`,
    orientation: normalized.includes('COTC') || normalized.includes('CERTIFICATEOFTEST') ? 'landscape' : 'portrait',
    theme: branding?.theme,
    workspace_label: branding?.label,
    logo_png: logoPng,
    sections: [
      ...complianceTemplateSections(input.document_code, input.workspace_id, input.job_id,
        input.retention_policy, pdfTemplateLines, input.answer_fields ?? [],
        { signerId: input.signer_id ?? '[SIGNED USER ID UNAVAILABLE]', signedAt: input.signed_at ?? '[SIGNED TIME UNAVAILABLE]',
          customerName: input.customer_name ?? '[NOT RECORDED ON JOB]', siteAddress: input.site_address ?? '[NOT RECORDED ON JOB]',
          tradingName: input.trading_name ?? '[NOT RECORDED IN WORKSPACE PROFILE]',
          brandId: input.brand_id ?? '[NOT VERIFIED ON JOB]',
          assignedTechnician: input.assigned_technician ?? '[NO VERIFIED INTERNAL TECHNICIAN ASSIGNMENT]' }),
      { heading: 'Pinned source revision and completed signoff', lines: [
        `Template revision: ${input.template_revision_id}`, `Template version: ${input.template_version}`,
        `Occurrence: ${input.occurrence_key}`, `Answer version: ${input.answer_version}`,
        'Snapshot digest (SHA-256):', input.snapshot_digest,
      ] },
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
  return raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 220) || '[BLANK]';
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

  const signoff = await env.DB.prepare(`SELECT s.digest, s.snapshot_json, q.revision_id,
      j.customer_name, j.site_address, j.brand_id, ws.trading_name,
      CASE WHEN j.assignee_id IS NOT NULL AND m.user_id IS NOT NULL AND u.disabled=0
        THEN u.display_name ELSE NULL END AS assigned_technician
    FROM compliance_signoffs s
    JOIN compliance_jobs j ON j.workspace_id=s.workspace_id AND j.id=s.job_id AND j.status='COMPLETED'
    JOIN compliance_requirements q ON q.workspace_id=s.workspace_id AND q.job_id=s.job_id AND q.occurrence_key=s.occurrence_key
    LEFT JOIN workspace_settings ws ON ws.workspace_id=j.workspace_id
    LEFT JOIN workspace_memberships m ON m.workspace_id=j.workspace_id AND m.user_id=j.assignee_id
      AND m.role='technician' AND m.membership_status='ACTIVE'
    LEFT JOIN users u ON u.id=m.user_id
    WHERE s.workspace_id=? AND s.job_id=? AND s.occurrence_key=? AND s.answer_version=?
      AND NOT EXISTS (SELECT 1 FROM compliance_decisions d WHERE d.workspace_id=s.workspace_id AND d.job_id=s.job_id
        AND d.occurrence_key=s.occurrence_key AND d.kind='WITHDRAW')
      AND NOT EXISTS (SELECT 1 FROM compliance_signoffs newer WHERE newer.workspace_id=s.workspace_id AND newer.job_id=s.job_id
        AND newer.occurrence_key=s.occurrence_key AND newer.answer_version>s.answer_version)`)
    .bind(input.workspace_id, input.job_id, input.occurrence_key, input.answer_version)
    .first<{ digest: string; snapshot_json: string; revision_id: string; customer_name: string; site_address: string;
      brand_id: string | null; trading_name: string | null; assigned_technician: string | null }>();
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
  const fieldResult = await env.DB.prepare(`SELECT f.field_key AS key,f.label,f.field_type AS type,s.title AS section
    FROM form_sections s JOIN form_fields f ON f.workspace_id=s.workspace_id AND f.section_id=s.id
    WHERE s.workspace_id=? AND s.revision_id=? ORDER BY s.display_order,f.display_order LIMIT 64`)
    .bind(input.workspace_id, signoff.revision_id).all<{key:string;label:string;type:string;section:string}>();
  const answers = savedAnswers as Record<string, unknown>;
  const answerFields: PreviewAnswerField[] = fieldResult.results
    .filter(field => !['PHOTO','FILE','SIGNATURE'].includes(field.type) && Object.hasOwn(answers, field.key))
    .slice(0, 31)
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
  const source = {
    workspace_id: input.workspace_id, job_id: input.job_id, occurrence_key: input.occurrence_key,
    answer_version: input.answer_version, signoff_digest: signoff.digest,
    job_identity: { customer_name: signoff.customer_name, site_address: signoff.site_address,
      brand_id: signoff.brand_id, assigned_technician: signoff.assigned_technician },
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
  const nowMs = (options.now ?? Date.now)();
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new PdfPreviewError('INVALID_INPUT');
  const retention = retentionForDocument(revision.document_type_code, nowMs);
  const bytes = await renderSyntheticComplianceDocumentPreview({
    document_code: revision.document_type_code, document_title: revision.document_title,
    workspace_id: input.workspace_id, job_id: input.job_id,
    retention_policy: retention.policy, template_content_lines: pdfContentLines,
    template_revision_id: revision.id, template_version: revision.version,
    occurrence_key: input.occurrence_key, answer_version: input.answer_version, snapshot_digest: signoff.digest,
    answer_fields: answerFields, signer_id: signedSnapshot.signer, signed_at: signedSnapshot.signed_at,
    customer_name: printableSignedAnswer(signoff.customer_name), site_address: printableSignedAnswer(signoff.site_address),
    trading_name: signoff.trading_name ? printableSignedAnswer(signoff.trading_name) : undefined,
    brand_id: signoff.brand_id ? printableSignedAnswer(signoff.brand_id) : undefined,
    assigned_technician: signoff.assigned_technician ? printableSignedAnswer(signoff.assigned_technician) : undefined,
  }, env.ASSETS);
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
  const reserved = await env.DB.prepare(`SELECT preview_id, workspace_id, job_id, occurrence_key, answer_version, template_revision_id,
      document_type_id, issuer_label, source_sha256, content_sha256, private_object_key, byte_length,
      state, retention_until_ms
    FROM synthetic_document_preview_receipts WHERE workspace_id=? AND idempotency_key=?`)
    .bind(input.workspace_id, input.idempotency_key)
    .first<SyntheticReceiptRow>();
  if (!reserved) throw new PdfPreviewError('RECEIPT_UNAVAILABLE');
  const receiptMatchesRequest = reserved.workspace_id === input.workspace_id && reserved.job_id === input.job_id
    && reserved.occurrence_key === input.occurrence_key && reserved.answer_version === input.answer_version
    && reserved.template_revision_id === revision.id && reserved.document_type_id === revision.document_type_id
    && reserved.issuer_label === SYNTHETIC_ISSUER;
  const legacyReplay = receiptMatchesRequest && reserved.source_sha256 === legacySourceDigest;
  const currentReplay = receiptMatchesRequest && reserved.source_sha256 === sourceDigest
    && reserved.content_sha256 === contentDigest && reserved.byte_length === bytes.length;
  if (!receiptMatchesRequest || !currentReplay && !legacyReplay) {
    throw new PdfPreviewError('IDEMPOTENCY_CONFLICT');
  }
  const existing = await store.get(reserved.private_object_key);
  if (legacyReplay) {
    // Legacy PDF bytes are immutable and cannot be reproduced by the newer
    // renderer. Recover only from an already-present object matching its row;
    // never replace a missing or corrupt object with newly rendered content.
    if (!isStoredObject(existing) || existing.size !== undefined && existing.size !== reserved.byte_length) {
      throw new PdfPreviewError('STORAGE_VERIFY_FAILED');
    }
    const existingBytes = new Uint8Array(await existing.arrayBuffer());
    if (existingBytes.length !== reserved.byte_length || await sha256(existingBytes) !== reserved.content_sha256) {
      throw new PdfPreviewError('STORAGE_VERIFY_FAILED');
    }
  } else if (!isStoredObject(existing)) {
    if (reserved.state !== 'RESERVED') throw new PdfPreviewError('STORAGE_VERIFY_FAILED');
    // A new reservation may be recovered only by writing the exact bytes whose
    // source/content hashes and immutable reservation metadata already match.
    await store.put(reserved.private_object_key, bytes);
  } else if (existing.size !== undefined && existing.size !== reserved.byte_length) {
    // Existing objects, including RESERVED ones, are never overwritten.
    throw new PdfPreviewError('STORAGE_VERIFY_FAILED');
  } else {
    const existingBytes = new Uint8Array(await existing.arrayBuffer());
    if (existingBytes.length !== reserved.byte_length || await sha256(existingBytes) !== reserved.content_sha256) {
    // Existing objects, including RESERVED ones, are never overwritten.
      throw new PdfPreviewError('STORAGE_VERIFY_FAILED');
    }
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
