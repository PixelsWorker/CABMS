import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createLocalD1Database, type D1Database, type LocalD1Database } from '../backend/db/d1.ts';
import type { Env, WorkspaceAuthContext } from '../backend/types.ts';
import type { AuthenticationService } from '../backend/workers/auth.ts';
import { handleSyntheticDocumentPreviews } from '../backend/workers/routes/syntheticDocumentPreviews.ts';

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
    CREATE TABLE users(id TEXT PRIMARY KEY);
    CREATE TABLE template_revisions(id TEXT PRIMARY KEY, status TEXT NOT NULL, template_id TEXT NOT NULL, version TEXT NOT NULL, content TEXT NOT NULL);
    CREATE TABLE document_templates(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, status TEXT NOT NULL, name TEXT NOT NULL);
    CREATE TABLE template_revision_output(revision_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, category TEXT NOT NULL, document_type_id TEXT NOT NULL);
    CREATE TABLE document_type_catalog(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, status TEXT NOT NULL, code TEXT NOT NULL, title TEXT NOT NULL, UNIQUE(workspace_id,id));
    CREATE TABLE compliance_jobs(workspace_id TEXT NOT NULL, id TEXT NOT NULL, status TEXT NOT NULL, title TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(workspace_id,id));
    CREATE TABLE compliance_signoffs(workspace_id TEXT NOT NULL, job_id TEXT NOT NULL, occurrence_key TEXT NOT NULL, answer_version INTEGER NOT NULL, digest TEXT NOT NULL, snapshot_json TEXT NOT NULL, PRIMARY KEY(workspace_id,job_id,occurrence_key,answer_version));`);
  await f.sqlite.exec(readFileSync(resolve(process.cwd(), 'proposals/0035_synthetic_document_preview_receipts.proposed.sql'), 'utf8'));
  await f.sqlite.exec(`INSERT INTO workspaces VALUES('solarcell'); INSERT INTO users VALUES('owner');
    INSERT INTO document_templates VALUES('template-cotc','solarcell','ACTIVE','Synthetic CoTC template');
    INSERT INTO template_revisions VALUES('revision-cotc-v1','PUBLISHED','template-cotc','v1','CERTIFICATE OF TEST AND COMPLIANCE\n[[CUSTOMER]]\n[[SITE]]');
    INSERT INTO template_revisions VALUES('revision-cotc-v2','PUBLISHED','template-cotc','v2','CERTIFICATE OF TEST AND COMPLIANCE\n[[CUSTOMER]]\n[[SITE]]\nSYNTHETIC REVISION TWO');
    INSERT INTO document_type_catalog VALUES('doc-cotc','solarcell','PUBLISHED','COTC','Certificate of Test and Compliance');
    INSERT INTO template_revision_output VALUES('revision-cotc-v1','solarcell','Compliance','doc-cotc');
    INSERT INTO template_revision_output VALUES('revision-cotc-v2','solarcell','Compliance','doc-cotc');
    INSERT INTO compliance_jobs VALUES('solarcell','job-completed-1','COMPLETED','Synthetic completed job','2026-12-13T00:00:00Z');
    INSERT INTO compliance_signoffs VALUES('solarcell','job-completed-1','form-cotc',1,'${'a'.repeat(64)}','{"answers":{}}');`);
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
  const choices = await options.json() as { template_revisions: { template_revision_id: string }[]; completed_signoffs: { job_id: string; occurrence_key: string; answer_version: number }[] };
  assert.equal(choices.template_revisions[0].template_revision_id, 'revision-cotc-v1');
  assert.equal(choices.completed_signoffs[0].job_id, 'job-completed-1');
  const body = { job_id: 'job-completed-1', occurrence_key: 'form-cotc', answer_version: 1,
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
  const contentRequest = request(`solarcell/documents/previews/${created.receipt_id}/content`);
  const content = await call(contentRequest);
  assert.equal(content.status, 200); assert.equal(content.headers.get('X-Preview-Status'), 'PREVIEW_ONLY');
  assert.equal(content.headers.get('X-Preview-SHA256'), created.content_sha256);
  assert.equal(new TextDecoder().decode((await content.arrayBuffer()).slice(0, 8)), '%PDF-1.7');
  assert.equal(content.headers.get('Cache-Control'), 'private, no-store');
  assert.equal((await call(request(`cctv/documents/previews/${created.receipt_id}/content`))).status, 403);
  const conflict = await call(request('solarcell/documents/previews', 'POST', 'valid-owner', { ...body, template_revision_id: 'revision-cotc-v2' }));
  assert.equal(conflict.status, 409);
  assert.equal(f.objects.size, 1, 'the route performs no email or external delivery; only one private PDF object exists');
});
