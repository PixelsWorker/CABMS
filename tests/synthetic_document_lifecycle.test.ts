import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createLocalD1Database, type LocalD1Database } from '../backend/db/d1.ts';
import { PdfPreviewError } from '../backend/modules/documents/pdfPreview.ts';
import { createSyntheticDocumentLifecycle, retrieveSyntheticDocumentLifecycle } from '../backend/modules/documents/syntheticDocumentPreview.ts';
import type { Env, WorkspaceAuthContext } from '../backend/types.ts';

const actor: WorkspaceAuthContext = {
  userId: 'issuer-test-owner', email: 'owner@example.invalid', displayName: 'Synthetic owner',
  providerId: 'test', providerSubjectId: 'owner-subject', workspaceId: 'solarcell', role: 'owner_admin',
};
const request = {
  workspace_id: 'solarcell', job_id: 'job-synthetic-1', occurrence_key: 'form-cotc',
  answer_version: 1, template_revision_id: 'revision-cotc-v1', idempotency_key: 'synthetic-receipt-0001',
};

const signoffSnapshot = { schema_version: 1, workspace_id: 'solarcell', job_id: 'job-synthetic-1',
  occurrence_key: 'form-cotc', form_revision_id: 'form-revision-cotc', answer_version: 1,
  answers: { inspection_result: 'PASS - synthetic saved answer', site_address: '1 Example Street [SYNTHETIC]' },
  signer: 'synthetic-user-1', signed_at: '2026-12-17T10:00:00.000Z' };
const canonicalJson = (value: unknown): string => Array.isArray(value) ? `[${value.map(canonicalJson).join(',')}]`
  : value !== null && typeof value === 'object' ? `{${Object.keys(value as object).sort()
    .map(key => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(',')}}`
    : JSON.stringify(value);
async function signoffDigest(value: unknown) {
  const bytes = new TextEncoder().encode(canonicalJson(value));
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2, '0')).join('');
}
async function legacySourceDigest(value: unknown) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2, '0')).join('');
}

interface FixtureFormField {
  key: string;
  label: string;
  type: string;
  section: string;
}

function fakeD1(options: { formFields?: FixtureFormField[]; answers?: Record<string, unknown>; documentCode?: string; linkedFormRevisionId?: string | null; signoffRevisionId?: string; signoffDigest?: string;
  identityOverrides?: Partial<{ customer_name: string; site_address: string; brand_id: string; trading_name: string; assigned_technician: string | null }>;
  withdrawn?: boolean; hasNewerSignoff?: boolean;
  signoffSnapshotOverrides?: Partial<{ schema_version: number; workspace_id: string; job_id: string; occurrence_key: string;
    form_revision_id: string; answer_version: number }> } = {}) {
  const receipts = new Map<string, Record<string, unknown>>();
  const byIdempotency = new Map<string, string>();
  let revisionCode = options.documentCode ?? 'COTC';
  const DB = {
    prepare(query: string) {
      let params: unknown[] = [];
      const stmt = {
        bind(...values: unknown[]) { params = values; return stmt; },
        async first<T>() {
          if (query.includes('FROM template_revisions r')) {
            if (!['revision-cotc-v1','revision-tca2-v1','revision-jsa-v1','revision-smoke-v1'].includes(String(params[0]))) return null;
            return { id: params[0], version: 'v1', content: 'COMPLIANCE CERTIFICATE\n[[CUSTOMER_NAME]]\n[[SITE_ADDRESS]]\nTEST TEMPLATE ONLY',
              document_type_id: revisionCode === 'TCA2' ? 'doc-tca2' : revisionCode === 'JSA' ? 'doc-jsa' : revisionCode === 'SMOKE_ALARM' ? 'doc-smoke' : 'doc-cotc',
              document_type_code: revisionCode, document_title: revisionCode === 'TCA2' ? 'TCA2 synthetic notice' : revisionCode === 'JSA' ? 'Synthetic JSA' : revisionCode === 'SMOKE_ALARM' ? 'Synthetic smoke alarm certificate' : 'Certificate of Test and Compliance',
              linked_form_revision_id: options.linkedFormRevisionId === undefined ? 'form-revision-cotc' : options.linkedFormRevisionId } as T;
          }
          if (query.includes('FROM compliance_signoffs')) {
            if (options.withdrawn || options.hasNewerSignoff) return null;
            assert.match(query, /j\.workspace_id=s\.workspace_id/, 'job customer snapshot joins on workspace and job');
            assert.match(query, /WHERE s\.workspace_id=\? AND s\.job_id=\?/, 'signoff lookup binds the requested workspace');
            const snapshot = { ...signoffSnapshot, workspace_id: String(params[0]), job_id: String(params[1]),
              occurrence_key: String(params[2]), answer_version: Number(params[3]),
              form_revision_id: options.signoffRevisionId ?? 'form-revision-cotc',
              answers: options.answers ?? signoffSnapshot.answers,
              ...options.signoffSnapshotOverrides };
            return { digest: options.signoffDigest ?? await signoffDigest(snapshot), snapshot_json: JSON.stringify(snapshot),
              revision_id: options.signoffRevisionId ?? 'form-revision-cotc',
              customer_name: options.identityOverrides?.customer_name ?? (String(params[0]) === 'solarcell' ? 'Solarcell synthetic customer' : 'CCTV-only customer'),
              site_address: options.identityOverrides?.site_address ?? (String(params[0]) === 'solarcell' ? '1 Solar Street [SYNTHETIC]' : '9 Camera Road [SYNTHETIC]'),
              brand_id: options.identityOverrides?.brand_id ?? (String(params[0]) === 'solarcell' ? 'solarcell' : 'cctv'),
              trading_name: options.identityOverrides?.trading_name ?? (String(params[0]) === 'solarcell' ? 'Solarcell Workspace Trading' : 'CCTV Workspace Trading'),
              assigned_technician: options.identityOverrides?.assigned_technician ?? (String(params[0]) === 'solarcell' ? 'Solarcell Technician' : null) } as T;
          }
          if (query.includes('FROM synthetic_document_preview_receipts')) {
            const row = query.includes('idempotency_key=?')
              ? receipts.get(byIdempotency.get(`${params[0]}\0${params[1]}`) ?? '')
              : receipts.get(String(params[0]));
            if (!row || row.workspace_id !== (query.includes('idempotency_key=?') ? params[0] : params[1])) return null;
            if (query.includes("state='READY_FOR_TEST_DELIVERY'") && row.state !== 'READY_FOR_TEST_DELIVERY') return null;
            return { ...row } as T;
          }
          throw new Error(`Unexpected first query: ${query}`);
        },
        async all<T>() {
          if (query.includes('FROM form_sections s JOIN form_fields f')) {
            assert.deepEqual(params, [request.workspace_id, options.signoffRevisionId ?? 'form-revision-cotc']);
            assert.match(query, /ORDER BY s\.display_order,s\.id,f\.display_order,f\.id LIMIT 65/);
            return { results: (options.formFields ?? [
              { key: 'inspection_result', label: 'Inspection result', type: 'PASS_FAIL', section: 'Tests' },
              { key: 'site_address', label: 'Site address', type: 'TEXT', section: 'Property' },
            ]) as T[] };
          }
          throw new Error(`Unexpected all query: ${query}`);
        },
        async run() {
          if (query.includes('INSERT INTO synthetic_document_preview_receipts')) {
            const [id, workspace, job, occurrence, answerVersion, revisionId, documentType, key, issuer, sourceHash,
              contentHash, storageKey, byteLength, createdBy, createdAt, retentionPolicy, retentionUntil] = params as Array<string | number>;
            const composite = `${workspace}\0${key}`;
            if (!byIdempotency.has(composite)) {
              const row = { preview_id: id, workspace_id: workspace, job_id: job, occurrence_key: occurrence,
                answer_version: answerVersion, template_revision_id: revisionId, document_type_id: documentType,
                idempotency_key: key, issuer_label: issuer, source_sha256: sourceHash, content_sha256: contentHash,
                private_object_key: storageKey, byte_length: byteLength, state: 'RESERVED', created_by: createdBy,
                created_at_ms: createdAt, retention_policy: retentionPolicy, retention_until_ms: retentionUntil };
              receipts.set(String(id), row); byIdempotency.set(composite, String(id));
            }
            return { meta: { changes: 1 } };
          }
          if (query.includes('UPDATE synthetic_document_preview_receipts')) {
            const row = receipts.get(String(params[0]));
            if (!row || row.state !== 'RESERVED' || row.content_sha256 !== params[1]) return { meta: { changes: 0 } };
            row.state = 'READY_FOR_TEST_DELIVERY'; return { meta: { changes: 1 } };
          }
          throw new Error(`Unexpected run query: ${query}`);
        },
      };
      return stmt;
    },
  } as unknown as Env['DB'];
  return { DB, receipts, setDocumentCode(code: string) { revisionCode = code; },
    seedReceipt(row: Record<string, unknown>) {
      receipts.set(String(row.preview_id), row);
      byIdempotency.set(`${row.workspace_id}\0${row.idempotency_key}`, String(row.preview_id));
    } };
}

test('synthetic lifecycle rejects a published output linked to a different signed form revision', async () => {
  const db = fakeD1({ linkedFormRevisionId: 'form-revision-v2', signoffRevisionId: 'form-revision-v1' });
  const bucket = fakeBucket();
  const env = { DB: db.DB, ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: bucket.store as never };
  await assert.rejects(() => createSyntheticDocumentLifecycle(env, actor, request),
    (error: unknown) => error instanceof PdfPreviewError && error.code === 'REVISION_UNAVAILABLE');
  assert.equal(db.receipts.size, 0);
  assert.equal(bucket.objects.size, 0);
});

test('synthetic lifecycle rejects an absent published form revision', async () => {
  const db = fakeD1({ linkedFormRevisionId: null });
  const bucket = fakeBucket();
  const env = { DB: db.DB, ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: bucket.store as never };
  await assert.rejects(() => createSyntheticDocumentLifecycle(env, actor, request),
    (error: unknown) => error instanceof PdfPreviewError && error.code === 'REVISION_UNAVAILABLE');
  assert.equal(db.receipts.size, 0);
  assert.equal(bucket.objects.size, 0);
});

test('synthetic lifecycle rejects withdrawn or superseded signoffs before persistence', async t => {
  for (const [label, options] of [['withdrawn', { withdrawn: true }], ['superseded', { hasNewerSignoff: true }]] as const) {
    await t.test(label, async () => {
      const db = fakeD1(options);
      const bucket = fakeBucket();
      const env = { DB: db.DB, ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: bucket.store as never };
      await assert.rejects(() => createSyntheticDocumentLifecycle(env, actor, request),
        (error: unknown) => error instanceof PdfPreviewError && error.code === 'SIGNOFF_REQUIRED');
      assert.equal(db.receipts.size, 0);
      assert.equal(bucket.objects.size, 0);
    });
  }
});

test('synthetic lifecycle rejects a signoff whose snapshot does not match its stored digest', async () => {
  const db = fakeD1({ signoffDigest: 'a'.repeat(64) });
  const bucket = fakeBucket();
  const env = { DB: db.DB, ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: bucket.store as never };
  await assert.rejects(() => createSyntheticDocumentLifecycle(env, actor, request),
    (error: unknown) => error instanceof PdfPreviewError && error.code === 'SIGNOFF_REQUIRED');
  assert.equal(db.receipts.size, 0);
  assert.equal(bucket.objects.size, 0);
});

test('synthetic lifecycle rejects validly hashed snapshots with mismatched identity or version', async t => {
  const cases = [
    ['schema version', { schema_version: 2 }],
    ['workspace', { workspace_id: 'cctv' }],
    ['job', { job_id: 'job-other' }],
    ['occurrence', { occurrence_key: 'other-form' }],
    ['form revision', { form_revision_id: 'form-revision-other' }],
    ['answer version', { answer_version: 2 }],
  ] as const;
  for (const [label, signoffSnapshotOverrides] of cases) await t.test(label, async () => {
    const db = fakeD1({ signoffSnapshotOverrides });
    const bucket = fakeBucket();
    const env = { DB: db.DB, ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: bucket.store as never };
    await assert.rejects(() => createSyntheticDocumentLifecycle(env, actor, request),
      (error: unknown) => error instanceof PdfPreviewError && error.code === 'SIGNOFF_REQUIRED');
    assert.equal(db.receipts.size, 0);
    assert.equal(bucket.objects.size, 0);
  });
});

function fakeBucket(options: { failFirstPut?: boolean; raceObject?: Uint8Array } = {}) {
  const objects = new Map<string, Uint8Array>();
  let fail = options.failFirstPut ?? false;
  let putCount = 0;
  return {
    objects,
    get putCount() { return putCount; },
    store: {
      async put(key: string, value: Uint8Array, putOptions?: { onlyIf?: Headers }) {
        assert.equal(putOptions?.onlyIf?.get('If-None-Match'), '*');
        if (options.raceObject) objects.set(key, Uint8Array.from(options.raceObject));
        if (objects.has(key)) return null;
        if (fail) { fail = false; throw new Error('synthetic transient put failure'); }
        putCount++;
        objects.set(key, Uint8Array.from(value));
      },
      async get(key: string) {
        const data = objects.get(key); if (!data) return null;
        return { size: data.length, async arrayBuffer() { return Uint8Array.from(data).buffer; } };
      },
      async delete(key: string) { objects.delete(key); },
    },
  };
}

async function legacyReceiptRow(state: 'RESERVED' | 'READY_FOR_TEST_DELIVERY', answers: Record<string, unknown> = signoffSnapshot.answers) {
  const legacySource = {
    workspace_id: request.workspace_id, job_id: request.job_id, occurrence_key: request.occurrence_key,
    answer_version: request.answer_version, signoff_digest: await signoffDigest({ ...signoffSnapshot, answers }),
    template_revision_id: request.template_revision_id, template_version: 'v1',
    template_content: 'COMPLIANCE CERTIFICATE\n[[CUSTOMER_NAME]]\n[[SITE_ADDRESS]]\nTEST TEMPLATE ONLY',
    document_type_id: 'doc-cotc', idempotency_key: request.idempotency_key,
  };
  const bytes = new TextEncoder().encode('%PDF-1.7\nLEGACY STORED CONTENT');
  return {
    row: {
      preview_id: 'legacy-preview-0001', workspace_id: request.workspace_id, job_id: request.job_id,
      occurrence_key: request.occurrence_key, answer_version: request.answer_version,
      template_revision_id: request.template_revision_id, document_type_id: 'doc-cotc',
      idempotency_key: request.idempotency_key, issuer_label: 'SYNTHETIC TEST ISSUER (NO LEGAL ENTITY)',
      source_sha256: await legacySourceDigest(legacySource),
      content_sha256: Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2, '0')).join(''),
      private_object_key: 'private/synthetic-document-previews/legacy-preview-0001.pdf', byte_length: bytes.length,
      state, created_by: actor.userId, created_at_ms: Date.UTC(2026, 11, 13),
      retention_policy: 'COTC_MINIMUM_5_YEARS', retention_until_ms: Date.UTC(2031, 11, 13),
    }, bytes,
  };
}

async function changedRendererReceiptRow(state: 'RESERVED' | 'READY_FOR_TEST_DELIVERY', answers: Record<string, unknown> = signoffSnapshot.answers) {
  const source = {
    workspace_id: request.workspace_id, job_id: request.job_id, occurrence_key: request.occurrence_key,
    answer_version: request.answer_version, signoff_digest: await signoffDigest({ ...signoffSnapshot, answers }),
    job_identity: { customer_name: 'Solarcell synthetic customer', site_address: '1 Solar Street [SYNTHETIC]',
      brand_id: 'solarcell', assigned_technician: 'Solarcell Technician' },
    issuer_profile: { trading_name: 'Solarcell Workspace Trading' },
    template_revision_id: request.template_revision_id, template_version: 'v1',
    template_content: 'COMPLIANCE CERTIFICATE\n[[CUSTOMER_NAME]]\n[[SITE_ADDRESS]]\nTEST TEMPLATE ONLY',
    document_type_id: 'doc-cotc', idempotency_key: request.idempotency_key,
  };
  const bytes = new TextEncoder().encode('%PDF-1.7\nPREVIOUS RENDERER OUTPUT');
  return {
    row: {
      preview_id: 'previous-renderer-preview-0001', workspace_id: request.workspace_id, job_id: request.job_id,
      occurrence_key: request.occurrence_key, answer_version: request.answer_version,
      template_revision_id: request.template_revision_id, document_type_id: 'doc-cotc',
      idempotency_key: request.idempotency_key, issuer_label: 'SYNTHETIC TEST ISSUER (NO LEGAL ENTITY)',
      source_sha256: await legacySourceDigest(source),
      content_sha256: Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2, '0')).join(''),
      private_object_key: 'private/synthetic-document-previews/previous-renderer-preview-0001.pdf',
      byte_length: bytes.length, state, created_by: actor.userId, created_at_ms: Date.UTC(2026, 11, 13),
      retention_policy: 'COTC_MINIMUM_5_YEARS', retention_until_ms: Date.UTC(2031, 11, 13),
    }, bytes,
  };
}

function decodedPdfStreams(bytes: Uint8Array): string[] {
  const source = Buffer.from(bytes).toString('latin1');
  const streams: string[] = [];
  for (const match of source.matchAll(/stream\r?\n/g)) {
    const start = match.index! + match[0].length; const end = source.indexOf('endstream', start);
    if (end < 0) continue;
    let stop = end; while (stop > start && (bytes[stop - 1] === 10 || bytes[stop - 1] === 13)) stop--;
    try { streams.push(inflateSync(bytes.subarray(start, stop)).toString('latin1')); } catch { /* object streams are not page text */ }
  }
  return streams;
}

test('synthetic issue lifecycle pins revision/signoff, stores verified bytes, and replays by idempotency key', async () => {
  const db = fakeD1(); const bucket = fakeBucket();
  const env = { DB: db.DB, ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: bucket.store as never };
  const first = await createSyntheticDocumentLifecycle(env, actor, request, { now: () => Date.UTC(2026, 11, 13) });
  const expandedSource = {
    workspace_id: request.workspace_id, job_id: request.job_id, occurrence_key: request.occurrence_key,
    answer_version: request.answer_version, signoff_digest: await signoffDigest(signoffSnapshot),
    job_identity: { customer_name: 'Solarcell synthetic customer', site_address: '1 Solar Street [SYNTHETIC]',
      brand_id: 'solarcell', assigned_technician: 'Solarcell Technician' },
    issuer_profile: { trading_name: 'Solarcell Workspace Trading' },
    template_revision_id: request.template_revision_id, template_version: 'v1',
    template_content: 'COMPLIANCE CERTIFICATE\n[[CUSTOMER_NAME]]\n[[SITE_ADDRESS]]\nTEST TEMPLATE ONLY',
    document_type_id: 'doc-cotc', idempotency_key: request.idempotency_key,
  };
  assert.equal(first.source_sha256, await legacySourceDigest(expandedSource),
    'expanded source hash uses JSON.stringify and the seeded job/workspace identity fields');
  assert.equal(first.state, 'READY_FOR_TEST_DELIVERY');
  assert.equal(first.issuer_label, 'SYNTHETIC TEST ISSUER (NO LEGAL ENTITY)');
  assert.equal(first.retention_until_ms, Date.UTC(2031, 11, 13));
  assert.equal(db.receipts.size, 1); assert.equal(bucket.objects.size, 1);
  const legacySource = {
    workspace_id: request.workspace_id, job_id: request.job_id, occurrence_key: request.occurrence_key,
    answer_version: request.answer_version, signoff_digest: await signoffDigest(signoffSnapshot),
    template_revision_id: request.template_revision_id, template_version: 'v1',
    template_content: expandedSource.template_content, document_type_id: 'doc-cotc', idempotency_key: request.idempotency_key,
  };
  assert.notEqual(first.source_sha256, await legacySourceDigest(legacySource),
    'the new receipt digest is not confused with the legacy source encoding');
  const replay = await createSyntheticDocumentLifecycle(env, actor, request, { now: () => Date.UTC(2027, 0, 1) });
  assert.equal(replay.id, first.id); assert.equal(db.receipts.size, 1); assert.equal(bucket.objects.size, 1);
  const retrieved = await retrieveSyntheticDocumentLifecycle(env, actor, 'solarcell', first.id);
  assert.equal(retrieved.receipt.content_sha256, first.content_sha256);
  assert.equal(retrieved.bytes.length, first.byte_length);
  assert.equal(new TextDecoder().decode(retrieved.bytes.slice(0, 8)), '%PDF-1.7');
  await assert.rejects(() => createSyntheticDocumentLifecycle(env, actor, { ...request, job_id: 'job-other-2' }),
    (error: unknown) => error instanceof PdfPreviewError && error.code === 'IDEMPOTENCY_CONFLICT');
  const changedProfileDb = fakeD1({ identityOverrides: { trading_name: 'Changed Workspace Trading' } });
  changedProfileDb.seedReceipt(db.receipts.get(first.id)!);
  const changedProfileEnv = { ...env, DB: changedProfileDb.DB };
  await assert.rejects(() => createSyntheticDocumentLifecycle(changedProfileEnv, actor, request),
    (error: unknown) => error instanceof PdfPreviewError && error.code === 'IDEMPOTENCY_CONFLICT');
  await assert.rejects(() => retrieveSyntheticDocumentLifecycle(env, { ...actor, workspaceId: 'cctv' }, 'cctv', first.id),
    (error: unknown) => error instanceof PdfPreviewError && error.code === 'RECEIPT_UNAVAILABLE');
  const bytes = bucket.objects.get(first.storage_key)!;
  const rendered = decodedPdfStreams(bytes).join('\n');
  for (const expected of ['SYNTHETIC TEST ISSUER (NO LEGAL ENTITY)', 'COTC_MINIMUM_5_YEARS', 'Template revision']) {
    assert.ok(rendered.includes(Buffer.from(expected, 'ascii').toString('hex').toUpperCase()), `synthetic PDF includes ${expected}`);
  }
  for (const expected of ['PASS - synthetic saved answer', '1 Example Street [SYNTHETIC]', 'synthetic-user-1', '2026-12-17T10:00:00.000Z']) {
    assert.ok(rendered.includes(Buffer.from(expected, 'ascii').toString('hex').toUpperCase()), `signed snapshot data is bound into the PDF: ${expected}`);
  }
  assert.ok(rendered.includes(Buffer.from('Solarcell synthetic customer', 'ascii').toString('hex').toUpperCase()));
  assert.ok(rendered.includes(Buffer.from('1 Solar Street [SYNTHETIC]', 'ascii').toString('hex').toUpperCase()));
  assert.equal(rendered.includes(Buffer.from('CCTV-only customer', 'ascii').toString('hex').toUpperCase()), false,
    'another workspace customer cannot appear in the preview');
  bucket.objects.set(first.storage_key, Uint8Array.from([...bytes, 0]));
  await assert.rejects(() => retrieveSyntheticDocumentLifecycle(env, actor, 'solarcell', first.id),
    (error: unknown) => error instanceof PdfPreviewError && error.code === 'STORAGE_VERIFY_FAILED');
  await assert.rejects(() => createSyntheticDocumentLifecycle(env, actor, request),
    (error: unknown) => error instanceof PdfPreviewError && error.code === 'STORAGE_VERIFY_FAILED');
});

test('lifecycle renders all saved textual fields without a 31-row or 220-character cutoff', async () => {
  const formFields = Array.from({ length: 46 }, (_, index) => ({
    key: `field_${index}`, label: 'Repeated label', type: 'TEXT', section: `Section ${index}`,
  }));
  const answers = Object.fromEntries(formFields.map((field, index) => [field.key, `SAVED_${String(index).padStart(2, '0')}`]));
  const longAnswer = `${'recorded '.repeat(25)}LONG_TAIL`;
  assert.ok(longAnswer.length > 220 && longAnswer.length <= 240);
  formFields.push(
    { key: 'long', label: 'Long response', type: 'TEXT', section: 'Details' },
    { key: 'attachment', label: 'Attachment', type: 'FILE', section: 'Details' },
    { key: 'unanswered', label: 'Unanswered fixture label', type: 'TEXT', section: 'Details' },
  );
  const db = fakeD1({ formFields, answers: { ...answers, long: longAnswer, attachment: 'PRIVATE_PAYLOAD_MARKER' } });
  const bucket = fakeBucket();
  const env = { DB: db.DB, ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: bucket.store as never };
  const receipt = await createSyntheticDocumentLifecycle(env, actor, request);
  const rendered = decodedPdfStreams(bucket.objects.get(receipt.storage_key)!).join('\n');
  const hex = (value: string) => Buffer.from(value, 'ascii').toString('hex').toUpperCase();
  for (const answer of [...Object.values(answers), 'LONG_TAIL', 'Section 45']) {
    assert.ok(rendered.includes(hex(answer)), `signed answer data includes ${answer}`);
  }
  for (const excluded of ['Unanswered fixture label', 'PRIVATE_PAYLOAD_MARKER', 'PASS - SYNTHETIC']) {
    assert.ok(!rendered.includes(hex(excluded)), `preview omits ${excluded}`);
  }
});

test('JSA-001 renderer normalization keeps safe retention default and source-oriented layout without private payloads', async () => {
  const jsaFields: FixtureFormField[] = [
    { key: 'job_reference', label: 'Job reference', type: 'TEXT', section: 'Job details' },
    { key: 'person_name', label: 'Person name', type: 'TEXT', section: 'Personnel' },
    { key: 'likelihood', label: 'Likelihood', type: 'DROPDOWN', section: 'Risk matrix' },
    { key: 'task_step', label: 'Task step', type: 'TEXT', section: 'Task assessment' },
    { key: 'ppe_item', label: 'PPE item', type: 'TEXT', section: 'PPE' },
    { key: 'permit_required', label: 'Permit required', type: 'CHECKBOX', section: 'Permits' },
    { key: 'nearest_hospital', label: 'Nearest hospital', type: 'TEXT', section: 'Emergency' },
    { key: 'worker_name', label: 'Worker name', type: 'TEXT', section: 'Worker declaration' },
    { key: 'form_number', label: 'Form number', type: 'TEXT', section: 'Document control' },
    { key: 'custom_site_note', label: 'Additional client note', type: 'TEXT', section: 'Site-specific notes' },
    { key: 'worker_signature', label: 'Worker signature', type: 'SIGNATURE', section: 'Worker declaration' },
    { key: 'site_photo', label: 'Site photo', type: 'PHOTO', section: 'Task assessment' },
  ];
  const answers = Object.fromEntries(jsaFields.map(field => [field.key,
    field.type === 'SIGNATURE' ? 'PRIVATE_SIGNATURE_PAYLOAD' : field.type === 'PHOTO' ? 'PRIVATE_PHOTO_PAYLOAD' : `SYNTHETIC_${field.key}`]));
  const db = fakeD1({ formFields: jsaFields, answers, documentCode: 'JSA-001',
    identityOverrides: { trading_name: 'Solarcell Trading Fixture' } });
  const bucket = fakeBucket();
  const env = { DB: db.DB, ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: bucket.store as never };
  const receipt = await createSyntheticDocumentLifecycle(env, actor,
    { ...request, idempotency_key: 'synthetic-jsa-layout-0001' }, { now: () => Date.UTC(2026, 11, 13) });
  assert.equal(receipt.retention_until_ms, Date.UTC(2027, 11, 13),
    'JSA-001 retains the reviewed one-year default retention period');
  const bytes = bucket.objects.get(receipt.storage_key)!;
  const renderedPages = decodedPdfStreams(bytes);
  const rendered = renderedPages.join('\n');
  const hex = (value: string) => Buffer.from(value, 'ascii').toString('hex').toUpperCase();
  for (const heading of [
    '1. Job and site details', '2. Personnel and competency', '3. Risk assessment matrix',
    '4. Task, hazards and controls', '5. PPE and equipment', '6. Isolation, permits and high-risk work',
    '7. Emergency preparedness', '8. Worker declarations', '9. Document control',
  ]) assert.ok(rendered.includes(hex(heading)), `JSA section appears: ${heading}`);
  for (const text of ['Almost certain', 'Insignificant', 'Possible', 'Rare', 'extreme-risk', 'approval before work starts']) {
    assert.ok(rendered.includes(hex(text)), `JSA source risk guidance appears: ${text}`);
  }
  assert.ok(rendered.includes(hex('SYNTHETIC_job_reference')));
  assert.equal(rendered.split(hex('Additional client note')).length - 1, 1, 'an unmapped/custom saved JSA field is rendered exactly once');
  assert.equal(rendered.split(hex('SYNTHETIC_custom_site_note')).length - 1, 1, 'the custom signed answer is rendered exactly once');
  assert.ok(rendered.includes(hex('TEST TEMPLATE ONLY')), 'published template text remains in the JSA preview');
  assert.ok(rendered.includes(hex('Issuing business (workspace profile)')));
  assert.ok(rendered.includes(hex('Solarcell Trading Fixture')));
  assert.equal(rendered.includes(hex('Solarcell Trading Fixture [SYNTHETIC PROFILE VALUE]')), false,
    'recorded workspace values are not mislabeled as synthetic');
  assert.ok(rendered.includes(hex('DRAFT - SYNTHETIC DATA - NOT FOR ISSUE')));
  const pageCount = (Buffer.from(bytes).toString('latin1').match(/\/Type\s*\/Page\b/g) ?? []).length;
  assert.ok(pageCount >= 2, 'the complete source-oriented JSA layout spans more than one rendered page');
  const watermarkHex = hex('DRAFT - SYNTHETIC DATA - NOT FOR ISSUE');
  assert.ok(rendered.split(watermarkHex).length - 1 >= pageCount,
    'each page includes the synthetic NOT FOR ISSUE label');
  assert.equal(rendered.includes(hex('PRIVATE_SIGNATURE_PAYLOAD')), false, 'raw signature payload is not rendered');
  assert.equal(rendered.includes(hex('PRIVATE_PHOTO_PAYLOAD')), false, 'raw photo payload is not rendered');
});

test('JSA synthetic renderer chunks 64 custom signed fields into bounded tables exactly once', async () => {
  const fields: FixtureFormField[] = Array.from({ length: 64 }, (_, index) => ({
    key: `custom_${String(index).padStart(2, '0')}`,
    label: `Custom field ${String(index).padStart(2, '0')}`,
    type: 'TEXT', section: `Extension section ${index % 3}`,
  }));
  const answers = Object.fromEntries(fields.map(field => [field.key, `CUSTOM_VALUE_${field.key}`]));
  const db = fakeD1({ formFields: fields, answers, documentCode: 'JSA' });
  const bucket = fakeBucket();
  const env = { DB: db.DB, ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: bucket.store as never };
  const receipt = await createSyntheticDocumentLifecycle(env, actor,
    { ...request, idempotency_key: 'synthetic-jsa-custom-64-fields' }, { now: () => Date.UTC(2026, 11, 13) });
  const bytes = bucket.objects.get(receipt.storage_key)!;
  const rendered = decodedPdfStreams(bytes).join('\n');
  const hex = (value: string) => Buffer.from(value, 'ascii').toString('hex').toUpperCase();
  assert.ok(rendered.includes(hex('9. Document control (continued)')),
    'more than 32 additional fields split into a continuation section rather than exceeding the PDF table limit');
  for (const field of fields) {
    assert.equal(rendered.split(hex(field.label)).length - 1, 1, `${field.label} appears exactly once`);
    assert.equal(rendered.split(hex(answers[field.key])).length - 1, 1, `${field.key} answer appears exactly once`);
  }
  assert.ok(rendered.includes(hex('TEST TEMPLATE ONLY')), 'chunking retains pinned template text');
  assert.ok(rendered.includes(hex('DRAFT - SYNTHETIC DATA - NOT FOR ISSUE')));
});

test('lifecycle refuses form-query overflow and oversized saved values before reserving or storing a preview', async () => {
  const formFields = Array.from({ length: 65 }, (_, index) => ({
    key: `field_${index}`, label: `Field ${index}`, type: 'TEXT', section: 'All fields',
  }));
  for (const options of [
    { formFields },
    { formFields: formFields.slice(0, 1), answers: { field_0: 'recorded '.repeat(30).trim() } },
  ]) {
    const db = fakeD1(options);
    const bucket = fakeBucket();
    const env = { DB: db.DB, ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: bucket.store as never };
    await assert.rejects(() => createSyntheticDocumentLifecycle(env, actor, request), { code: 'INVALID_INPUT' });
    assert.equal(db.receipts.size, 0);
    assert.equal(bucket.objects.size, 0);
  }
});

test('TCA2 RESERVED retry restores only exact current candidate bytes', async () => {
  const db = fakeD1(); db.setDocumentCode('TCA2'); const bucket = fakeBucket({ failFirstPut: true });
  const env = { DB: db.DB, ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: bucket.store as never };
  const tcaRequest = { ...request, template_revision_id: 'revision-tca2-v1', idempotency_key: 'synthetic-tca2-0001' };
  const now = Date.UTC(2026, 11, 13);
  await assert.rejects(() => createSyntheticDocumentLifecycle(env, actor, tcaRequest, { now: () => now }), /synthetic transient put failure/);
  const ready = await createSyntheticDocumentLifecycle(env, actor, tcaRequest, { now: () => now });
  assert.equal(ready.state, 'READY_FOR_TEST_DELIVERY');
  assert.equal(ready.retention_until_ms, Date.UTC(2027, 11, 13));
  assert.equal(bucket.objects.size, 1);
  assert.equal(bucket.objects.get(ready.storage_key)?.length, ready.byte_length);
  const rendered = decodedPdfStreams(bucket.objects.get(ready.storage_key)!).join('\n');
  assert.ok(rendered.includes(Buffer.from('TCA2_MINIMUM_12_MONTHS', 'ascii').toString('hex').toUpperCase()));
});

test('legacy READY replay preserves its original receipt, hash, and stored content without rewriting', async () => {
  const db = fakeD1(); const bucket = fakeBucket();
  const legacy = await legacyReceiptRow('READY_FOR_TEST_DELIVERY');
  db.seedReceipt(legacy.row); bucket.objects.set(legacy.row.private_object_key, legacy.bytes);
  const env = { DB: db.DB, ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: bucket.store as never };
  const replay = await createSyntheticDocumentLifecycle(env, actor, request);
  assert.equal(replay.id, legacy.row.preview_id);
  assert.equal(replay.source_sha256, legacy.row.source_sha256);
  assert.equal(replay.content_sha256, legacy.row.content_sha256);
  assert.equal(replay.state, 'READY_FOR_TEST_DELIVERY');
  assert.equal(bucket.putCount, 0, 'legacy READY replay never writes or replaces stored bytes');
  assert.deepEqual(bucket.objects.get(legacy.row.private_object_key), legacy.bytes);
  const retrieved = await retrieveSyntheticDocumentLifecycle(env, actor, 'solarcell', replay.id);
  assert.deepEqual(retrieved.bytes, legacy.bytes);
});

test('historical READY replay preserves verified bytes when the source matches but renderer output changed', async () => {
  const db = fakeD1(); const bucket = fakeBucket();
  const historical = await changedRendererReceiptRow('READY_FOR_TEST_DELIVERY');
  db.seedReceipt(historical.row); bucket.objects.set(historical.row.private_object_key, historical.bytes);
  const env = { DB: db.DB, ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: bucket.store as never };
  const replay = await createSyntheticDocumentLifecycle(env, actor, request);
  assert.equal(replay.id, historical.row.preview_id);
  assert.equal(replay.source_sha256, historical.row.source_sha256);
  assert.equal(replay.content_sha256, historical.row.content_sha256);
  assert.equal(replay.storage_key, historical.row.private_object_key);
  assert.equal(replay.byte_length, historical.row.byte_length);
  assert.equal(bucket.putCount, 0);
  const retrieved = await retrieveSyntheticDocumentLifecycle(env, actor, 'solarcell', replay.id);
  assert.deepEqual(retrieved.bytes, historical.bytes);
  assert.equal(retrieved.receipt.content_sha256, historical.row.content_sha256);
});

test('historical READY replay rejects a changed source identity', async () => {
  const db = fakeD1({ identityOverrides: { customer_name: 'Changed synthetic customer' } });
  const bucket = fakeBucket();
  const historical = await changedRendererReceiptRow('READY_FOR_TEST_DELIVERY');
  db.seedReceipt(historical.row); bucket.objects.set(historical.row.private_object_key, historical.bytes);
  const env = { DB: db.DB, ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: bucket.store as never };
  await assert.rejects(() => createSyntheticDocumentLifecycle(env, actor, request),
    (error: unknown) => error instanceof PdfPreviewError && error.code === 'IDEMPOTENCY_CONFLICT');
  assert.equal(bucket.putCount, 0);
  assert.deepEqual(bucket.objects.get(historical.row.private_object_key), historical.bytes);
});

test('legacy receipt remains subject to historical 65-field generation gate', async () => {
  const formFields = Array.from({ length: 65 }, (_, index) => ({ key: `historic_${index}`, label: `Historic ${index}`, type: 'TEXT', section: 'Archived form' }));
  const db = fakeD1({ formFields }); const bucket = fakeBucket(); const legacy = await legacyReceiptRow('READY_FOR_TEST_DELIVERY');
  db.seedReceipt(legacy.row); bucket.objects.set(legacy.row.private_object_key, legacy.bytes);
  const env = { DB: db.DB, ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: bucket.store as never };
  await assert.rejects(() => createSyntheticDocumentLifecycle(env, actor, request), { code: 'INVALID_INPUT' });
  assert.equal(bucket.putCount, 0); assert.deepEqual(bucket.objects.get(legacy.row.private_object_key), legacy.bytes);
});

test('legacy overlong answer remains outside replay generation limits', async () => {
  const answers = { long: 'x'.repeat(241) }; const db = fakeD1({ answers, formFields: [{ key: 'long', label: 'Long', type: 'TEXT', section: 'Historical' }] });
  const bucket = fakeBucket(); const legacy = await legacyReceiptRow('READY_FOR_TEST_DELIVERY', answers);
  db.seedReceipt(legacy.row); bucket.objects.set(legacy.row.private_object_key, legacy.bytes);
  const env = { DB: db.DB, ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: bucket.store as never };
  await assert.rejects(() => createSyntheticDocumentLifecycle(env, actor, request), { code: 'INVALID_INPUT' });
  assert.equal(bucket.putCount, 0);
});

test('conditional current retry never overwrites an object created during the write race', async () => {
  const race = new TextEncoder().encode('racing foreign bytes');
  const db = fakeD1(); const bucket = fakeBucket({ failFirstPut: true });
  const env = { DB: db.DB, ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: bucket.store as never };
  await assert.rejects(() => createSyntheticDocumentLifecycle(env, actor, request), /synthetic transient put failure/);
  const row = [...db.receipts.values()][0];
  const racingBucket = fakeBucket({ raceObject: race });
  await assert.rejects(() => createSyntheticDocumentLifecycle({ ...env, PRIVATE_EVIDENCE: racingBucket.store as never }, actor, request), { code: 'STORAGE_VERIFY_FAILED' });
  assert.deepEqual(racingBucket.objects.get(String(row.private_object_key)), race);
  assert.equal(racingBucket.putCount, 0); assert.equal(row.state, 'RESERVED');
});

test('current RESERVED retry rejects a candidate changed by field metadata drift', async () => {
  const db = fakeD1(); const bucket = fakeBucket({ failFirstPut: true });
  const env = { DB: db.DB, ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: bucket.store as never };
  await assert.rejects(() => createSyntheticDocumentLifecycle(env, actor, request), /synthetic transient put failure/);
  const row = [...db.receipts.values()][0];
  const changed = fakeD1({ formFields: [{ key: 'inspection_result', label: 'Altered label', type: 'PASS_FAIL', section: 'Tests' },
    { key: 'site_address', label: 'Site address', type: 'TEXT', section: 'Property' }] });
  changed.seedReceipt(row); const retryBucket = fakeBucket();
  await assert.rejects(() => createSyntheticDocumentLifecycle({ ...env, DB: changed.DB, PRIVATE_EVIDENCE: retryBucket.store as never }, actor, request), { code: 'STORAGE_VERIFY_FAILED' });
  assert.equal(retryBucket.putCount, 0); assert.equal(retryBucket.objects.size, 0);
});

test('historical large signed sources retain generation bounds for both receipt states', async t => {
  for (const kind of ['65 fields', 'long answer'] as const) for (const state of ['READY_FOR_TEST_DELIVERY', 'RESERVED'] as const) await t.test(`${kind} / ${state}`, async () => {
    const formFields = kind === '65 fields' ? Array.from({ length: 65 }, (_, i) => ({ key: `field_${i}`, label: `Field ${i}`, type: 'TEXT', section: 'Historical' }))
      : [{ key: 'long', label: 'Long answer', type: 'TEXT', section: 'Historical' }];
    const answers = kind === '65 fields' ? Object.fromEntries(formFields.map((field, i) => [field.key, `answer_${i}`])) : { long: 'a'.repeat(241) };
    const db = fakeD1({ formFields, answers }); const bucket = fakeBucket();
    const historical = await changedRendererReceiptRow(state, answers);
    db.seedReceipt(historical.row); bucket.objects.set(historical.row.private_object_key, historical.bytes);
    const env = { DB: db.DB, ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: bucket.store as never };
    await assert.rejects(() => createSyntheticDocumentLifecycle(env, actor, request), { code: 'INVALID_INPUT' });
    assert.deepEqual(bucket.objects.get(historical.row.private_object_key), historical.bytes);
    assert.equal(db.receipts.get(historical.row.preview_id)?.state, state);
    assert.equal(bucket.putCount, 0);
  });
});

test('historical receipt rejects altered identity and integrity metadata without writing', async t => {
  const changes: Array<[string, Record<string, unknown>]> = [
    ['job', { job_id: 'other-job' }], ['occurrence', { occurrence_key: 'other-occurrence' }],
    ['answer version', { answer_version: 2 }], ['revision', { template_revision_id: 'revision-tca2-v1' }],
    ['issuer', { issuer_label: 'OTHER ISSUER' }], ['source digest', { source_sha256: '0'.repeat(64) }],
  ];
  for (const [name, change] of changes) await t.test(name, async () => {
    const db = fakeD1(); const bucket = fakeBucket(); const historical = await changedRendererReceiptRow('READY_FOR_TEST_DELIVERY');
    Object.assign(historical.row, change); db.seedReceipt(historical.row); bucket.objects.set(historical.row.private_object_key, historical.bytes);
    const env = { DB: db.DB, ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: bucket.store as never };
    await assert.rejects(() => createSyntheticDocumentLifecycle(env, actor, request), { code: 'IDEMPOTENCY_CONFLICT' });
    assert.equal(bucket.putCount, 0); assert.deepEqual(bucket.objects.get(historical.row.private_object_key), historical.bytes);
  });
  for (const state of ['READY_FOR_TEST_DELIVERY', 'RESERVED'] as const) for (const damage of ['missing', 'corrupt'] as const) await t.test(`${state} / ${damage}`, async () => {
    const db = fakeD1(); const bucket = fakeBucket(); const historical = await changedRendererReceiptRow(state);
    db.seedReceipt(historical.row); if (damage === 'corrupt') bucket.objects.set(historical.row.private_object_key, new Uint8Array([1, 2, 3]));
    const env = { DB: db.DB, ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: bucket.store as never };
    await assert.rejects(() => createSyntheticDocumentLifecycle(env, actor, request), { code: 'STORAGE_VERIFY_FAILED' });
    assert.equal(bucket.putCount, 0); assert.equal(db.receipts.get(historical.row.preview_id)?.state, state);
  });
});

test('legacy RESERVED replay promotes only an already-present, matching immutable object', async () => {
  const db = fakeD1(); const bucket = fakeBucket();
  const legacy = await legacyReceiptRow('RESERVED');
  db.seedReceipt(legacy.row); bucket.objects.set(legacy.row.private_object_key, legacy.bytes);
  const env = { DB: db.DB, ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: bucket.store as never };
  const replay = await createSyntheticDocumentLifecycle(env, actor, request);
  assert.equal(replay.id, legacy.row.preview_id);
  assert.equal(replay.source_sha256, legacy.row.source_sha256);
  assert.equal(replay.content_sha256, legacy.row.content_sha256);
  assert.equal(replay.state, 'READY_FOR_TEST_DELIVERY');
  assert.equal(db.receipts.get(replay.id)?.state, 'READY_FOR_TEST_DELIVERY');
  assert.equal(bucket.putCount, 0, 'legacy RESERVED recovery does not regenerate or overwrite the old PDF');
  assert.deepEqual(bucket.objects.get(legacy.row.private_object_key), legacy.bytes);
});

test('historical RESERVED replay promotes only the exact stored bytes recorded by the reservation', async () => {
  const db = fakeD1(); const bucket = fakeBucket();
  const historical = await changedRendererReceiptRow('RESERVED');
  db.seedReceipt(historical.row); bucket.objects.set(historical.row.private_object_key, historical.bytes);
  const env = { DB: db.DB, ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: bucket.store as never };
  const replay = await createSyntheticDocumentLifecycle(env, actor, request);
  assert.equal(replay.id, historical.row.preview_id);
  assert.equal(replay.source_sha256, historical.row.source_sha256);
  assert.equal(replay.content_sha256, historical.row.content_sha256);
  assert.equal(replay.storage_key, historical.row.private_object_key);
  assert.equal(replay.state, 'READY_FOR_TEST_DELIVERY');
  assert.equal(db.receipts.get(replay.id)?.state, 'READY_FOR_TEST_DELIVERY');
  assert.equal(bucket.putCount, 0);
  assert.deepEqual(bucket.objects.get(historical.row.private_object_key), historical.bytes);
});

test('historical RESERVED replay does not restore missing bytes when renderer output differs', async () => {
  const db = fakeD1(); const bucket = fakeBucket();
  const historical = await changedRendererReceiptRow('RESERVED');
  db.seedReceipt(historical.row);
  const env = { DB: db.DB, ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: bucket.store as never };
  await assert.rejects(() => createSyntheticDocumentLifecycle(env, actor, request),
    (error: unknown) => error instanceof PdfPreviewError && error.code === 'STORAGE_VERIFY_FAILED');
  assert.equal(bucket.putCount, 0);
  assert.equal(bucket.objects.has(historical.row.private_object_key), false);
  assert.equal(db.receipts.get(historical.row.preview_id)?.state, 'RESERVED');
});

test('historical RESERVED replay rejects a corrupt object without overwriting it', async () => {
  const db = fakeD1(); const bucket = fakeBucket();
  const historical = await changedRendererReceiptRow('RESERVED');
  const corrupt = new TextEncoder().encode('%PDF-1.7\nCORRUPT PREVIOUS RENDERER OUTPUT');
  db.seedReceipt(historical.row); bucket.objects.set(historical.row.private_object_key, corrupt);
  const env = { DB: db.DB, ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: bucket.store as never };
  await assert.rejects(() => createSyntheticDocumentLifecycle(env, actor, request),
    (error: unknown) => error instanceof PdfPreviewError && error.code === 'STORAGE_VERIFY_FAILED');
  assert.equal(bucket.putCount, 0);
  assert.deepEqual(bucket.objects.get(historical.row.private_object_key), corrupt);
  assert.equal(db.receipts.get(historical.row.preview_id)?.state, 'RESERVED');
});

test('legacy replay rejects changed inputs and safely refuses missing or corrupt RESERVED objects', async t => {
  await t.test('changed job conflicts', async () => {
    const db = fakeD1(); const bucket = fakeBucket();
    const legacy = await legacyReceiptRow('READY_FOR_TEST_DELIVERY');
    db.seedReceipt(legacy.row); bucket.objects.set(legacy.row.private_object_key, legacy.bytes);
    const env = { DB: db.DB, ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: bucket.store as never };
    await assert.rejects(() => createSyntheticDocumentLifecycle(env, actor, { ...request, job_id: 'job-changed' }),
      (error: unknown) => error instanceof PdfPreviewError && error.code === 'IDEMPOTENCY_CONFLICT');
    assert.equal(bucket.putCount, 0);
    assert.deepEqual(bucket.objects.get(legacy.row.private_object_key), legacy.bytes);
  });
  await t.test('missing RESERVED object is not reconstructed from the new renderer', async () => {
    const db = fakeD1(); const bucket = fakeBucket();
    const legacy = await legacyReceiptRow('RESERVED'); db.seedReceipt(legacy.row);
    const env = { DB: db.DB, ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: bucket.store as never };
    await assert.rejects(() => createSyntheticDocumentLifecycle(env, actor, request),
      (error: unknown) => error instanceof PdfPreviewError && error.code === 'STORAGE_VERIFY_FAILED');
    assert.equal(bucket.putCount, 0);
    assert.equal(db.receipts.get(legacy.row.preview_id)?.state, 'RESERVED');
  });
  await t.test('corrupt RESERVED object is preserved and rejected, never overwritten', async () => {
    const db = fakeD1(); const bucket = fakeBucket();
    const legacy = await legacyReceiptRow('RESERVED');
    const corrupt = new TextEncoder().encode('unverified replacement');
    db.seedReceipt(legacy.row); bucket.objects.set(legacy.row.private_object_key, corrupt);
    const env = { DB: db.DB, ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: bucket.store as never };
    await assert.rejects(() => createSyntheticDocumentLifecycle(env, actor, request),
      (error: unknown) => error instanceof PdfPreviewError && error.code === 'STORAGE_VERIFY_FAILED');
    assert.equal(bucket.putCount, 0);
    assert.deepEqual(bucket.objects.get(legacy.row.private_object_key), corrupt);
    assert.equal(db.receipts.get(legacy.row.preview_id)?.state, 'RESERVED');
  });
});

test('current RESERVED replay does not overwrite an existing object that fails its recorded hash', async () => {
  const db = fakeD1({ documentCode: 'TCA2' }); const bucket = fakeBucket({ failFirstPut: true });
  const env = { DB: db.DB, ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: bucket.store as never };
  const tcaRequest = { ...request, template_revision_id: 'revision-tca2-v1', idempotency_key: 'synthetic-tca2-corrupt-01' };
  await assert.rejects(() => createSyntheticDocumentLifecycle(env, actor, tcaRequest), /synthetic transient put failure/);
  const row = [...db.receipts.values()][0];
  const corrupt = new TextEncoder().encode('existing but unverified object');
  bucket.objects.set(String(row.private_object_key), corrupt);
  await assert.rejects(() => createSyntheticDocumentLifecycle(env, actor, tcaRequest),
    (error: unknown) => error instanceof PdfPreviewError && error.code === 'STORAGE_VERIFY_FAILED');
  assert.equal(bucket.putCount, 0);
  assert.deepEqual(bucket.objects.get(String(row.private_object_key)), corrupt);
  assert.equal(row.state, 'RESERVED');
});

test('JSA and Smoke Alarm previews retain the five-year general job/compliance record period', async t => {
  for (const [code, revisionId] of [['JSA','revision-jsa-v1'],['SMOKE_ALARM','revision-smoke-v1']] as const) await t.test(code, async () => {
    const db=fakeD1();db.setDocumentCode(code);const bucket=fakeBucket();
    const env={DB:db.DB,ENVIRONMENT:'test',SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED:'true',PRIVATE_EVIDENCE:bucket.store as never};
    const created=await createSyntheticDocumentLifecycle(env,actor,{...request,template_revision_id:revisionId,idempotency_key:`synthetic-${code.toLowerCase()}-0001`},{now:()=>Date.UTC(2026,11,17)});
    assert.equal(created.retention_until_ms,Date.UTC(2031,11,17));
  });
});

test('synthetic lifecycle denies production, cross-workspace, and non-admin writes before persistence', async () => {
  const db = fakeD1(); const bucket = fakeBucket();
  const env = { DB: db.DB, ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: bucket.store as never };
  await assert.rejects(() => createSyntheticDocumentLifecycle({ ...env, ENVIRONMENT: 'production' }, actor, request),
    (error: unknown) => error instanceof PdfPreviewError && error.code === 'STORAGE_DISABLED');
  await assert.rejects(() => createSyntheticDocumentLifecycle(env, { ...actor, role: 'technician' }, request),
    (error: unknown) => error instanceof PdfPreviewError && error.code === 'ACCESS_DENIED');
  await assert.rejects(() => createSyntheticDocumentLifecycle(env, actor, { ...request, workspace_id: 'cctv' }),
    (error: unknown) => error instanceof PdfPreviewError && error.code === 'ACCESS_DENIED');
  assert.equal(db.receipts.size, 0); assert.equal(bucket.objects.size, 0);
});

test('proposal receipt table enforces synthetic identity, bounded retention, and immutable receipt rows in disposable SQLite', async t => {
  const db = createLocalD1Database() as LocalD1Database; t.after(() => db.getSqliteHandle().close());
  await db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE workspaces(id TEXT PRIMARY KEY);
    CREATE TABLE users(id TEXT PRIMARY KEY, display_name TEXT, disabled INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE workspace_settings(workspace_id TEXT PRIMARY KEY, trading_name TEXT NOT NULL);
    CREATE TABLE workspace_memberships(workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL, membership_status TEXT NOT NULL);
    CREATE TABLE template_revisions(id TEXT PRIMARY KEY, status TEXT NOT NULL, template_id TEXT NOT NULL, version TEXT NOT NULL, content TEXT NOT NULL);
    CREATE TABLE document_templates(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, status TEXT NOT NULL);
    CREATE TABLE template_revision_output(revision_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, category TEXT NOT NULL, linked_form_revision_id TEXT, document_type_id TEXT NOT NULL);
    CREATE TABLE document_type_catalog(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, status TEXT NOT NULL, code TEXT NOT NULL, title TEXT NOT NULL, UNIQUE(workspace_id,id));
    CREATE TABLE form_sections(id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL,revision_id TEXT NOT NULL,title TEXT NOT NULL,display_order INTEGER NOT NULL);
    CREATE TABLE form_fields(id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL,section_id TEXT NOT NULL,field_key TEXT NOT NULL,label TEXT NOT NULL,field_type TEXT NOT NULL,display_order INTEGER NOT NULL);
    CREATE TABLE compliance_jobs(workspace_id TEXT NOT NULL, id TEXT NOT NULL, status TEXT NOT NULL,
      customer_name TEXT, site_address TEXT, brand_id TEXT, assignee_id TEXT, PRIMARY KEY(workspace_id,id));
    CREATE TABLE compliance_requirements(workspace_id TEXT NOT NULL,job_id TEXT NOT NULL,occurrence_key TEXT NOT NULL,revision_id TEXT NOT NULL,PRIMARY KEY(workspace_id,job_id,occurrence_key));
    CREATE TABLE compliance_signoffs(workspace_id TEXT NOT NULL, job_id TEXT NOT NULL, occurrence_key TEXT NOT NULL, answer_version INTEGER NOT NULL, digest TEXT NOT NULL, snapshot_json TEXT NOT NULL, PRIMARY KEY(workspace_id,job_id,occurrence_key,answer_version));
    CREATE TABLE compliance_decisions(workspace_id TEXT NOT NULL, job_id TEXT NOT NULL, occurrence_key TEXT NOT NULL, kind TEXT NOT NULL);`);
  await db.exec(readFileSync(resolve(process.cwd(), 'proposals/0035_synthetic_document_preview_receipts.proposed.sql'), 'utf8'));
  await db.exec(`INSERT INTO workspaces VALUES('solarcell'); INSERT INTO users VALUES('issuer-test-owner','Test Issuer',0);
    INSERT INTO users VALUES('assigned-tech','Solarcell Technician',0);
    INSERT INTO workspace_settings VALUES('solarcell','Solarcell Workspace Trading');
    INSERT INTO workspace_memberships VALUES('solarcell','assigned-tech','technician','ACTIVE');
    INSERT INTO document_templates VALUES('template-cotc','solarcell','ACTIVE');
    INSERT INTO template_revisions VALUES('revision-cotc-v1','PUBLISHED','template-cotc','v1','SYNTHETIC COMPLIANCE TEMPLATE\n[[CUSTOMER]]\n[[SITE]]');
    INSERT INTO document_type_catalog VALUES('doc-cotc','solarcell','PUBLISHED','COTC','Certificate of Test and Compliance');
    INSERT INTO template_revision_output VALUES('revision-cotc-v1','solarcell','Compliance','form-revision-cotc','doc-cotc');
    INSERT INTO compliance_jobs VALUES('solarcell','job-synthetic-1','COMPLETED','Synthetic customer','1 Example Street [SYNTHETIC]','solarcell','assigned-tech');
    INSERT INTO compliance_requirements VALUES('solarcell','job-synthetic-1','form-cotc','form-revision-cotc');
    INSERT INTO form_sections VALUES('section-cotc','solarcell','form-revision-cotc','Inspection',0);
    INSERT INTO form_fields VALUES('field-result','solarcell','section-cotc','inspection_result','Inspection result','PASS_FAIL',0);
    INSERT INTO form_fields VALUES('field-site','solarcell','section-cotc','site_address','Site address','TEXT',1);
    INSERT INTO compliance_signoffs VALUES('solarcell','job-synthetic-1','form-cotc',1,'${await signoffDigest(signoffSnapshot)}','${JSON.stringify(signoffSnapshot)}');`);
  const sqlBucket = fakeBucket();
  const sqlEnv = { DB: db, ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: sqlBucket.store as never };
  const sqlReceipt = await createSyntheticDocumentLifecycle(sqlEnv, actor, request, { now: () => 1000 });
  const sqlExpandedSource = {
    workspace_id: request.workspace_id, job_id: request.job_id, occurrence_key: request.occurrence_key,
    answer_version: request.answer_version, signoff_digest: await signoffDigest(signoffSnapshot),
    job_identity: { customer_name: 'Synthetic customer', site_address: '1 Example Street [SYNTHETIC]',
      brand_id: 'solarcell', assigned_technician: 'Solarcell Technician' },
    issuer_profile: { trading_name: 'Solarcell Workspace Trading' },
    template_revision_id: request.template_revision_id, template_version: 'v1',
    template_content: 'SYNTHETIC COMPLIANCE TEMPLATE\n[[CUSTOMER]]\n[[SITE]]',
    document_type_id: 'doc-cotc', idempotency_key: request.idempotency_key,
  };
  assert.equal(sqlReceipt.source_sha256, await legacySourceDigest(sqlExpandedSource),
    'disposable SQLite receipt digest includes the actually seeded job and workspace identity values via JSON.stringify');
  assert.equal(sqlReceipt.state, 'READY_FOR_TEST_DELIVERY');
  assert.equal(sqlReceipt.retention_until_ms, 157766401000);
  assert.equal((await retrieveSyntheticDocumentLifecycle(sqlEnv, actor, 'solarcell', sqlReceipt.id)).receipt.id, sqlReceipt.id);
  assert.equal((await createSyntheticDocumentLifecycle(sqlEnv, actor, request, { now: () => 2000 })).id, sqlReceipt.id);
  assert.equal(sqlBucket.objects.size, 1);
  const insert = `INSERT INTO synthetic_document_preview_receipts
    (preview_id,workspace_id,job_id,occurrence_key,answer_version,template_revision_id,document_type_id,idempotency_key,
     issuer_label,source_sha256,content_sha256,private_object_key,byte_length,state,created_by,created_at_ms,retention_policy,retention_until_ms)
    VALUES('receipt-1','solarcell','job-synthetic-1','form-cotc',1,'revision-cotc-v1','doc-cotc','key-00000000000001',
     'SYNTHETIC TEST ISSUER (NO LEGAL ENTITY)','${'a'.repeat(64)}','${'b'.repeat(64)}','private/synthetic-document-previews/receipt-1.pdf',1200,'RESERVED','issuer-test-owner',1000,'COTC_MINIMUM_5_YEARS',157766401000)`;
  await db.exec(insert);
  await db.exec("UPDATE synthetic_document_preview_receipts SET state='READY_FOR_TEST_DELIVERY' WHERE preview_id='receipt-1'");
  await assert.rejects(() => db.exec("UPDATE synthetic_document_preview_receipts SET content_sha256=lower(hex(randomblob(32))) WHERE preview_id='receipt-1'"), /SYNTHETIC_PREVIEW_RECEIPT_IMMUTABLE/);
  await assert.rejects(() => db.exec("DELETE FROM synthetic_document_preview_receipts WHERE preview_id='receipt-1'"), /SYNTHETIC_PREVIEW_RECEIPT_IMMUTABLE/);
  await assert.rejects(() => db.exec(insert.replace('receipt-1', 'receipt-short').replace('key-00000000000001', 'key-00000000000002')
    .replace('COTC_MINIMUM_5_YEARS', 'DEFAULT_1_YEAR')), /SYNTHETIC_PREVIEW_SOURCE_UNAVAILABLE/);
  await assert.rejects(() => db.exec(insert.replace('157766401000', '200000000000')), /CHECK constraint failed/);
});
