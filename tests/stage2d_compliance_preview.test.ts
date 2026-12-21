import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { PDFArray, PDFDocument, PDFRawStream, StandardFonts } from 'pdf-lib';
import { renderSyntheticComplianceDocumentPreview } from '../backend/modules/documents/syntheticDocumentPreview.ts';

type PreviewInput = Parameters<typeof renderSyntheticComplianceDocumentPreview>[0];

const preview: PreviewInput = {
  document_code: 'COTC',
  document_title: 'Synthetic compliance fixture',
  workspace_id: 'solarcell',
  job_id: 'job-1',
  retention_policy: 'COTC_MINIMUM_5_YEARS',
  template_content_lines: ['Synthetic published template fixture'],
  template_revision_id: 'rev-1',
  template_version: '1',
  occurrence_key: 'o1',
  answer_version: 1,
  snapshot_digest: 'a'.repeat(64),
};

async function pageText(bytes: Uint8Array): Promise<string[]> {
  const document = await PDFDocument.load(bytes);
  return document.getPages().flatMap(page => {
    const streams = page.node.Contents();
    assert.ok(streams instanceof PDFArray);
    return streams.asArray().flatMap(reference => {
      const stream = document.context.lookup(reference);
      assert.ok(stream instanceof PDFRawStream);
      return Array.from(inflateSync(stream.getContents()).toString('latin1').matchAll(/<([0-9A-F]+)> Tj/g), match =>
        Buffer.from(match[1], 'hex').toString('latin1'));
    });
  });
}

test('all five catalog families render saved outcomes without prefilled examples', async t => {
  const families = [
    ['COTC', 'Electrical testing and compliance', 'Recorded result', 'FAIL fixture'],
    ['TCA1', 'TCA1 cabling advice', 'Cabler registration', 'RECORDED-123'],
    ['TCA2', 'TCA2 cabling non-compliance notice', 'Risk', 'Low fixture'],
    ['JSA', 'Job safety analysis', 'Risk assessment', 'Recorded hazard'],
    ['SMOKE', 'Smoke alarm compliance', 'Hardwired installation', 'Unknown'],
  ] as const;
  for (const [code, heading, label, value] of families) await t.test(code, async () => {
    const bytes = await renderSyntheticComplianceDocumentPreview({
      ...preview, document_code: code,
      answer_fields: [{ key: 'answer', type: 'TEXT', section: 'Signed details', label, value }],
    });
    const text = await pageText(bytes);
    assert.ok(text.includes(value), 'saved value is visible in the PDF');
    const allText = text.join(' ');
    assert.match(allText, new RegExp(heading));
    assert.match(allText, /DRAFT - SYNTHETIC DATA - NOT FOR ISSUE/);
    assert.doesNotMatch(allText, /Lighting 1|PASS - SYNTHETIC|Synthetic cabler example|SYN-CABLER-0001|Cat6A|No hardwired installation is identified|Risk: \[x\]/i);
  });
});

test('PDF retains all 46 ordered answers and duplicate labels with their sections', async () => {
  const fields = Array.from({ length: 46 }, (_, index) => ({
    key: 'field_' + index,
    label: index < 2 ? 'Repeated label' : 'Field ' + index,
    type: 'TEXT',
    section: index === 0 ? 'First section' : 'Second section',
    value: 'ANSWER_' + String(index).padStart(2, '0'),
  }));
  const text = await pageText(await renderSyntheticComplianceDocumentPreview({ ...preview, answer_fields: fields }));
  const actualRows = text.flatMap((value, index) => /^ANSWER_\d{2}$/.test(value) ? [text.slice(index - 2, index + 1)] : []);
  assert.deepEqual(actualRows, fields.map(field => [field.section, field.label, field.value]));
});

test('PDF displays grouped form punctuation within the built-in font limits', async () => {
  const fields = [{
    key: 'risk', label: 'Risk', type: 'TEXT', section: '5\u00d75 risk matrix', value: 'Recorded rating',
  }, {
    key: 'cabler', label: 'Registered cabler \u2014 full name', type: 'TEXT', section: 'Registered cabler', value: 'Fixture cabler',
  }];
  const text = await pageText(await renderSyntheticComplianceDocumentPreview({ ...preview, answer_fields: fields }));
  assert.ok(text.includes('5x5 risk matrix'));
  assert.ok(text.includes('Registered cabler - full name'));
});

test('blank answer set stays unknown and oversized or unencodable values fail closed', async () => {
  const text = (await pageText(await renderSyntheticComplianceDocumentPreview({ ...preview, document_code: 'SMOKE' }))).join(' ');
  assert.match(text, /No displayable answers were recorded/);
  assert.doesNotMatch(text, /No hardwired installation is identified/i);
  for (const value of ['text '.repeat(50).trim(), '漢字']) {
    await assert.rejects(() => renderSyntheticComplianceDocumentPreview({
      ...preview, answer_fields: [{ key: 'answer', label: 'Answer', type: 'TEXT', section: 'Test', value }],
    }), { code: 'INVALID_INPUT' });
  }
});

test('a valid unbroken 40-character saved answer wraps without loss', async () => {
  const value = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmn';
  assert.equal(value.length, 40);
  const text = await pageText(await renderSyntheticComplianceDocumentPreview({
    ...preview, document_code: 'TCA2', answer_fields: [{ key: 'answer', label: 'Unique answer label', type: 'TEXT', section: 'Unique test section', value }],
  }));
  const labelIndex = text.indexOf('Unique answer label');
  assert.ok(labelIndex >= 0);
  const answerLines: string[] = [];
  for (let i = labelIndex + 1; i < text.length && answerLines.join('').length < value.length; i++) answerLines.push(text[i]);
  assert.ok(answerLines.length > 1, 'answer is split across rendered line segments');
  assert.equal(answerLines.join(''), value, 'all answer characters are present in order');
  const font = await (await PDFDocument.create()).embedFont(StandardFonts.Helvetica);
  const availableWidth = (595.28 - 2 * 48) / 3 - 8;
  for (const line of answerLines) assert.ok(font.widthOfTextAtSize(line, 8) <= availableWidth, 'line fits without PDF scaling');
});

test('wide and URL tokens retain every character within cell widths', async () => {
  for (const value of ['W'.repeat(40), 'https://example.invalid/' + 'pathsegment'.repeat(12)]) {
    const text = await pageText(await renderSyntheticComplianceDocumentPreview({
      ...preview, document_code: 'TCA2', answer_fields: [{ key: 'answer', label: 'Unique token', type: 'TEXT', section: 'Unique section', value }],
    }));
    const start = text.indexOf('Unique token'); assert.ok(start >= 0);
    const lines: string[] = [];
    for (let i = start + 1; i < text.length && lines.join('').length < value.length; i++) lines.push(text[i]);
    assert.equal(lines.join(''), value);
    const font = await (await PDFDocument.create()).embedFont(StandardFonts.Helvetica);
    for (const line of lines) assert.ok(font.widthOfTextAtSize(line, 8) <= (595.28 - 96) / 3 - 8);
  }
});
