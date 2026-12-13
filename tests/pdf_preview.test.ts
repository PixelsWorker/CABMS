import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { PDFDocument } from 'pdf-lib';
import { PdfPreviewError, renderSyntheticPdfPreview, storeSyntheticPdfPreview } from '../backend/modules/documents/pdfPreview.ts';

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
