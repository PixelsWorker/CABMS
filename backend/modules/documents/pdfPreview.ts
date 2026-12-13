import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import type { Env } from '../../types.ts';

const MAX_SECTIONS = 12;
const MAX_LINES_PER_SECTION = 40;
const MAX_TEXT_LENGTH = 240;
const MAX_PDF_BYTES = 2 * 1024 * 1024;
const PAGE_WIDTH = 595.28;
const PAGE_HEIGHT = 841.89;
const MARGIN_X = 48;
const TOP_Y = PAGE_HEIGHT - 52;
const BOTTOM_Y = 54;

export interface SyntheticPdfPreviewInput {
  title: string;
  sections: Array<{ heading: string; lines: string[] }>;
}

export interface StoredSyntheticPdfPreview {
  id: string;
  storage_key: string;
  media_type: 'application/pdf';
  byte_length: number;
  sha256: string;
  status: 'PREVIEW_ONLY';
}

export class PdfPreviewError extends Error {
  constructor(readonly code: 'INVALID_INPUT' | 'STORAGE_DISABLED' | 'STORAGE_UNAVAILABLE' | 'STORAGE_VERIFY_FAILED' | 'PDF_TOO_LARGE' | 'ACCESS_DENIED' | 'REVISION_UNAVAILABLE' | 'SIGNOFF_REQUIRED' | 'RECEIPT_UNAVAILABLE' | 'IDEMPOTENCY_CONFLICT') {
    super(code);
    this.name = 'PdfPreviewError';
  }
}

function validText(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_TEXT_LENGTH
    && !/[\u0000-\u001f\u007f-\uffff]/.test(value);
}

function validateInput(input: SyntheticPdfPreviewInput) {
  if (!input || typeof input !== 'object' || !validText(input.title) || !input.title.trim()
    || !Array.isArray(input.sections) || input.sections.length > MAX_SECTIONS) throw new PdfPreviewError('INVALID_INPUT');
  for (const section of input.sections) {
    if (!section || !validText(section.heading) || !section.heading.trim() || !Array.isArray(section.lines)
      || section.lines.length > MAX_LINES_PER_SECTION || section.lines.some(line => !validText(line))) {
      throw new PdfPreviewError('INVALID_INPUT');
    }
  }
}

function wrapLine(line: string, limit = 84): string[] {
  const words = line.split(/\s+/).filter(Boolean);
  if (!words.length) return [''];
  const wrapped: string[] = [];
  let current = '';
  for (const word of words) {
    if (word.length > limit) throw new PdfPreviewError('INVALID_INPUT');
    const next = current ? `${current} ${word}` : word;
    if (next.length > limit) { wrapped.push(current); current = word; }
    else current = next;
  }
  if (current) wrapped.push(current);
  return wrapped;
}

export async function renderSyntheticPdfPreview(input: SyntheticPdfPreviewInput): Promise<Uint8Array> {
  validateInput(input);
  const doc = await PDFDocument.create();
  // Stable metadata keeps identical preview content byte-for-byte replayable
  // when a retry occurs at a different wall-clock time.
  doc.setCreationDate(new Date(0));
  doc.setModificationDate(new Date(0));
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  doc.setTitle(`Synthetic preview - ${input.title}`);
  doc.setSubject('Synthetic preview only; not an issued business document.');
  doc.setProducer('CABMS pdf-lib preview renderer');
  doc.setCreator('CABMS');

  const pages = [] as ReturnType<typeof doc.addPage>[];
  let page = doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
  pages.push(page);
  let y = TOP_Y;
  const addPage = () => { page = doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]); pages.push(page); y = TOP_Y; };
  const ensureSpace = (height: number) => { if (y - height < BOTTOM_Y) addPage(); };
  const drawWrapped = (text: string, size: number, useBold = false, color = rgb(0.12, 0.15, 0.2)) => {
    const selected = useBold ? bold : font;
    for (const line of wrapLine(text)) {
      ensureSpace(size + 5);
      page.drawText(line, { x: MARGIN_X, y, size, font: selected, color, maxWidth: PAGE_WIDTH - MARGIN_X * 2 });
      y -= size + 5;
    }
  };

  page.drawRectangle({ x: 0, y: PAGE_HEIGHT - 38, width: PAGE_WIDTH, height: 38, color: rgb(0.66, 0.12, 0.12) });
  page.drawText('SYNTHETIC PREVIEW - NOT FOR ISSUE', { x: MARGIN_X, y: PAGE_HEIGHT - 25, size: 12, font: bold, color: rgb(1, 1, 1) });
  y = PAGE_HEIGHT - 78;
  drawWrapped(input.title.trim(), 20, true);
  y -= 8;
  for (const section of input.sections) {
    ensureSpace(25);
    drawWrapped(section.heading.trim(), 12, true, rgb(0.06, 0.31, 0.38));
    for (const line of section.lines) drawWrapped(line, 10);
    y -= 8;
  }
  for (const [index, item] of pages.entries()) {
    item.drawText(`SYNTHETIC PREVIEW - NOT FOR ISSUE  |  Page ${index + 1} of ${pages.length}`, {
      x: MARGIN_X, y: 28, size: 8, font, color: rgb(0.45, 0.45, 0.45),
    });
  }
  const bytes = await doc.save({ useObjectStreams: false });
  if (bytes.length > MAX_PDF_BYTES) throw new PdfPreviewError('PDF_TOO_LARGE');
  return bytes;
}

async function digest(bytes: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', Uint8Array.from(bytes));
  return Array.from(new Uint8Array(hash), value => value.toString(16).padStart(2, '0')).join('');
}

/** Test-only private storage path. No Worker route or production document workflow invokes this helper. */
export async function storeSyntheticPdfPreview(
  env: Pick<Env, 'ENVIRONMENT' | 'PRIVATE_EVIDENCE'>,
  input: SyntheticPdfPreviewInput,
): Promise<StoredSyntheticPdfPreview> {
  if (env.ENVIRONMENT !== 'test') throw new PdfPreviewError('STORAGE_DISABLED');
  const store = env.PRIVATE_EVIDENCE;
  if (!store) throw new PdfPreviewError('STORAGE_UNAVAILABLE');
  const bytes = await renderSyntheticPdfPreview(input);
  const key = `private/previews/${crypto.randomUUID()}.pdf`;
  const expected = await digest(bytes);
  await store.put(key, bytes);
  const saved = await store.get(key);
  if (!saved || saved.size !== undefined && saved.size !== bytes.length
    || await digest(new Uint8Array(await saved.arrayBuffer())) !== expected) {
    await store.delete(key).catch(() => undefined);
    throw new PdfPreviewError('STORAGE_VERIFY_FAILED');
  }
  return { id: crypto.randomUUID(), storage_key: key, media_type: 'application/pdf', byte_length: bytes.length, sha256: expected, status: 'PREVIEW_ONLY' };
}
