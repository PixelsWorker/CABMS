import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { decodePDFRawStream, PDFArray, PDFDict, PDFName, PDFNumber, PDFRawStream } from 'pdf-lib/cjs/core';
import { resolve } from 'node:path';
import { createLocalD1Database, type D1Database, type LocalD1Database } from '../backend/db/d1.ts';
import type { Env, WorkspaceAuthContext } from '../backend/types.ts';
import type { AuthenticationService } from '../backend/workers/auth.ts';
import { handleSyntheticDocumentPreviews } from '../backend/workers/routes/syntheticDocumentPreviews.ts';

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const row = value as Record<string, unknown>;
    return `{${Object.keys(row).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(row[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

type PdfToken = { kind: 'string'; bytes: Uint8Array } | { kind: 'array'; values: PdfToken[] } |
  { kind: 'name' | 'word' | 'dictionary'; value: string };

function decodedAsciiText(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) {
    if (byte < 0x20 || byte > 0x7e) throw new Error(`Unsupported non-printable/non-ASCII byte 0x${byte.toString(16).padStart(2, '0')}`);
    text += String.fromCharCode(byte);
  }
  return text;
}

const supportedContentOperators=new Set(['q','Q','cm','w','J','j','M','d','ri','i','gs','CS','cs','SC','SCN','sc','scn',
  'G','g','RG','rg','K','k','m','l','c','v','y','h','re','S','s','f','F','f*','B','B*','n',
  'BT','ET','Tc','Tw','Tz','TL','Tf','Tr','Ts','Td','TD','Tm','T*','Tj','TJ',"'",'"','Do','BMC','EMC','MP','DP','BX','EX']);

function textFromContentStream(bytes: Uint8Array, fontNames:Set<string>, xObjectNames:Set<string>, extGStateNames:Set<string>): string {
  const source = Buffer.from(bytes).toString('latin1');
  let offset = 0;
  const fail = (message: string): never => { throw new Error(`Unsupported or malformed PDF content stream at byte ${offset}: ${message}`); };
  const whitespace = (c: number) => c === 0 || c === 9 || c === 10 || c === 12 || c === 13 || c === 32;
  const delimiter = (c: number) => whitespace(c) || '()<>[]{}/%'.includes(String.fromCharCode(c));
  const skip = () => {
    while (offset < source.length) {
      if (whitespace(source.charCodeAt(offset))) { offset++; continue; }
      if (source[offset] === '%') { while (offset < source.length && source[offset] !== '\n' && source[offset] !== '\r') offset++; continue; }
      break;
    }
  };
  const literal = (): PdfToken => {
    offset++; let depth = 1; const out: number[] = [];
    while (offset < source.length && depth > 0) {
      let c = source.charCodeAt(offset++);
      if (c === 0x5c) {
        if (offset >= source.length) fail('trailing string escape');
        c = source.charCodeAt(offset++);
        if (c === 0x0d) { if (source.charCodeAt(offset) === 0x0a) offset++; continue; }
        if (c === 0x0a) continue;
        const escapes: Record<number, number> = { 110:10, 114:13, 116:9, 98:8, 102:12 };
        if (escapes[c] !== undefined) out.push(escapes[c]);
        else if (c >= 48 && c <= 55) {
          let octal = String.fromCharCode(c);
          for (let n=0; n<2 && offset<source.length && /[0-7]/.test(source[offset]); n++) octal += source[offset++];
          out.push(parseInt(octal,8) & 255);
        } else out.push(c);
      } else if (c === 0x28) { depth++; out.push(c); }
      else if (c === 0x29) { if (--depth > 0) out.push(c); }
      else out.push(c);
    }
    if (depth !== 0) fail('unterminated literal string');
    return { kind:'string', bytes:Uint8Array.from(out) };
  };
  const parse = (): PdfToken => {
    skip(); if (offset >= source.length) fail('unexpected end of stream');
    const c = source[offset];
    if (c === '(') return literal();
    if (c === '<' && source[offset+1] !== '<') {
      offset++; let hex='';
      while (offset < source.length && source[offset] !== '>') {
        const h=source[offset++]; if (/\s/.test(h)) continue; if (!/[0-9a-f]/i.test(h)) fail('invalid hex string'); hex += h;
      }
      if (source[offset++] !== '>') fail('unterminated hex string'); if (hex.length%2) hex+='0';
      return {kind:'string',bytes:Uint8Array.from(Buffer.from(hex,'hex'))};
    }
    if (c === '[') {
      offset++; const values:PdfToken[]=[];
      while (true) { skip(); if (offset>=source.length) fail('unterminated array'); if (source[offset]===']') {offset++;break;} values.push(parse()); }
      return {kind:'array',values};
    }
    if (c === '<' && source[offset+1] === '<') {
      offset+=2; let depth=1;
      while (depth>0) { skip(); if(offset>=source.length)fail('unterminated dictionary'); if(source.startsWith('<<',offset)){offset+=2;depth++;continue;} if(source.startsWith('>>',offset)){offset+=2;depth--;continue;} parse(); }
      return {kind:'dictionary',value:'<< >>'};
    }
    if (c === '/') {
      const start=++offset; while(offset<source.length&&!delimiter(source.charCodeAt(offset)))offset++;
      return {kind:'name',value:source.slice(start,offset)};
    }
    const start=offset; while(offset<source.length&&!delimiter(source.charCodeAt(offset)))offset++;
    if (start===offset) fail(`unexpected delimiter ${JSON.stringify(c)}`);
    return {kind:'word',value:source.slice(start,offset)};
  };
  const operands:PdfToken[]=[]; let text='';
  while (true) {
    skip(); if(offset>=source.length)break;
    const token=parse();
    if(token.kind!=='word' || /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(token.value) || ['true','false','null'].includes(token.value)) { operands.push(token); continue; }
    const operator=token.value;
    if(operator==='BI') fail('inline images are outside the supported synthetic PDF profile');
    if(!supportedContentOperators.has(operator))fail(`unsupported PDF content operator ${operator}`);
    const operand=operands[operands.length-1];
    if(operator==='Tj' || operator==="'" || operator==='"') {
      if(!operand || operand.kind!=='string') throw new Error(`Unsupported or malformed PDF content stream at byte ${offset}: ${operator} requires a string operand`);
      text+=decodedAsciiText(operand.bytes)+'\n';
    } else if(operator==='TJ') {
      if(!operand || operand.kind!=='array') throw new Error(`Unsupported or malformed PDF content stream at byte ${offset}: TJ requires a string/kerning array`);
      for(const part of operand.values) if(part.kind==='string') text+=decodedAsciiText(part.bytes); else if(part.kind==='word' && /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(part.value)){} else fail('TJ array contains an unsupported operand');
      text+='\n';
    } else if(operator==='Tf') {
      const fontName=operands[operands.length-2];
      if(!fontName || fontName.kind!=='name' || !fontNames.has(fontName.value)) fail('Tf references a missing or unsupported font resource');
    } else if(operator==='Tr') {
      if(!operand || operand.kind!=='word' || Number(operand.value)!==0) fail('unsupported non-default text render mode');
    } else if(operator==='Do') {
      if(!operand || operand.kind!=='name' || !xObjectNames.has(operand.value))fail('Do references an unsupported or missing XObject');
    } else if(operator==='gs') {
      if(!operand || operand.kind!=='name' || !extGStateNames.has(operand.value))fail('gs references an unsupported or missing graphics state');
    }
    operands.length=0;
  }
  if(operands.length)fail('trailing operands without an operator');
  return text;
}

async function pdfPageText(bytes: Uint8Array): Promise<string[]> {
  const document=await PDFDocument.load(bytes);
  return document.getPages().map((page,pageIndex)=>{
    const contents=page.node.Contents();
    if(!contents)throw new Error(`Page ${pageIndex+1} is missing content streams`);
    const values=contents instanceof PDFArray ? contents.asArray() : [contents];
    if(values.length===0)throw new Error(`Page ${pageIndex+1} has an empty content-stream array`);
    const resources=page.node.Resources();
    if(!resources)throw new Error(`Page ${pageIndex+1} is missing resources`);
    const fontEntry=resources.get(PDFName.of('Font'));
    if(!fontEntry)throw new Error(`Page ${pageIndex+1} has no font resources`);
    const fonts=document.context.lookup(fontEntry,PDFDict);
    const fontNames=new Set<string>();
    for(const name of fonts.keys()) {
      const value=fonts.get(name); if(!value)throw new Error(`Page ${pageIndex+1} font ${name} is missing`);
      const font=document.context.lookup(value,PDFDict);
      const base=font.get(PDFName.of('BaseFont')); const encoding=font.get(PDFName.of('Encoding'));
      if(!(base instanceof PDFName) || !['/Helvetica','/Helvetica-Bold'].includes(base.asString()) ||
        !(encoding instanceof PDFName) || encoding.asString()!=='/WinAnsiEncoding')
        throw new Error(`Page ${pageIndex+1} uses unsupported font encoding; expected Helvetica/Helvetica-Bold with WinAnsiEncoding`);
      fontNames.add(name.asString().replace(/^\//,''));
    }
    const xObjectNames=new Set<string>();
    const xObjectEntry=resources.get(PDFName.of('XObject'));
    if(xObjectEntry){
      const xObjects=document.context.lookup(xObjectEntry,PDFDict);
      for(const name of xObjects.keys()){
        const value=xObjects.get(name); if(!value)throw new Error(`Page ${pageIndex+1} XObject ${name} is missing`);
        const resolved=document.context.lookup(value); const dict=resolved instanceof PDFRawStream?resolved.dict:resolved;
        if(!(dict instanceof PDFDict) || dict.get(PDFName.of('Subtype'))?.toString()!='/Image')
          throw new Error(`Page ${pageIndex+1} uses unsupported XObject ${name}; Form XObjects are not parsed`);
        xObjectNames.add(name.asString().replace(/^\//,''));
      }
    }
    const extGStateNames=new Set<string>();
    const extGStateEntry=resources.get(PDFName.of('ExtGState'));
    if(extGStateEntry){
      const states=document.context.lookup(extGStateEntry,PDFDict);
      for(const name of states.keys()){
        const value=states.get(name); if(!value)throw new Error(`Page ${pageIndex+1} graphics state ${name} is missing`);
        const state=document.context.lookup(value,PDFDict);
        for(const key of state.keys())if(!['/Type','/ca','/CA'].includes(key.toString()))throw new Error(`Page ${pageIndex+1} uses unsupported graphics-state effect ${key}`);
        for(const key of [PDFName.of('ca'),PDFName.of('CA')]){const alpha=state.get(key);if(alpha){const number=document.context.lookup(alpha,PDFNumber);if(number.asNumber()<=0)throw new Error(`Page ${pageIndex+1} graphics state makes text invisible`);}}
        extGStateNames.add(name.asString().replace(/^\//,''));
      }
    }
    return values.map((value,streamIndex)=>{
      const stream=document.context.lookup(value);
      if(!(stream instanceof PDFRawStream))throw new Error(`Page ${pageIndex+1} content stream ${streamIndex+1} is not a parsed raw stream`);
      try { return textFromContentStream(decodePDFRawStream(stream).decode(),fontNames,xObjectNames,extGStateNames); }
      catch(error){throw new Error(`Page ${pageIndex+1} content stream ${streamIndex+1} could not be decoded/parsed: ${String(error)}`);}
    }).join('\n');
  });
}

test('PDF page text extraction is scoped to text-showing page operands and fails closed', async () => {
  const document=await PDFDocument.create(); const page=document.addPage(); const font=await document.embedFont(StandardFonts.Helvetica);
  page.drawText('PAGE-CONTENT-MARKER',{font});
  const orphan=PDFRawStream.of(PDFDict.withContext(document.context),Buffer.from('BT (ORPHAN-STREAM-MARKER) Tj ET','ascii'));
  document.context.register(orphan);
  const saved=await document.save(); const parsed=await PDFDocument.load(saved);
  assert.ok(parsed.context.enumerateIndirectObjects().some(([,object])=>object instanceof PDFRawStream &&
    Buffer.from(decodePDFRawStream(object).decode()).toString('latin1').includes('ORPHAN-STREAM-MARKER')),
  'the unrelated marker is genuinely present in an indirect PDF stream');
  const text=(await pdfPageText(saved)).join('\n');
  assert.equal(text.includes('PAGE-CONTENT-MARKER'),true,'the same decoded-text includes check used by the route sees page text');
  assert.equal(text.includes('ORPHAN-STREAM-MARKER'),false,'the same decoded-text check used by the route cannot see an unrelated indirect stream');

  const malformed=await PDFDocument.create(); const badPage=malformed.addPage(); const malformedFont=await malformed.embedFont(StandardFonts.Helvetica);
  badPage.drawText('VALID SUPPORTED FONT',{font:malformedFont}); const badDict=PDFDict.withContext(malformed.context);
  badDict.set(PDFName.of('Filter'),PDFName.of('FlateDecode'));
  const badRef=malformed.context.register(PDFRawStream.of(badDict,Buffer.from('not-deflate','ascii')));
  badPage.node.addContentStream(badRef);
  await assert.rejects(pdfPageText(await malformed.save()),/Page 1 content stream 2 could not be decoded\/parsed/);

  const formDocument=await PDFDocument.create(); const formPage=formDocument.addPage(); const formFont=await formDocument.embedFont(StandardFonts.Helvetica);
  formPage.drawText('VISIBLE BASELINE',{font:formFont});
  const form=PDFDict.withContext(formDocument.context); form.set(PDFName.of('Type'),PDFName.of('XObject')); form.set(PDFName.of('Subtype'),PDFName.of('Form'));
  const xObjects=PDFDict.withContext(formDocument.context); xObjects.set(PDFName.of('HiddenForm'),formDocument.context.register(form));
  formPage.node.Resources()!.set(PDFName.of('XObject'),xObjects);
  await assert.rejects(pdfPageText(await formDocument.save()),/unsupported XObject .*Form XObjects are not parsed/);

  const invisible=await PDFDocument.create(); const invisiblePage=invisible.addPage(); const invisibleFont=await invisible.embedFont(StandardFonts.Helvetica);
  invisiblePage.drawText('VISIBLE BASELINE',{font:invisibleFont});
  const fontResources=invisible.context.lookup(invisiblePage.node.Resources()!.get(PDFName.of('Font'))!,PDFDict);
  const resourceName=fontResources.keys()[0].toString();
  const hiddenText=Buffer.from(`BT ${resourceName} 12 Tf 3 Tr (HIDDEN TEXT) Tj ET`,'ascii');
  invisiblePage.node.addContentStream(invisible.context.register(PDFRawStream.of(PDFDict.withContext(invisible.context),hiddenText)));
  await assert.rejects(pdfPageText(await invisible.save()),/content stream 2 could not be decoded\/parsed: Error: Unsupported or malformed PDF content stream.*unsupported non-default text render mode/);

  const clipped=await PDFDocument.create(); const clippedPage=clipped.addPage(); const clippedFont=await clipped.embedFont(StandardFonts.Helvetica);
  clippedPage.drawText('VISIBLE BASELINE',{font:clippedFont});
  clippedPage.node.addContentStream(clipped.context.register(PDFRawStream.of(PDFDict.withContext(clipped.context),Buffer.from('0 0 10 10 re W n','ascii'))));
  await assert.rejects(pdfPageText(await clipped.save()),/content stream 2 could not be decoded\/parsed: Error: Unsupported or malformed PDF content stream.*unsupported PDF content operator W/);

  const empty=await PDFDocument.create(); empty.addPage();
  await assert.rejects(pdfPageText(await empty.save()),/Page 1 is missing content streams/);
});

async function insertSignoff(db: D1Database, workspace: string, job: string, occurrence: string,
  answerVersion: number, formRevision: string, digestOverride?: string,
  answers: Record<string, unknown> = { inspection_result: 'PASS - synthetic' },
  signer = 'synthetic-owner', signedAt = '2026-12-17T10:00:00.000Z') {
  const snapshot = { schema_version: 1, workspace_id: workspace, job_id: job, occurrence_key: occurrence,
    form_revision_id: formRevision, answer_version: answerVersion, answers, signer, signed_at: signedAt };
  const digest = digestOverride ?? createHash('sha256').update(canonicalJson(snapshot)).digest('hex');
  await db.prepare('INSERT INTO compliance_signoffs VALUES(?,?,?,?,?,?)')
    .bind(workspace, job, occurrence, answerVersion, digest, JSON.stringify(snapshot)).run();
  return digest;
}

function previewFixture() {
  const sqlite = createLocalD1Database() as LocalD1Database;
  const memberships = new Map<string, WorkspaceAuthContext['role']>([['solarcell\0owner', 'owner_admin'], ['solarcell\0staff', 'office_staff']]);
  const DB = {
    prepare(query: string) {
      if (query.includes('SELECT wm.role FROM workspace_memberships')) {
        let params: unknown[] = [];
        const stmt = {
          bind(...values: unknown[]) { params = values; return stmt; },
          async first<T>() { return (memberships.get(`${params[0]}\0${params[1]}`) ? { role: memberships.get(`${params[0]}\0${params[1]}`) } : null) as T | null; },
        };
        return stmt;
      }
      return sqlite.prepare(query);
    },
    exec: sqlite.exec.bind(sqlite), batch: sqlite.batch.bind(sqlite), dump: sqlite.dump.bind(sqlite),
  } as unknown as D1Database;
  const auth: WorkspaceAuthContext = {
    userId: 'owner', email: 'owner@example.invalid', displayName: 'Test Owner', providerId: 'test',
    providerSubjectId: 'owner-subject', workspaceId: 'solarcell', role: 'owner_admin',
  };
  const authentication = {
    async authenticateRequest(_db: D1Database, request: Request) {
      if (request.headers.get('Authorization') === 'Bearer valid-owner') return auth;
      if (request.headers.get('Authorization') === 'Bearer valid-staff') return { ...auth, userId: 'staff', role: 'office_staff' as const };
      return null;
    },
  } as unknown as AuthenticationService;
  const objects = new Map<string, Uint8Array>();
  const bucket = {
    async put(key: string, data: Uint8Array) { objects.set(key, Uint8Array.from(data)); },
    async get(key: string) { const data = objects.get(key); return data ? { size: data.length, async arrayBuffer() { return Uint8Array.from(data).buffer; } } : null; },
    async delete(key: string) { objects.delete(key); },
  };
  return { sqlite, DB, auth, authentication, objects, bucket, memberships };
}

async function installPreviewSchema(f: ReturnType<typeof previewFixture>) {
  await f.sqlite.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE workspaces(id TEXT PRIMARY KEY);
    CREATE TABLE users(id TEXT PRIMARY KEY, display_name TEXT, disabled INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE workspace_settings(workspace_id TEXT PRIMARY KEY, trading_name TEXT NOT NULL);
    CREATE TABLE workspace_memberships(workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL, membership_status TEXT NOT NULL);
    CREATE TABLE template_revisions(id TEXT PRIMARY KEY, status TEXT NOT NULL, template_id TEXT NOT NULL, version TEXT NOT NULL, content TEXT NOT NULL);
    CREATE TABLE document_templates(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, status TEXT NOT NULL, name TEXT NOT NULL);
    CREATE TABLE template_revision_output(revision_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, category TEXT NOT NULL, linked_form_revision_id TEXT, document_type_id TEXT NOT NULL);
    CREATE TABLE document_type_catalog(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, status TEXT NOT NULL, code TEXT NOT NULL, title TEXT NOT NULL, UNIQUE(workspace_id,id));
    CREATE TABLE compliance_jobs(workspace_id TEXT NOT NULL, id TEXT NOT NULL, status TEXT NOT NULL, title TEXT NOT NULL,
      updated_at TEXT NOT NULL, customer_name TEXT, site_address TEXT, brand_id TEXT, assignee_id TEXT, PRIMARY KEY(workspace_id,id));
    CREATE TABLE form_sections(id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL,revision_id TEXT NOT NULL,title TEXT NOT NULL,display_order INTEGER NOT NULL);
    CREATE TABLE form_fields(id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL,section_id TEXT NOT NULL,field_key TEXT NOT NULL,label TEXT NOT NULL,field_type TEXT NOT NULL,display_order INTEGER NOT NULL);
    CREATE TABLE compliance_requirements(workspace_id TEXT NOT NULL, job_id TEXT NOT NULL, occurrence_key TEXT NOT NULL, revision_id TEXT NOT NULL, PRIMARY KEY(workspace_id,job_id,occurrence_key));
    CREATE TABLE compliance_signoffs(workspace_id TEXT NOT NULL, job_id TEXT NOT NULL, occurrence_key TEXT NOT NULL, answer_version INTEGER NOT NULL, digest TEXT NOT NULL, snapshot_json TEXT NOT NULL, PRIMARY KEY(workspace_id,job_id,occurrence_key,answer_version));
    CREATE TABLE compliance_decisions(workspace_id TEXT NOT NULL, job_id TEXT NOT NULL, occurrence_key TEXT NOT NULL, kind TEXT NOT NULL);`);
  await f.sqlite.exec(readFileSync(resolve(process.cwd(), 'proposals/0035_synthetic_document_preview_receipts.proposed.sql'), 'utf8'));
  await f.sqlite.exec(readFileSync(resolve(process.cwd(), 'migrations/0041_synthetic_preview_job_record_retention.sql'), 'utf8'));
  await f.sqlite.exec(readFileSync(resolve(process.cwd(), 'migrations/0042_allow_published_smoke_preview_retention.sql'), 'utf8'));
  await f.sqlite.exec(`INSERT INTO workspaces VALUES('solarcell'); INSERT INTO workspaces VALUES('cctv');
    INSERT INTO users VALUES('owner','Test Owner',0);
    INSERT INTO users VALUES('tech-solarcell','Solarcell Technician',0);
    INSERT INTO users VALUES('tech-smart_home','Smart Home Technician',0);
    INSERT INTO users VALUES('tech-cctv','CCTV Technician',0);
    INSERT INTO workspace_settings VALUES('solarcell','Solarcell Workspace Trading');
    INSERT INTO workspace_settings VALUES('smart_home','Smart Home Workspace Trading');
    INSERT INTO workspace_settings VALUES('cctv','CCTV Workspace Trading');
    INSERT INTO workspace_memberships VALUES('solarcell','tech-solarcell','technician','ACTIVE');
    INSERT INTO workspace_memberships VALUES('smart_home','tech-smart_home','technician','ACTIVE');
    INSERT INTO workspace_memberships VALUES('cctv','tech-cctv','technician','ACTIVE');
    INSERT INTO document_templates VALUES('template-cotc','solarcell','ACTIVE','Synthetic CoTC template');
    INSERT INTO template_revisions VALUES('revision-cotc-v1','PUBLISHED','template-cotc','v1','CERTIFICATE OF TEST AND COMPLIANCE\n[[CUSTOMER]]\n[[SITE]]');
    INSERT INTO template_revisions VALUES('revision-cotc-v2','PUBLISHED','template-cotc','v2','CERTIFICATE OF TEST AND COMPLIANCE\n[[CUSTOMER]]\n[[SITE]]\nSYNTHETIC REVISION TWO');
    INSERT INTO template_revisions VALUES('revision-cotc-v3','PUBLISHED','template-cotc','v3','MISMATCHED FORM REVISION');
    INSERT INTO template_revisions VALUES('revision-cotc-v4','PUBLISHED','template-cotc','v4','UNLINKED FORM REVISION');
    INSERT INTO document_type_catalog VALUES('doc-cotc','solarcell','PUBLISHED','COTC','Certificate of Test and Compliance');
    INSERT INTO template_revision_output VALUES('revision-cotc-v1','solarcell','Compliance','form-revision-v1','doc-cotc');
    INSERT INTO template_revision_output VALUES('revision-cotc-v2','solarcell','Compliance','form-revision-v1','doc-cotc');
    INSERT INTO template_revision_output VALUES('revision-cotc-v3','solarcell','Compliance','form-revision-v2','doc-cotc');
    INSERT INTO template_revision_output VALUES('revision-cotc-v4','solarcell','Compliance',NULL,'doc-cotc');
    INSERT INTO compliance_jobs VALUES('solarcell','job-completed-1','COMPLETED','Synthetic completed job','2026-12-13T00:00:00Z','Solarcell synthetic customer','1 Solar Street [SYNTHETIC]','solarcell',NULL);
    INSERT INTO compliance_jobs VALUES('cctv','job-completed-1','COMPLETED','Other workspace job','2026-12-13T00:00:00Z','CCTV other customer','9 Camera Road [SYNTHETIC]','cctv',NULL);
    INSERT INTO compliance_requirements VALUES('solarcell','job-completed-1','form-cotc','form-revision-v1');
    INSERT INTO compliance_requirements VALUES('solarcell','job-completed-1','form-other','form-revision-v1');
    INSERT INTO compliance_requirements VALUES('solarcell','job-completed-1','form-withdrawn','form-revision-v1');
    INSERT INTO compliance_requirements VALUES('solarcell','job-completed-1','form-bad-digest','form-revision-v1');
    INSERT INTO compliance_requirements VALUES('cctv','job-completed-1','form-cotc','form-revision-v1');`);
  await f.sqlite.exec(`INSERT INTO form_sections VALUES('section-v1','solarcell','form-revision-v1','Inspection',0);
    INSERT INTO form_fields VALUES('field-result','solarcell','section-v1','inspection_result','Inspection result','PASS_FAIL',0);`);
  await insertSignoff(f.DB, 'solarcell', 'job-completed-1', 'form-cotc', 1, 'form-revision-v1');
  await insertSignoff(f.DB, 'solarcell', 'job-completed-1', 'form-cotc', 2, 'form-revision-v1');
  await insertSignoff(f.DB, 'solarcell', 'job-completed-1', 'form-other', 1, 'form-revision-v1');
  await insertSignoff(f.DB, 'solarcell', 'job-completed-1', 'form-withdrawn', 1, 'form-revision-v1');
  await insertSignoff(f.DB, 'solarcell', 'job-completed-1', 'form-bad-digest', 1, 'form-revision-v1', 'b'.repeat(64));
  await insertSignoff(f.DB, 'cctv', 'job-completed-1', 'form-cotc', 1, 'form-revision-v1');
  await f.DB.prepare("INSERT INTO compliance_decisions VALUES('solarcell','job-completed-1','form-withdrawn','WITHDRAW')").run();
}

function request(path: string, method = 'GET', token = 'valid-owner', body?: unknown) {
  return new Request(`https://worker.test/api/v1/workspaces/${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

test('preview API is opt-in, workspace-admin-only, idempotent and digest-verified on private retrieval', async t => {
  const f = previewFixture(); t.after(() => f.sqlite.getSqliteHandle().close()); await installPreviewSchema(f);
  const enabled: Env = { DB: f.DB, ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: f.bucket as never };
  const call = (req: Request, env = enabled) => handleSyntheticDocumentPreviews(req, env,
    /^\/api\/v1\/workspaces\/([^/]+)/.exec(new URL(req.url).pathname)?.[1] ?? 'solarcell',
    req.url.endsWith('/options') ? undefined : /\/documents\/previews\/([^/]+)\/content$/.exec(req.url)?.[1],
    req.url.endsWith('/options') ? 'options' : req.method === 'GET' && req.url.endsWith('/content') ? 'content' : undefined,
    'req_synthetic_preview_test', f.authentication);
  const unavailable = await call(request('solarcell/documents/previews/options'), { ...enabled, SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: undefined });
  assert.equal(unavailable.status, 404);
  assert.equal((await call(request('solarcell/documents/previews/options'), { ...enabled, ENVIRONMENT: 'production' })).status, 404);
  assert.equal((await call(request('solarcell/documents/previews/options', 'GET', 'invalid'))).status, 401);
  assert.equal((await call(request('solarcell/documents/previews/options', 'GET', 'valid-staff'))).status, 403);
  const options = await call(request('solarcell/documents/previews/options'));
  assert.equal(options.status, 200);
  const choices = await options.json() as {
    template_revisions: { template_revision_id: string; linked_form_revision_id: string; compatible_signoff_keys: string[] }[];
    completed_signoffs: { job_id: string; occurrence_key: string; answer_version: number; form_revision_id: string }[];
  };
  assert.equal(choices.template_revisions[0].template_revision_id, 'revision-cotc-v1');
  assert.deepEqual(choices.template_revisions.map(item => item.template_revision_id), [
    'revision-cotc-v1', 'revision-cotc-v2', 'revision-cotc-v3', 'revision-cotc-v4',
  ], 'options retain published revisions but identify which ones have a compatible signed form');
  assert.equal(choices.completed_signoffs[0].job_id, 'job-completed-1');
  assert.deepEqual(choices.completed_signoffs.map(({ occurrence_key, answer_version }) => [occurrence_key, answer_version]), [
    ['form-cotc', 2], ['form-other', 1],
  ], 'options exclude bad digest, withdrawn, and superseded signoffs while scoping withdrawal to its occurrence and workspace');
  assert.equal(choices.template_revisions[0].linked_form_revision_id, choices.completed_signoffs[0].form_revision_id);
  assert.deepEqual(choices.template_revisions[0].compatible_signoff_keys, [
    ['job-completed-1', 'form-cotc', '2'].join('\0'),
    ['job-completed-1', 'form-other', '1'].join('\0'),
  ]);
  assert.deepEqual(choices.template_revisions[2].compatible_signoff_keys, []);
  assert.deepEqual(choices.template_revisions[3].compatible_signoff_keys, []);
  const body = { job_id: 'job-completed-1', occurrence_key: 'form-cotc', answer_version: 2,
    template_revision_id: 'revision-cotc-v1', idempotency_key: 'preview-route-key-0001' };
  const createdResponse = await call(request('solarcell/documents/previews', 'POST', 'valid-owner', body));
  assert.equal(createdResponse.status, 201);
  const created = await createdResponse.json() as { receipt_id: string; status: string; preview_state: string; retention_until_ms: number; content_sha256: string; content_path: string };
  assert.equal(created.status, 'PREVIEW_ONLY'); assert.equal(created.preview_state, 'READY_FOR_TEST_DELIVERY');
  assert.ok(created.retention_until_ms - Date.now() >= 4.9 * 365 * 86400000);
  assert.equal('storage_key' in created, false);
  const replay = await call(request('solarcell/documents/previews', 'POST', 'valid-owner', body));
  assert.equal((await replay.json() as { receipt_id: string }).receipt_id, created.receipt_id);
  assert.equal(f.objects.size, 1);
  const withdrawn = await call(request('solarcell/documents/previews', 'POST', 'valid-owner', {
    ...body, occurrence_key: 'form-withdrawn', answer_version: 1, idempotency_key: 'withdrawn-preview-key-0001',
  }));
  assert.equal(withdrawn.status, 422);
  assert.equal((await withdrawn.json() as { code: string }).code, 'SIGNOFF_REQUIRED');
  const superseded = await call(request('solarcell/documents/previews', 'POST', 'valid-owner', {
    ...body, answer_version: 1, idempotency_key: 'superseded-preview-key-0001',
  }));
  assert.equal(superseded.status, 422);
  assert.equal((await superseded.json() as { code: string }).code, 'SIGNOFF_REQUIRED');
  const contentRequest = request(`solarcell/documents/previews/${created.receipt_id}/content`);
  const content = await call(contentRequest);
  assert.equal(content.status, 200); assert.equal(content.headers.get('X-Preview-Status'), 'PREVIEW_ONLY');
  assert.equal(content.headers.get('X-Preview-SHA256'), created.content_sha256);
  assert.equal(new TextDecoder().decode((await content.arrayBuffer()).slice(0, 8)), '%PDF-1.7');
  assert.equal(content.headers.get('Cache-Control'), 'private, no-store');
  for (const [template_revision_id, idempotency_key] of [
    ['revision-cotc-v3', 'preview-mismatch-key-0001'],
    ['revision-cotc-v4', 'preview-null-link-key-0001'],
  ]) {
    const incompatible = await call(request('solarcell/documents/previews', 'POST', 'valid-owner', {
      ...body, template_revision_id, idempotency_key,
    }));
    assert.equal(incompatible.status, 422);
    assert.equal((await incompatible.json() as { code: string }).code, 'REVISION_UNAVAILABLE');
  }
  assert.equal((await call(request(`cctv/documents/previews/${created.receipt_id}/content`))).status, 403);
  const conflict = await call(request('solarcell/documents/previews', 'POST', 'valid-owner', { ...body, template_revision_id: 'revision-cotc-v2' }));
  assert.equal(conflict.status, 409);
  assert.equal(f.objects.size, 1, 'the route performs no email or external delivery; only one private PDF object exists');
});

test('preview route binds all five published certificate types across workspaces and preserves source digests', async t => {
  const f = previewFixture(); t.after(() => f.sqlite.getSqliteHandle().close()); await installPreviewSchema(f);
  await f.sqlite.exec("INSERT INTO workspaces VALUES('smart_home')");
  for (const workspace of ['smart_home', 'cctv']) f.memberships.set(`${workspace}\0owner`, 'owner_admin');
  const env: Env = { DB: f.DB, ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: f.bucket as never };
  const workspaces = ['solarcell', 'smart_home', 'cctv'] as const;
  // The stored and published CABMS document type code is SMOKE. Keep this
  // fixture aligned with the actual document_type_catalog values.
  const codes = ['TCA1', 'TCA2', 'COTC', 'JSA', 'SMOKE'] as const;
  const generated: Array<{ workspace: string; customer: string; site: string; marker: string }> = [];
  for (const workspace of workspaces) for (const code of codes) {
    const pair = `${workspace}-${code.toLowerCase().replaceAll('_', '-')}`;
    const templateId = `template-${pair}`, revisionId = `revision-${pair}`, typeId = `doc-${pair}`;
    const formRevision = `form-revision-${pair}`, jobId = `job-${pair}`, occurrence = `occ-${pair}`;
    const customer = `CUSTOMER_${pair.toUpperCase().replaceAll('-', '_')}`;
    const site = `SITE_${pair.toUpperCase().replaceAll('-', '_')}`;
    const marker = `ANSWER_${pair.toUpperCase().replaceAll('-', '_')}`;
    const signer = `SIGNER_${pair.toUpperCase().replaceAll('-', '_')}`;
    const signedAt = '2026-12-17T11:22:33.000Z';
    const longClause = `${code} published source line for the synthetic compliance preview `.repeat(5).trim();
    assert.ok(longClause.length > 240, 'fixture covers a published template line longer than the PDF field bound');
    const sourceContent = `SYNTHETIC DEVELOPMENT PREVIEW \u2014 NOT A LEGAL CERTIFICATE\n${longClause}`;
    await f.DB.batch([
      f.DB.prepare('INSERT INTO document_templates VALUES(?,?,?,?)').bind(templateId, workspace, 'ACTIVE', `Synthetic ${code}`),
      f.DB.prepare('INSERT INTO template_revisions VALUES(?,?,?,?,?)').bind(revisionId, 'PUBLISHED', templateId, 'v1', sourceContent),
      f.DB.prepare('INSERT INTO document_type_catalog VALUES(?,?,?,?,?)').bind(typeId, workspace, 'PUBLISHED', code, `Synthetic ${code}`),
      f.DB.prepare('INSERT INTO template_revision_output VALUES(?,?,?,?,?)').bind(revisionId, workspace, 'Compliance', formRevision, typeId),
      f.DB.prepare('INSERT INTO compliance_jobs VALUES(?,?,?,?,?,?,?,?,?)').bind(workspace, jobId, 'COMPLETED', `Synthetic ${code} job`, '2026-12-17T00:00:00Z', customer, site, workspace, `tech-${workspace}`),
      f.DB.prepare('INSERT INTO compliance_requirements VALUES(?,?,?,?)').bind(workspace, jobId, occurrence, formRevision),
      f.DB.prepare('INSERT INTO form_sections VALUES(?,?,?,?,?)').bind(`section-${pair}`, workspace, formRevision, 'Signed test section', 0),
      f.DB.prepare('INSERT INTO form_fields VALUES(?,?,?,?,?,?,?)').bind(`field-${pair}`, workspace, `section-${pair}`, 'answer_marker', 'Signed answer marker', 'TEXT', 0),
    ]);
    const digest = await insertSignoff(f.DB, workspace, jobId, occurrence, 1, formRevision, undefined,
      { answer_marker: marker }, signer, signedAt);
    const signedDigestBefore = await f.DB.prepare('SELECT digest FROM compliance_signoffs WHERE workspace_id=? AND job_id=? AND occurrence_key=? AND answer_version=1')
      .bind(workspace, jobId, occurrence).first<{ digest: string }>();
    const create = request(`${workspace}/documents/previews`, 'POST', 'valid-owner', {
      job_id: jobId, occurrence_key: occurrence, answer_version: 1,
      template_revision_id: revisionId, idempotency_key: `preview-${pair}-key-001`,
    });
    const createdResponse = await handleSyntheticDocumentPreviews(create, env, workspace, undefined, undefined,
      `req_${pair}`, f.authentication);
    assert.equal(createdResponse.status, 201, `${workspace}/${code} preview created: ${await createdResponse.clone().text()}`);
    const created = await createdResponse.json() as { receipt_id: string; workspace_id: string; delivery_eligible: false; content_path: string; source_sha256: string };
    assert.equal(created.workspace_id, workspace);
    assert.equal(created.delivery_eligible, false);
    const expectedSource = { workspace_id: workspace, job_id: jobId, occurrence_key: occurrence, answer_version: 1,
      signoff_digest: digest,
      job_identity: { customer_name: customer, site_address: site, brand_id: workspace,
        assigned_technician: `${workspace === 'solarcell' ? 'Solarcell' : workspace === 'smart_home' ? 'Smart Home' : 'CCTV'} Technician` },
      issuer_profile: { trading_name: `${workspace === 'solarcell' ? 'Solarcell' : workspace === 'smart_home' ? 'Smart Home' : 'CCTV'} Workspace Trading` },
      template_revision_id: revisionId, template_version: 'v1', template_content: sourceContent,
      document_type_id: typeId, idempotency_key: `preview-${pair}-key-001` };
    assert.equal(created.source_sha256, createHash('sha256').update(JSON.stringify(expectedSource)).digest('hex'),
      `${workspace}/${code} source digest uses the raw published revision text, including its em dash`);
    assert.equal((await f.DB.prepare('SELECT content FROM template_revisions WHERE id=?').bind(revisionId).first<{content:string}>())?.content,
      sourceContent, `${workspace}/${code} source revision remains unchanged`);
    const contentResponse = await handleSyntheticDocumentPreviews(
      request(`${workspace}/documents/previews/${created.receipt_id}/content`), env, workspace,
      created.receipt_id, 'content', `req_content_${pair}`, f.authentication);
    assert.equal(contentResponse.status, 200);
    const pageText = (await pdfPageText(new Uint8Array(await contentResponse.arrayBuffer()))).join('\n');
    assert.ok(pageText.includes('DRAFT - SYNTHETIC DATA - NOT FOR ISSUE'),
      `${workspace}/${code} remains visibly watermarked as not for issue`);
    assert.ok(pageText.includes('PREVIEW-ONLY'),
      `${workspace}/${code} discloses that signed values are preview-only`);
    const technicianName = `${workspace === 'solarcell' ? 'Solarcell' : workspace === 'smart_home' ? 'Smart Home' : 'CCTV'} Technician`;
    const tradingName = `${workspace === 'solarcell' ? 'Solarcell' : workspace === 'smart_home' ? 'Smart Home' : 'CCTV'} Workspace Trading`;
    const expectedPdfValues = workspace === 'smart_home' && code === 'COTC'
      ? [workspace, occurrence, marker, signer, signedAt, digest]
      : [workspace, jobId, customer, site, occurrence, marker, signer, signedAt, digest,
        technicianName, tradingName, '[NOT RECORDED IN VERIFIED WORKSPACE RECORDS]'];
    for (const expected of expectedPdfValues) {
      assert.ok(pageText.includes(expected), `${workspace}/${code} includes signed, scoped value ${expected}`);
    }
    assert.ok(pageText.includes('PREVIEW - NOT A LEGAL CERTIFICATE'), `${workspace}/${code} renders U+2014 as a safe ASCII hyphen`);
    assert.ok(pageText.includes(`${code} published source line`), `${workspace}/${code} renders the start of the long template line`);
    assert.ok(pageText.includes('synthetic compliance preview'), `${workspace}/${code} renders the ending content of the wrapped template line`);
    assert.equal((await f.DB.prepare('SELECT digest FROM compliance_signoffs WHERE workspace_id=? AND job_id=? AND occurrence_key=? AND answer_version=1')
      .bind(workspace, jobId, occurrence).first<{ digest: string }>())?.digest, signedDigestBefore?.digest,
      `${workspace}/${code} signed-record digest remains unchanged`);
    for (const other of generated) {
      assert.equal(pageText.includes(other.customer), false, `${workspace}/${code} does not leak ${other.workspace} customer`);
      assert.equal(pageText.includes(other.site), false, `${workspace}/${code} does not leak ${other.workspace} site`);
      assert.equal(pageText.includes(other.marker), false, `${workspace}/${code} does not leak ${other.workspace} signed answer`);
    }
    const crossWorkspace = workspaces.find(other => other !== workspace)!;
    const crossRead = await handleSyntheticDocumentPreviews(
      request(`${crossWorkspace}/documents/previews/${created.receipt_id}/content`), env, crossWorkspace,
      created.receipt_id, 'content', `req_cross_${pair}`, f.authentication);
    assert.notEqual(crossRead.status, 200, `${workspace} receipt cannot be retrieved through ${crossWorkspace}`);
    generated.push({ workspace, customer, site, marker });
  }
  assert.equal(f.objects.size, workspaces.length * codes.length,
    'all five document types generate private previews in all three workspaces');
  const corruptedRevisionId = 'revision-solarcell-jsa';
  await f.DB.prepare('UPDATE template_revisions SET content=? WHERE id=?').bind('Synthetic corrupted \uFFFD template', corruptedRevisionId).run();
  const rejected = await handleSyntheticDocumentPreviews(request('solarcell/documents/previews', 'POST', 'valid-owner', {
    job_id: 'job-solarcell-jsa', occurrence_key: 'occ-solarcell-jsa', answer_version: 1,
    template_revision_id: corruptedRevisionId, idempotency_key: 'preview-fffd-rejection-key-001',
  }), env, 'solarcell', undefined, undefined, 'req_fffd_rejection', f.authentication);
  assert.equal(rejected.status, 422, 'U+FFFD remains rejected and cannot be silently rewritten in a preview');
});
