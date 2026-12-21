import { PDFDocument, StandardFonts, degrees, rgb } from 'pdf-lib';
import type { Env } from '../../types.ts';

const MAX_SECTIONS = 12;
const MAX_LINES_PER_SECTION = 40;
const MAX_TABLE_COLUMNS = 8;
const MAX_TABLE_ROWS = 32;
const MAX_LOGO_BYTES = 180_000;
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const MAX_TEXT_LENGTH = 240;
const MAX_PDF_BYTES = 2 * 1024 * 1024;
const PAGE_WIDTH = 595.28;
const PAGE_HEIGHT = 841.89;
const MARGIN_X = 48;
const BOTTOM_Y = 54;

export interface SyntheticPdfPreviewInput {
  title: string;
  orientation?: 'portrait' | 'landscape';
  theme?: 'solarcell' | 'smart_home' | 'cctv';
  workspace_label?: string;
  logo_png?: Uint8Array;
  sections: Array<{ heading: string; lines?: string[]; table?: { columns: string[]; rows: string[][] } }>;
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
    if (!section || !validText(section.heading) || !section.heading.trim()
      || section.lines !== undefined && (!Array.isArray(section.lines) || section.lines.length > MAX_LINES_PER_SECTION
        || section.lines.some(line => !validText(line)))
      || section.table !== undefined && (!section.table || !Array.isArray(section.table.columns)
        || section.table.columns.length < 2 || section.table.columns.length > MAX_TABLE_COLUMNS
        || section.table.columns.some(column => !validText(column) || !column.trim())
        || !Array.isArray(section.table.rows) || section.table.rows.length > MAX_TABLE_ROWS
        || section.table.rows.some(row => !Array.isArray(row) || row.length !== section.table!.columns.length
          || row.some(cell => !validText(cell))))
      || section.lines === undefined && section.table === undefined) {
      throw new PdfPreviewError('INVALID_INPUT');
    }
  }
  if (input.logo_png !== undefined && (!(input.logo_png instanceof Uint8Array)
    || input.logo_png.byteLength < PNG_SIGNATURE.length || input.logo_png.byteLength > MAX_LOGO_BYTES
    || PNG_SIGNATURE.some((byte, index) => input.logo_png![index] !== byte))) {
    throw new PdfPreviewError('INVALID_INPUT');
  }
}

function wrapLine(line: string, limit = 84, fits: (text: string) => boolean = () => true): string[] {
  const words = line.split(/\s+/).filter(Boolean);
  if (!words.length) return [''];
  const wrapped: string[] = [];
  let current = '';
  const accepted = (value: string) => value.length <= limit && fits(value);
  for (const word of words) {
    const next = current ? `${current} ${word}` : word;
    if (accepted(next)) { current = next; continue; }
    if (current) { wrapped.push(current); current = ''; }
    for (const char of word) {
      if (current && !accepted(current + char)) { wrapped.push(current); current = ''; }
      current += char;
    }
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
  const brandLogo = input.logo_png ? await doc.embedPng(input.logo_png) : undefined;
  doc.setTitle(`Synthetic preview - ${input.title}`);
  doc.setSubject('Synthetic preview only; not an issued business document.');
  doc.setProducer('CABMS pdf-lib preview renderer');
  doc.setCreator('CABMS');

  const pageSize: [number, number] = input.orientation === 'landscape' ? [PAGE_HEIGHT, PAGE_WIDTH] : [PAGE_WIDTH, PAGE_HEIGHT];
  const pageWidth = pageSize[0];
  const pageHeight = pageSize[1];
  const contentTopY = pageHeight - (brandLogo ? 154 : 78);
  const accent = input.theme === 'smart_home' ? rgb(0.12, 0.39, 0.24)
    : input.theme === 'cctv' ? rgb(0.08, 0.29, 0.4) : rgb(0.13, 0.35, 0.33);
  const pages = [] as ReturnType<typeof doc.addPage>[];
  const drawWatermark = (target: ReturnType<typeof doc.addPage>) => target.drawText('DRAFT - SYNTHETIC DATA - NOT FOR ISSUE', {
    x: 42, y: pageHeight * 0.48, size: input.orientation === 'landscape' ? 30 : 34,
    font: bold, color: rgb(0.72, 0.26, 0.26), opacity: 0.12, rotate: degrees(-32),
  });
  const drawHeader = (target: ReturnType<typeof doc.addPage>) => {
    target.drawRectangle({ x: 0, y: pageHeight - 38, width: pageWidth, height: 38, color: rgb(0.66, 0.12, 0.12) });
    target.drawText('DRAFT - SYNTHETIC DATA - NOT FOR ISSUE', {
      x: MARGIN_X, y: pageHeight - 25, size: 11, font: bold, color: rgb(1, 1, 1),
    });
    if (!brandLogo && input.workspace_label) target.drawText(input.workspace_label, {
      x: pageWidth - MARGIN_X - 170, y: pageHeight - 24, size: 9, font: bold, color: rgb(1, 1, 1), maxWidth: 160,
    });
    if (brandLogo) {
      const dimensions = brandLogo.scaleToFit(150, 48);
      target.drawImage(brandLogo, { x: MARGIN_X, y: pageHeight - 38 - 10 - dimensions.height,
        width: dimensions.width, height: dimensions.height });
    }
  };
  let page = doc.addPage(pageSize);
  pages.push(page);
  drawWatermark(page);
  drawHeader(page);
  let y = contentTopY;
  const addPage = () => { page = doc.addPage(pageSize); pages.push(page); drawWatermark(page); drawHeader(page); y = contentTopY; };
  const ensureSpace = (height: number) => { if (y - height < BOTTOM_Y) addPage(); };
  const drawWrapped = (text: string, size: number, useBold = false, color = rgb(0.12, 0.15, 0.2)) => {
    const selected = useBold ? bold : font;
    for (const line of wrapLine(text)) {
      ensureSpace(size + 5);
      page.drawText(line, { x: MARGIN_X, y, size, font: selected, color, maxWidth: pageWidth - MARGIN_X * 2 });
      y -= size + 5;
    }
  };
  const drawConfirmation = (text: string) => {
    const wrapped = wrapLine(text);
    const height = wrapped.length * 17 + 12;
    ensureSpace(height);
    page.drawRectangle({ x: MARGIN_X - 2, y: y - height + 2, width: pageWidth - 2 * MARGIN_X + 4, height,
      color: rgb(1, 0.96, 0.84), borderColor: rgb(0.82, 0.56, 0.12), borderWidth: 0.6 });
    wrapped.forEach((line, index) => {
      page.drawText(line, { x: MARGIN_X + 4, y: y - 10 - index * 17, size: 10, font: bold, color: rgb(0.5, 0.28, 0.02),
        maxWidth: pageWidth - 2 * MARGIN_X - 8 });
    });
    y -= wrapped.length * 17 + 26;
  };

  const drawTable = (table: NonNullable<SyntheticPdfPreviewInput['sections'][number]['table']>) => {
    const contentWidth = pageWidth - MARGIN_X * 2;
    const columnWidth = contentWidth / table.columns.length;
    const fontSize = table.columns.length > 4 ? 7 : 8;
    const maxChars = 240;
    const drawRow = (cells: string[], header: boolean) => {
      const wrapped = cells.map(cell => wrapLine(cell, maxChars, text => (header || /CONFIRM/i.test(cell) ? bold : font).widthOfTextAtSize(text, fontSize) <= columnWidth - 8));
      const rowLines = Math.max(...wrapped.map(lines => lines.length));
      const rowHeight = Math.max(24, rowLines * (fontSize + 3) + 8);
      if (y - rowHeight < BOTTOM_Y) {
        addPage();
        if (!header) drawRow(table.columns, true);
        if (!header) { drawRow(cells, false); return; }
      }
      const rowTop = y;
      for (let index = 0; index < cells.length; index++) {
        const x = MARGIN_X + index * columnWidth;
        const confirmCell = /CONFIRM/i.test(cells[index]);
        page.drawRectangle({ x, y: rowTop - rowHeight, width: columnWidth, height: rowHeight,
          color: confirmCell ? rgb(1, 0.96, 0.84) : header ? rgb(0.88, 0.92, 0.94) : rgb(1, 1, 1),
          borderColor: rgb(0.55, 0.61, 0.65), borderWidth: 0.45 });
        wrapped[index].forEach((line, lineIndex) => page.drawText(line, {
          x: x + 4, y: rowTop - 12 - lineIndex * (fontSize + 3), size: fontSize,
          font: header || confirmCell ? bold : font,
          color: confirmCell ? rgb(0.5, 0.28, 0.02) : header ? accent : rgb(0.12, 0.15, 0.2),
          maxWidth: columnWidth - 8,
        }));
      }
      y = rowTop - rowHeight;
    };
    drawRow(table.columns, true);
    for (const row of table.rows) drawRow(row, false);
  };

  const estimateTableHeight = (table: NonNullable<SyntheticPdfPreviewInput['sections'][number]['table']>) => {
    const contentWidth = pageWidth - MARGIN_X * 2;
    const columnWidth = contentWidth / table.columns.length;
    const fontSize = table.columns.length > 4 ? 7 : 8;
    const maxChars = 240;
    return [table.columns, ...table.rows].reduce((height, cells, index) => {
      const rowLines = Math.max(...cells.map(cell => wrapLine(cell, maxChars, text => (index === 0 || /CONFIRM/i.test(cell) ? bold : font).widthOfTextAtSize(text, fontSize) <= columnWidth - 8).length));
      return height + Math.max(24, rowLines * (fontSize + 3) + 8);
    }, 0);
  };

  drawWrapped(input.title.trim(), 20, true);
  y -= 18;
  for (const section of input.sections) {
    const keepHeadingWithBody = section.heading === 'Customer notice and acknowledgement' ? 90 : 25;
    const textHeight = (section.lines ?? []).reduce((height, line) => height + wrapLine(line).length * 15, 0);
    const tableHeight = section.table ? estimateTableHeight(section.table) + 10 : 0;
    const compactSectionHeight = 22 + textHeight + tableHeight + 8;
    const maxBodyHeight = contentTopY - BOTTOM_Y;
    if (compactSectionHeight <= maxBodyHeight && compactSectionHeight > y - BOTTOM_Y) addPage();
    ensureSpace(section.table ? 80 : keepHeadingWithBody);
    drawWrapped(section.heading.trim(), 12, true, accent);
    for (const line of section.lines ?? []) {
      if (/\[CONFIRM/i.test(line)) drawConfirmation(line);
      else drawWrapped(line, 10);
    }
    if (section.table) { drawTable(section.table); y -= 10; }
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
