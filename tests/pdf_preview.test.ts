import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { PDFArray, PDFDocument, PDFRawStream } from 'pdf-lib';
import { PdfPreviewError, renderSyntheticPdfPreview, storeSyntheticPdfPreview } from '../backend/modules/documents/pdfPreview.ts';
import { createRevisionBoundSyntheticDocumentPreview, renderSyntheticComplianceDocumentPreview } from '../backend/modules/documents/syntheticDocumentPreview.ts';
import { embeddedWorkspaceLogoPng } from '../backend/modules/documents/brandLogoPng.ts';
import type { Env, WorkspaceAuthContext } from '../backend/types.ts';

function memoryR2(options?: { corruptRead?: boolean }) {
  const objects = new Map<string, Uint8Array>();
  const deleted: string[] = [];
  return {
    objects,
    deleted,
    store: {
      async put(key: string, body: Uint8Array) { objects.set(key, Uint8Array.from(body)); },
      async get(key: string) {
        const bytes = objects.get(key);
        if (!bytes) return null;
        const saved = options?.corruptRead ? Uint8Array.from([...bytes, 0]) : bytes;
        return { size: saved.length, async arrayBuffer() { return Uint8Array.from(saved).buffer; } };
      },
      async delete(key: string) { deleted.push(key); objects.delete(key); },
    },
  };
}

const previewSignoffSnapshot = { schema_version: 1, workspace_id: 'solarcell', job_id: 'synthetic-job-1',
  occurrence_key: 'synthetic-occurrence-1', form_revision_id: 'synthetic-form-revision-v2', answer_version: 2 };
const canonicalJson = (value: unknown): string => Array.isArray(value) ? `[${value.map(canonicalJson).join(',')}]`
  : value !== null && typeof value === 'object' ? `{${Object.keys(value as object).sort()
    .map(key => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(',')}}`
    : JSON.stringify(value) ?? 'null';
function documentFixture(options?: { missingRevision?: boolean; missingSignoff?: boolean; invalidSignoffDigest?: boolean;
  withdrawn?: boolean; hasNewerSignoff?: boolean;
  linkedFormRevisionId?: string | null; snapshotOverrides?: Partial<{ schema_version: number; workspace_id: string;
    job_id: string; occurrence_key: string; form_revision_id: string; answer_version: number }> }) {
  const snapshot = { ...previewSignoffSnapshot, ...options?.snapshotOverrides };
  const revision = options?.missingRevision ? null : {
    id: 'synthetic-template-revision-v3', version: 'v3', document_type_id: 'synthetic-document-type',
    document_title: 'Synthetic completion record', content: 'Synthetic completion preview\nNo customer data or legal terms.',
    linked_form_revision_id: options?.linkedFormRevisionId === undefined ? 'synthetic-form-revision-v2' : options.linkedFormRevisionId,
  };
  const digest = createHash('sha256').update(canonicalJson(snapshot)).digest('hex');
  const signoff = options?.missingSignoff ? null : { digest: options?.invalidSignoffDigest ? 'a'.repeat(64) : digest,
    snapshot_json: JSON.stringify(snapshot), revision_id: 'synthetic-form-revision-v2' };
  let reads = 0;
  let writes = 0;
  const DB = {
    prepare(query: string) {
      let params: unknown[] = [];
      return {
        bind(...values: unknown[]) { params = values; return this; },
        async first() {
          reads++;
          if (query.includes('FROM template_revisions')) {
            assert.equal(params[0], 'synthetic-template-revision-v3');
            assert.equal(params[1], 'solarcell');
            return revision;
          }
          if (query.includes('FROM compliance_signoffs')) {
            assert.deepEqual(params, ['solarcell', 'synthetic-job-1', 'synthetic-occurrence-1', 2]);
            assert.match(query, /d\.kind='WITHDRAW'/, 'withdrawn signoffs are excluded at source');
            assert.match(query, /newer\.answer_version>s\.answer_version/, 'superseded signoffs are excluded at source');
            return options?.withdrawn || options?.hasNewerSignoff ? null : signoff;
          }
          throw new Error('Unexpected synthetic preview query');
        },
        async run() { writes++; throw new Error('Preview must not persist an issuance or delivery row'); },
        async all() { throw new Error('Unexpected synthetic preview query'); },
      };
    },
  } as unknown as Env['DB'];
  return { DB, get reads() { return reads; }, get writes() { return writes; } };
}

async function decodedPdfStreams(bytes: Uint8Array): Promise<string[]> {
  const document = await PDFDocument.load(bytes);
  return document.getPages().flatMap(page => {
    const contents = page.node.Contents();
    assert.ok(contents instanceof PDFArray);
    return contents.asArray().map(reference => {
      const stream = document.context.lookup(reference);
      assert.ok(stream instanceof PDFRawStream);
      return inflateSync(stream.getContents()).toString('latin1');
    });
  });
}

function encodedText(text: string): string {
  return Buffer.from(text, 'ascii').toString('hex').toUpperCase();
}

async function decodedPdfText(bytes: Uint8Array): Promise<string> {
  return (await decodedPdfStreams(bytes)).flatMap(stream =>
    Array.from(stream.matchAll(/<([0-9A-F]+)> Tj/g), match => Buffer.from(match[1], 'hex').toString('latin1')))
    .join(' ').replace(/\s+/g, ' ').trim();
}

async function previewTextForCode(documentCode: string, workspaceId = 'solarcell', withAssets = true,
  answerFields: Array<{key:string;label:string;type:string;section:string;value:string}> = []) {
  const logoFiles: Record<string, string> = {
    solarcell: 'solarcell_logo.png',
    smart_home: 'gold_coast_smarthome_solutions.png',
    cctv: 'gold_coast_cctv_logo.png',
  };
  const assetRequests: string[] = [];
  const assets = {
    async fetch(request: Request) {
      const path = new URL(request.url).pathname;
      assetRequests.push(path);
      const fileName = Object.values(logoFiles).find(candidate => path === `/assets/branding/${candidate}`);
      if (!fileName) return new Response('Not Found', { status: 404 });
      const bytes = readFileSync(new URL(`../public/assets/branding/${fileName}`, import.meta.url));
      return new Response(bytes, { headers: { 'content-type': 'image/png' } });
    },
  };
  const pdf = await renderSyntheticComplianceDocumentPreview({
    document_code: documentCode, document_title: documentCode, workspace_id: workspaceId, job_id: 'synthetic-job-1',
    retention_policy: 'DEFAULT_1_YEAR', template_content_lines: ['Synthetic source template line'],
    template_revision_id: 'synthetic-template-revision-v3', template_version: 'v3',
    occurrence_key: 'synthetic-occurrence-1', answer_version: 2, snapshot_digest: 'a'.repeat(64),
    answer_fields: answerFields, signer_id: 'synthetic-signer-01', signed_at: '2026-12-17T10:00:00.000Z',
    customer_name: `SYNTHETIC_CUSTOMER_${workspaceId}_${documentCode}`,
    site_address: `SYNTHETIC_SITE_${workspaceId}_${documentCode}`,
  }, withAssets ? assets : undefined);
  const document = await PDFDocument.load(pdf);
  const pageStreams = document.getPages().map(page => {
    const contents = page.node.Contents() as { asArray?: () => unknown[] } | undefined;
    if (!contents || typeof contents.asArray !== 'function') return '';
    return contents.asArray().map(reference => {
      const stream = document.context.lookup(reference as Parameters<typeof document.context.lookup>[0]) as { contents?: Uint8Array } | undefined;
      if (!stream?.contents) return '';
      try { return inflateSync(stream.contents).toString('latin1'); }
      catch { return Buffer.from(stream.contents).toString('latin1'); }
    }).join('\n');
  });
  return { bytes: pdf, document, pageStreams, streams: (await decodedPdfStreams(pdf)).join('\n'), assetRequests };
}

test('workspace preview embeds its static PNG logo without an ASSETS binding', async () => {
  for (const [workspace, fileName] of [
    ['solarcell', 'solarcell_logo.png'],
    ['smart_home', 'gold_coast_smarthome_solutions.png'],
    ['cctv', 'gold_coast_cctv_logo.png'],
  ]) {
    const preview = await previewTextForCode('TCA1', workspace, false);
    const sourcePng = readFileSync(new URL(`../public/assets/branding/${fileName}`, import.meta.url));
    assert.deepEqual(Buffer.from(embeddedWorkspaceLogoPng(workspace)!), sourcePng,
      `${workspace} embedded bytes stay in sync with the public source image`);
    assert.deepEqual(preview.assetRequests, [], 'logo is bundled and needs no Worker static-asset fetch');
    assert.ok(Buffer.from(preview.bytes).includes(Buffer.from('/Subtype /Image')), `${workspace} logo is embedded`);
  }
});

test('TCA1 preview shows saved answers without fabricated cabling examples or requirements', async () => {
  const preview = await previewTextForCode('TCA1', 'solarcell', false, [
    { key:'provider',label:'Provider name',type:'TEXT',section:'Registered provider',value:'Recorded provider' },
    { key:'scope',label:'Cabling scope',type:'TEXT',section:'Work details',value:'Recorded cabling scope' },
  ]);
  const text = await decodedPdfText(preview.bytes);
  assert.match(text, /TCA1 cabling advice/);
  assert.match(text, /Provider name/);
  assert.match(text, /Recorded provider/);
  assert.match(text, /Cabling scope/);
  assert.match(text, /Recorded cabling scope/);
  assert.match(text, /DRAFT - SYNTHETIC DATA - NOT FOR ISSUE/);
  assert.doesNotMatch(text, /Synthetic cabler example|SYN-CABLER-0001|Cat6A|AS\/CA S009:2020|CONFIRM AGAINST APPROVED CLIENT TEMPLATE/i);
});

test('CoTC preview shows saved answers without fabricated test results or certification claims', async () => {
  const preview = await previewTextForCode('COTC', 'solarcell', false, [
    { key:'test_result',label:'Recorded test result',type:'TEXT',section:'Test results',value:'Recorded failure' },
    { key:'instrument',label:'Instrument details',type:'TEXT',section:'Test equipment',value:'Recorded instrument' },
  ]);
  const text = await decodedPdfText(preview.bytes);
  assert.match(text, /Recorded test result/);
  assert.match(text, /Recorded failure/);
  assert.match(text, /Instrument details/);
  assert.match(text, /Recorded instrument/);
  assert.match(text, /DRAFT - SYNTHETIC DATA - NOT FOR ISSUE/);
  assert.doesNotMatch(text, /Lighting 1|PASS - SYNTHETIC|Earth continuity|AS\/NZS 3000|Test instrument and certification/i);
});

test('TCA2 preview shows saved notice answers without fabricated risk or legal wording', async () => {
  const preview = await previewTextForCode('TCA2', 'solarcell', false, [
    { key:'risk',label:'Recorded risk',type:'TEXT',section:'Assessment',value:'Recorded risk level' },
    { key:'notice',label:'Notice text',type:'TEXT',section:'Customer notice',value:'Approved source text fixture' },
  ]);
  const text = await decodedPdfText(preview.bytes);
  assert.match(text, /Recorded risk/);
  assert.match(text, /Recorded risk level/);
  assert.match(text, /Notice text/);
  assert.match(text, /Approved source text fixture/);
  assert.match(text, /DRAFT - SYNTHETIC DATA - NOT FOR ISSUE/);
  assert.doesNotMatch(text, /Non-compliant - rectification required|Who may carry out the work|SYN-CABLER-0001|Cat6A|AS\/NZS 3000/i);
});

test('JSA and Smoke Alarm preview preserve saved section, field and answer text without inferred results', async () => {
  const savedAnswers = [
    { key:'worker_name',label:'Worker name',type:'TEXT',section:'Personnel',value:'Synthetic worker A' },
    { key:'worker_licence',label:'Licence number',type:'TEXT',section:'Personnel',value:'SYN-LIC-001' },
    { key:'ppe',label:'PPE selected',type:'MULTISELECT',section:'Safety controls',value:'Gloves; eye protection' },
    { key:'task_risk',label:'Task steps and risk',type:'REPEATABLE_TABLE',section:'Task risk matrix',value:'[{"step":"Isolate circuit","risk":"Electric shock","control":"Lock out"}]' },
    { key:'rooms',label:'Alarm room schedule',type:'REPEATABLE_TABLE',section:'Alarm schedule',value:'[{"room":"Hallway","make":"Example Alarm","pass":true}]' },
  ];
  const jsa = await decodedPdfText((await previewTextForCode('JSA', 'solarcell', false, savedAnswers.slice(0,4))).bytes);
  assert.match(jsa, /Personnel/);
  assert.match(jsa, /Worker name/);
  assert.match(jsa, /Synthetic worker A/);
  assert.match(jsa, /Task risk matrix/);
  assert.match(jsa, /Isolate circuit/);
  assert.doesNotMatch(jsa, /Personnel and licences|Task steps and risk controls|NOT ENTERED IN SIGNED FORM/i);
  const smoke = await decodedPdfText((await previewTextForCode('SMOKE_ALARM', 'smart_home', false, [savedAnswers[4],
    { key:'property_type',label:'Dwelling type',type:'DROPDOWN',section:'Property details',value:'Townhouse - synthetic' },
    { key:'hardwired_ref',label:'Electrical CoTC reference',type:'TEXT',section:'Electrical cross-reference',value:'SYN-COTC-001' }])).bytes);
  assert.match(smoke, /Alarm schedule/);
  assert.match(smoke, /Alarm room schedule/);
  assert.match(smoke, /Hallway/);
  assert.match(smoke, /Property details/);
  assert.match(smoke, /Townhouse - synthetic/);
  assert.match(smoke, /Electrical CoTC reference/);
  assert.match(smoke, /SYN-COTC-001/);
  assert.doesNotMatch(smoke, /Smoke alarm compliance status|Smoke alarm schedule and test answers|No hardwired installation is identified/i);
});

test('all five compliance renderers bind workspace/job/customer/site/signed identity and answers for each brand', async () => {
  const brandNames = { solarcell: 'Solarcell', smart_home: 'Gold Coast Smart Home Solutions', cctv: 'Gold Coast CCTV' } as const;
  for (const workspace of ['solarcell', 'smart_home', 'cctv'] as const) for (const code of ['TCA1', 'TCA2', 'COTC', 'JSA', 'SMOKE_ALARM'] as const) {
    const marker = `SYNTHETIC SIGNED ANSWER ${workspace} ${code}`;
    const preview = await previewTextForCode(code, workspace, false, [
      { key: 'answer_marker', label: 'Saved signed answer marker', type: 'TEXT', section: 'Signed source', value: marker },
    ]);
    const pdfText = (await decodedPdfText(preview.bytes)).replace(/\s+/g, '');
    for (const expected of [brandNames[workspace], `SYNTHETIC_CUSTOMER_${workspace}_${code}`,
      `SYNTHETIC_SITE_${workspace}_${code}`, 'synthetic-job-1', 'synthetic-occurrence-1', 'PREVIEW-ONLY',
      marker, 'synthetic-signer-01', '2026-12-17T10:00:00.000Z', 'a'.repeat(64)]) {
      assert.ok(pdfText.includes(expected.replace(/\s+/g, '')), `${workspace}/${code} includes ${expected}`);
    }
    const otherWorkspace = workspace === 'solarcell' ? 'cctv' : 'solarcell';
    assert.equal(pdfText.includes(`SYNTHETIC_CUSTOMER_${otherWorkspace}_${code}`.replace(/\s+/g, '')), false,
      `${workspace}/${code} does not include another workspace customer`);
    assert.equal(pdfText.includes(`SYNTHETIC SIGNED ANSWER ${otherWorkspace} ${code}`.replace(/\s+/g, '')), false,
      `${workspace}/${code} does not include another workspace answer`);
  }
});

test('pdf-lib renders bounded multi-page synthetic previews with non-issuance marks', async () => {
  const sections = Array.from({ length: 8 }, (_, i) => ({ heading: `Synthetic section ${i + 1}`, lines: Array.from({ length: 30 }, (_, n) => `Synthetic fixture row ${n + 1} with preview data only.`) }));
  const bytes = await renderSyntheticPdfPreview({ title: 'Synthetic document preview', sections });
  assert.ok(bytes.length > 1000);
  assert.equal(new TextDecoder().decode(bytes.slice(0, 8)), '%PDF-1.7');
  const doc = await PDFDocument.load(bytes);
  assert.ok(doc.getPageCount() > 1);
  assert.equal(doc.getTitle(), 'Synthetic preview - Synthetic document preview');
  assert.equal(doc.getSubject(), 'Synthetic preview only; not an issued business document.');
  const source = Buffer.from(bytes).toString('latin1');
  const streams: string[] = [];
  for (const match of source.matchAll(/stream\r?\n/g)) {
    const start = match.index! + match[0].length;
    const end = source.indexOf('endstream', start);
    if (end < 0) continue;
    let stop = end;
    while (stop > start && (bytes[stop - 1] === 10 || bytes[stop - 1] === 13)) stop--;
    try { streams.push(inflateSync(bytes.subarray(start, stop)).toString('latin1')); } catch { /* non-Flate streams are not page content */ }
  }
  const watermarkHex = Buffer.from('SYNTHETIC PREVIEW - NOT FOR ISSUE', 'ascii').toString('hex').toUpperCase();
  assert.ok(streams.some(stream => stream.includes(watermarkHex)));
  const draftHex = Buffer.from('DRAFT - SYNTHETIC DATA - NOT FOR ISSUE', 'ascii').toString('hex').toUpperCase();
  assert.ok(streams.some(stream => stream.includes(draftHex)));
});

test('private PDF preview storage verifies bytes and never returns a public URL', async () => {
  const fake = memoryR2();
  const preview = await storeSyntheticPdfPreview({ ENVIRONMENT: 'test', PRIVATE_EVIDENCE: fake.store as never }, {
    title: 'Synthetic quote preview', sections: [{ heading: 'Fixture only', lines: ['No issuer or commercial terms.'] }],
  });
  assert.equal(preview.status, 'PREVIEW_ONLY');
  assert.equal(preview.media_type, 'application/pdf');
  assert.match(preview.storage_key, /^private\/previews\/[0-9a-f-]+\.pdf$/);
  assert.equal(fake.objects.get(preview.storage_key)?.length, preview.byte_length);
  assert.equal(Object.hasOwn(preview, 'public_url'), false);
});

test('private PDF storage is test-only and removes unverifiable objects', async () => {
  const fake = memoryR2();
  await assert.rejects(() => storeSyntheticPdfPreview({ ENVIRONMENT: 'production', PRIVATE_EVIDENCE: fake.store as never }, {
    title: 'Synthetic', sections: [],
  }), (error: unknown) => error instanceof PdfPreviewError && error.code === 'STORAGE_DISABLED');
  assert.equal(fake.objects.size, 0);
  const corrupted = memoryR2({ corruptRead: true });
  await assert.rejects(() => storeSyntheticPdfPreview({ ENVIRONMENT: 'test', PRIVATE_EVIDENCE: corrupted.store as never }, {
    title: 'Synthetic', sections: [],
  }), (error: unknown) => error instanceof PdfPreviewError && error.code === 'STORAGE_VERIFY_FAILED');
  assert.equal(corrupted.objects.size, 0);
  assert.equal(corrupted.deleted.length, 1);
});

test('PDF preview rejects header-like, unsupported Unicode, and oversized input before rendering', async () => {
  await assert.rejects(() => renderSyntheticPdfPreview({ title: 'Synthetic\nInjected', sections: [] }), (error: unknown) => error instanceof PdfPreviewError && error.code === 'INVALID_INPUT');
  await assert.rejects(() => renderSyntheticPdfPreview({ title: 'München', sections: [] }), (error: unknown) => error instanceof PdfPreviewError && error.code === 'INVALID_INPUT');
  await assert.rejects(() => renderSyntheticPdfPreview({ title: 'Synthetic', sections: [{ heading: 'Rows', lines: ['x'.repeat(241)] }] }), (error: unknown) => error instanceof PdfPreviewError && error.code === 'INVALID_INPUT');
  await assert.rejects(() => renderSyntheticPdfPreview({ title: 'Synthetic', sections: [{ heading: 'Table', table: {
    columns: ['Field', 'Value'], rows: [['one cell']],
  } }] }), (error: unknown) => error instanceof PdfPreviewError && error.code === 'INVALID_INPUT');
});

test('revision-bound synthetic document preview requires owner access, completed signoff, and private test storage', async () => {
  const fixture = documentFixture();
  const fake = memoryR2();
  const actor: WorkspaceAuthContext = {
    userId: 'synthetic-owner', email: 'owner@example.invalid', displayName: 'Synthetic Owner',
    providerId: 'test', providerSubjectId: 'synthetic-owner-subject', workspaceId: 'solarcell', role: 'owner_admin',
  };
  const preview = await createRevisionBoundSyntheticDocumentPreview({
    DB: fixture.DB, ENVIRONMENT: 'test', PRIVATE_EVIDENCE: fake.store as never,
  }, actor, {
    workspace_id: 'solarcell', job_id: 'synthetic-job-1', occurrence_key: 'synthetic-occurrence-1',
    answer_version: 2, template_revision_id: 'synthetic-template-revision-v3',
  });
  assert.equal(preview.status, 'PREVIEW_ONLY');
  assert.equal(preview.template_revision_id, 'synthetic-template-revision-v3');
  assert.equal(preview.document_type_id, 'synthetic-document-type');
  assert.equal(preview.media_type, 'application/pdf');
  assert.equal(preview.sha256.length, 64);
  assert.equal(Object.hasOwn(preview, 'public_url'), false);
  assert.equal(fake.objects.get(preview.storage_key)?.length, preview.byte_length);
  assert.equal(fixture.writes, 0, 'synthetic preview does not write an issuance or delivery record');
  const bytes = fake.objects.get(preview.storage_key)!;
  const document = await PDFDocument.load(bytes);
  assert.equal(document.getSubject(), 'Synthetic preview only; not an issued business document.');
  const streams = (await decodedPdfStreams(bytes)).join('\n');
  const syntheticIssuerHex = Buffer.from('SYNTHETIC TEST ISSUER (NO LEGAL ENTITY)', 'ascii').toString('hex').toUpperCase();
  const revisionHex = Buffer.from('synthetic-template-revision-v3', 'ascii').toString('hex').toUpperCase();
  assert.ok(streams.includes(syntheticIssuerHex));
  assert.ok(streams.includes(revisionHex));
  assert.equal(fixture.reads, 2, 'preview checked the published template revision and completed signoff');
});

test('synthetic document preview fails closed for production, mismatched workspace, missing revision, or unsigned job', async () => {
  const actor: WorkspaceAuthContext = {
    userId: 'synthetic-owner', email: 'owner@example.invalid', displayName: 'Synthetic Owner',
    providerId: 'test', providerSubjectId: 'synthetic-owner-subject', workspaceId: 'solarcell', role: 'owner_admin',
  };
  const request = {
    workspace_id: 'solarcell', job_id: 'synthetic-job-1', occurrence_key: 'synthetic-occurrence-1',
    answer_version: 2, template_revision_id: 'synthetic-template-revision-v3',
  };
  const fake = memoryR2();
  const fixture = documentFixture();
  const env = { DB: fixture.DB, ENVIRONMENT: 'test', PRIVATE_EVIDENCE: fake.store as never };
  await assert.rejects(() => createRevisionBoundSyntheticDocumentPreview({ ...env, ENVIRONMENT: 'production' }, actor, request),
    (error: unknown) => error instanceof PdfPreviewError && error.code === 'STORAGE_DISABLED');
  await assert.rejects(() => createRevisionBoundSyntheticDocumentPreview(env, { ...actor, role: 'technician' }, request),
    (error: unknown) => error instanceof PdfPreviewError && error.code === 'ACCESS_DENIED');
  await assert.rejects(() => createRevisionBoundSyntheticDocumentPreview(env, actor, { ...request, workspace_id: 'cctv' }),
    (error: unknown) => error instanceof PdfPreviewError && error.code === 'ACCESS_DENIED');
  const missingRevision = documentFixture({ missingRevision: true });
  await assert.rejects(() => createRevisionBoundSyntheticDocumentPreview({ ...env, DB: missingRevision.DB }, actor, request),
    (error: unknown) => error instanceof PdfPreviewError && error.code === 'REVISION_UNAVAILABLE');
  const missingSignoff = documentFixture({ missingSignoff: true });
  await assert.rejects(() => createRevisionBoundSyntheticDocumentPreview({ ...env, DB: missingSignoff.DB }, actor, request),
    (error: unknown) => error instanceof PdfPreviewError && error.code === 'SIGNOFF_REQUIRED');
  const invalidDigest = documentFixture({ invalidSignoffDigest: true });
  await assert.rejects(() => createRevisionBoundSyntheticDocumentPreview({ ...env, DB: invalidDigest.DB }, actor, request),
    (error: unknown) => error instanceof PdfPreviewError && error.code === 'SIGNOFF_REQUIRED');
  assert.equal(invalidDigest.writes, 0, 'tampered signoff never writes a preview object');
  const mismatchedSnapshot = documentFixture({ snapshotOverrides: { job_id: 'another-job' } });
  await assert.rejects(() => createRevisionBoundSyntheticDocumentPreview({ ...env, DB: mismatchedSnapshot.DB }, actor, request),
    (error: unknown) => error instanceof PdfPreviewError && error.code === 'SIGNOFF_REQUIRED');
  assert.equal(mismatchedSnapshot.writes, 0, 'identity mismatch never writes a preview object');
  const mismatchedForm = documentFixture({ linkedFormRevisionId: 'another-form-revision' });
  await assert.rejects(() => createRevisionBoundSyntheticDocumentPreview({ ...env, DB: mismatchedForm.DB }, actor, request),
    (error: unknown) => error instanceof PdfPreviewError && error.code === 'REVISION_UNAVAILABLE');
  assert.equal(mismatchedForm.writes, 0, 'different linked revision never writes a preview object');
  const absentForm = documentFixture({ linkedFormRevisionId: null });
  await assert.rejects(() => createRevisionBoundSyntheticDocumentPreview({ ...env, DB: absentForm.DB }, actor, request),
    (error: unknown) => error instanceof PdfPreviewError && error.code === 'REVISION_UNAVAILABLE');
  assert.equal(absentForm.writes, 0, 'missing linked revision never writes a preview object');
  for (const [label, sourceOptions] of [['withdrawn', { withdrawn: true }], ['superseded', { hasNewerSignoff: true }]] as const) {
    const invalidSource = documentFixture(sourceOptions);
    await assert.rejects(() => createRevisionBoundSyntheticDocumentPreview({ ...env, DB: invalidSource.DB }, actor, request),
      (error: unknown) => error instanceof PdfPreviewError && error.code === 'SIGNOFF_REQUIRED', label);
    assert.equal(invalidSource.writes, 0, `${label} signoff never writes a preview object`);
  }
  assert.equal(fake.objects.size, 0, 'rejected requests never write private objects');
  assert.equal(fixture.writes, 0, 'rejected requests never create issue or delivery records');
});

test('synthetic compliance PDF renders pinned signer_name and assigned_technician, and marks missing historical signer_name', async () => {
  const withNames = await renderSyntheticComplianceDocumentPreview({
    document_code: 'JSA',
    document_title: 'JSA Risk Assessment',
    workspace_id: 'solarcell',
    job_id: 'synthetic-job-mark',
    retention_policy: '5_YEARS',
    template_content_lines: ['Synthetic JSA'],
    template_revision_id: 'rev-1',
    template_version: 'v1',
    occurrence_key: 'mandatory:1',
    answer_version: 1,
    snapshot_digest: 'b'.repeat(64),
    signer_id: 'usr_local_admin_solarcell',
    signer_name: 'Alice Signer',
    assigned_technician: 'Mark Thompson',
    signed_at: '2026-12-23T00:00:00.000Z',
  });
  const textWithNames = await decodedPdfText(withNames);
  assert.ok(textWithNames.includes('Alice Signer'), 'renders pinned Alice Signer display name');
  assert.ok(textWithNames.includes('Mark Thompson'), 'renders pinned Mark Thompson technician name');
  assert.ok(textWithNames.includes('usr_local_admin_solarcell'), 'retains signer user ID for audit');

  const nonAscii = await renderSyntheticComplianceDocumentPreview({
    document_code: 'JSA',
    document_title: 'JSA Risk Assessment',
    workspace_id: 'solarcell',
    job_id: 'synthetic-job-unicode',
    retention_policy: '5_YEARS',
    template_content_lines: ['Synthetic JSA'],
    template_revision_id: 'rev-1',
    template_version: 'v1',
    occurrence_key: 'mandatory:1',
    answer_version: 1,
    snapshot_digest: 'd'.repeat(64),
    signer_id: 'usr_unicode',
    signer_name: 'Jörg — 東京',
    assigned_technician: 'Mark 🚀 Thompson',
    signed_at: '2026-12-23T00:00:00.000Z',
  });
  assert.ok(nonAscii.byteLength > 0, 'non-ASCII signer and technician names render safely without throwing');

  const historical = await renderSyntheticComplianceDocumentPreview({
    document_code: 'JSA',
    document_title: 'JSA Risk Assessment',
    workspace_id: 'solarcell',
    job_id: 'synthetic-job-legacy',
    retention_policy: '5_YEARS',
    template_content_lines: ['Synthetic JSA'],
    template_revision_id: 'rev-1',
    template_version: 'v1',
    occurrence_key: 'mandatory:1',
    answer_version: 1,
    snapshot_digest: 'c'.repeat(64),
    signer_id: 'usr_legacy',
    signed_at: '2026-12-20T00:00:00.000Z',
  });
  const textHistorical = await decodedPdfText(historical);
  assert.ok(textHistorical.includes('[HISTORICAL SIGNER NAME NOT RECORDED]'), 'explicitly marks missing historical signer name');
});
