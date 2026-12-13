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

function fakeD1(options: { documentCode?: string } = {}) {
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
            if (params[0] !== 'revision-cotc-v1' && params[0] !== 'revision-tca2-v1') return null;
            return { id: params[0], version: 'v1', content: 'COMPLIANCE CERTIFICATE\n[[CUSTOMER_NAME]]\n[[SITE_ADDRESS]]\nTEST TEMPLATE ONLY',
              document_type_id: revisionCode === 'TCA2' ? 'doc-tca2' : 'doc-cotc',
              document_type_code: revisionCode, document_title: revisionCode === 'TCA2' ? 'TCA2 synthetic notice' : 'Certificate of Test and Compliance' } as T;
          }
          if (query.includes('FROM compliance_signoffs')) return { digest: 'a'.repeat(64), snapshot_json: '{"answers":{}}' } as T;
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
  return { DB, receipts, setDocumentCode(code: string) { revisionCode = code; } };
}

function fakeBucket(options: { failFirstPut?: boolean } = {}) {
  const objects = new Map<string, Uint8Array>();
  let fail = options.failFirstPut ?? false;
  return {
    objects,
    store: {
      async put(key: string, value: Uint8Array) {
        if (fail) { fail = false; throw new Error('synthetic transient put failure'); }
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
  assert.equal(first.state, 'READY_FOR_TEST_DELIVERY');
  assert.equal(first.issuer_label, 'SYNTHETIC TEST ISSUER (NO LEGAL ENTITY)');
  assert.equal(first.retention_until_ms, Date.UTC(2031, 11, 13));
  assert.equal(db.receipts.size, 1); assert.equal(bucket.objects.size, 1);
  const replay = await createSyntheticDocumentLifecycle(env, actor, request, { now: () => Date.UTC(2027, 0, 1) });
  assert.equal(replay.id, first.id); assert.equal(db.receipts.size, 1); assert.equal(bucket.objects.size, 1);
  const retrieved = await retrieveSyntheticDocumentLifecycle(env, actor, 'solarcell', first.id);
  assert.equal(retrieved.receipt.content_sha256, first.content_sha256);
  assert.equal(retrieved.bytes.length, first.byte_length);
  assert.equal(new TextDecoder().decode(retrieved.bytes.slice(0, 8)), '%PDF-1.7');
  await assert.rejects(() => createSyntheticDocumentLifecycle(env, actor, { ...request, job_id: 'job-other-2' }),
    (error: unknown) => error instanceof PdfPreviewError && error.code === 'IDEMPOTENCY_CONFLICT');
  await assert.rejects(() => retrieveSyntheticDocumentLifecycle(env, { ...actor, workspaceId: 'cctv' }, 'cctv', first.id),
    (error: unknown) => error instanceof PdfPreviewError && error.code === 'RECEIPT_UNAVAILABLE');
  const bytes = bucket.objects.get(first.storage_key)!;
  const rendered = decodedPdfStreams(bytes).join('\n');
  for (const expected of ['SYNTHETIC TEST ISSUER (NO LEGAL ENTITY)', '5 years', 'NOT POPULATED', 'Template revision']) {
    assert.ok(rendered.includes(Buffer.from(expected, 'ascii').toString('hex').toUpperCase()), `synthetic PDF includes ${expected}`);
  }
  bucket.objects.set(first.storage_key, Uint8Array.from([...bytes, 0]));
  await assert.rejects(() => retrieveSyntheticDocumentLifecycle(env, actor, 'solarcell', first.id),
    (error: unknown) => error instanceof PdfPreviewError && error.code === 'STORAGE_VERIFY_FAILED');
  await assert.rejects(() => createSyntheticDocumentLifecycle(env, actor, request),
    (error: unknown) => error instanceof PdfPreviewError && error.code === 'STORAGE_VERIFY_FAILED');
});

test('TCA2 synthetic receipt retains at least 12 months and RESERVED storage retries safely', async () => {
  const db = fakeD1(); db.setDocumentCode('TCA2'); const bucket = fakeBucket({ failFirstPut: true });
  const env = { DB: db.DB, ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: bucket.store as never };
  const tcaRequest = { ...request, template_revision_id: 'revision-tca2-v1', idempotency_key: 'synthetic-tca2-0001' };
  const now = Date.UTC(2026, 11, 13);
  await assert.rejects(() => createSyntheticDocumentLifecycle(env, actor, tcaRequest, { now: () => now }), /synthetic transient put failure/);
  const ready = await createSyntheticDocumentLifecycle(env, actor, tcaRequest, { now: () => now });
  assert.equal(ready.state, 'READY_FOR_TEST_DELIVERY');
  assert.equal(ready.retention_until_ms, Date.UTC(2027, 11, 13));
  assert.equal(bucket.objects.size, 1);
  const rendered = decodedPdfStreams(bucket.objects.get(ready.storage_key)!).join('\n');
  assert.ok(rendered.includes(Buffer.from('12 months', 'ascii').toString('hex').toUpperCase()));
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
    CREATE TABLE users(id TEXT PRIMARY KEY);
    CREATE TABLE template_revisions(id TEXT PRIMARY KEY, status TEXT NOT NULL, template_id TEXT NOT NULL, version TEXT NOT NULL, content TEXT NOT NULL);
    CREATE TABLE document_templates(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, status TEXT NOT NULL);
    CREATE TABLE template_revision_output(revision_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, category TEXT NOT NULL, document_type_id TEXT NOT NULL);
    CREATE TABLE document_type_catalog(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, status TEXT NOT NULL, code TEXT NOT NULL, title TEXT NOT NULL, UNIQUE(workspace_id,id));
    CREATE TABLE compliance_jobs(workspace_id TEXT NOT NULL, id TEXT NOT NULL, status TEXT NOT NULL, PRIMARY KEY(workspace_id,id));
    CREATE TABLE compliance_signoffs(workspace_id TEXT NOT NULL, job_id TEXT NOT NULL, occurrence_key TEXT NOT NULL, answer_version INTEGER NOT NULL, digest TEXT NOT NULL, snapshot_json TEXT NOT NULL, PRIMARY KEY(workspace_id,job_id,occurrence_key,answer_version));`);
  await db.exec(readFileSync(resolve(process.cwd(), 'proposals/0035_synthetic_document_preview_receipts.proposed.sql'), 'utf8'));
  await db.exec(`INSERT INTO workspaces VALUES('solarcell'); INSERT INTO users VALUES('issuer-test-owner');
    INSERT INTO document_templates VALUES('template-cotc','solarcell','ACTIVE');
    INSERT INTO template_revisions VALUES('revision-cotc-v1','PUBLISHED','template-cotc','v1','SYNTHETIC COMPLIANCE TEMPLATE\n[[CUSTOMER]]\n[[SITE]]');
    INSERT INTO document_type_catalog VALUES('doc-cotc','solarcell','PUBLISHED','COTC','Certificate of Test and Compliance');
    INSERT INTO template_revision_output VALUES('revision-cotc-v1','solarcell','Compliance','doc-cotc');
    INSERT INTO compliance_jobs VALUES('solarcell','job-synthetic-1','COMPLETED');
    INSERT INTO compliance_signoffs VALUES('solarcell','job-synthetic-1','form-cotc',1,'${'c'.repeat(64)}','{"answers":{}}');`);
  const sqlBucket = fakeBucket();
  const sqlEnv = { DB: db, ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: sqlBucket.store as never };
  const sqlReceipt = await createSyntheticDocumentLifecycle(sqlEnv, actor, request, { now: () => 1000 });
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
