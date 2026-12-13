import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { PDFDocument } from 'pdf-lib';
import { PdfPreviewError, renderSyntheticPdfPreview, storeSyntheticPdfPreview } from '../backend/modules/documents/pdfPreview.ts';
import { createRevisionBoundSyntheticDocumentPreview } from '../backend/modules/documents/syntheticDocumentPreview.ts';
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

function documentFixture(options?: { missingRevision?: boolean; missingSignoff?: boolean }) {
  const revision = options?.missingRevision ? null : {
    id: 'synthetic-template-revision-v3', version: 'v3', document_type_id: 'synthetic-document-type',
    document_title: 'Synthetic completion record', content: 'Synthetic completion preview\nNo customer data or legal terms.',
  };
  const signoff = options?.missingSignoff ? null : { digest: 'a'.repeat(64) };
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
            return signoff;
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

function decodedPdfStreams(bytes: Uint8Array): string[] {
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
  return streams;
}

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
  const streams = decodedPdfStreams(bytes).join('\n');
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
  assert.equal(fake.objects.size, 0, 'rejected requests never write private objects');
  assert.equal(fixture.writes, 0, 'rejected requests never create issue or delivery records');
});
