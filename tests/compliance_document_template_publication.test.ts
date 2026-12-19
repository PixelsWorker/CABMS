import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLocalD1Database, type LocalD1Database } from '../backend/db/d1.ts';
import { initializePreOperationalDatabase } from './support/preOperationalMigrations.ts';
import { createWorker } from '../backend/index.ts';
import { createAuthenticationService } from '../backend/workers/auth.ts';
import { createFirebaseFixture } from './support/firebaseTokens.ts';
import { G01_TEST_AUTH, installG01TestAuthFixtures } from './support/g01SyntheticFixtures.ts';

const root = path.resolve(fileURLToPath(import.meta.url), '..', '..');
const migration = (name: string) => readFileSync(path.join(root, 'migrations', name), 'utf8');

// Source references establish section coverage only. Client legal wording and issuer identity stay unresolved.
const draftSources = [
  {
    code: 'JSA', title: 'Job Safety Analysis (JSA)', formCode: 'JSA-PUBLISH-TEST',
    content: [
      'DRAFT FOR CLIENT SOURCE REVIEW - NOT APPROVED FOR ISSUE',
      'Reference: client supplied Form JSA-01 Rev 1.0 structure; exact source file text must be checked before real publication.',
      'Job and site details | Personnel, licences and competency | PPE, isolations and permits',
      'Task steps, hazards, initial risk, controls, residual risk and responsible person',
      'Emergency contacts | Sign-off | Document control',
      'Issuer, emergency wording and retention: [CONFIRM AGAINST APPROVED WORKSPACE SOURCE].',
    ].join('\n'),
  },
  {
    code: 'SMOKE_ALARM', title: 'Smoke Alarm Compliance Certificate', formCode: 'SMOKE-PUBLISH-TEST',
    content: [
      'DRAFT FOR CLIENT SOURCE REVIEW - NOT APPROVED FOR ISSUE',
      'Reference: client supplied smoke alarm certificate structure; exact source file text must be checked before real publication.',
      'Property details | Compliance status | Alarm schedule | Test results | Issued to/by',
      'Hardwired installation cross-reference: electrical CoTC reference field.',
      'Client template references AS 3786, installation expiry and limits of this certificate; confirm exact wording and legal applicability.',
      'Brand contact details conflict in source documents: [CONFIRM BEFORE APPROVAL].',
    ].join('\n'),
  },
] as const;

test('JSA and Smoke Alarm use normal draft-review-publish APIs on disposable D1 only', async t => {
  const db = createLocalD1Database() as LocalD1Database;
  t.after(() => db.getSqliteHandle().close());
  await initializePreOperationalDatabase(db);
  for (const name of ['0014_c1_null_safe_guards.sql', '0015_persistent_job_compliance.sql',
    '0016_compliance_visit_events.sql', '0017_operational_job_details.sql', '0037_protected_user_management.sql']) {
    await db.exec(migration(name));
  }
  await installG01TestAuthFixtures(db);
  await db.exec(readFileSync(path.join(root, 'proposals', '0035_synthetic_document_preview_receipts.proposed.sql'), 'utf8'));
  const firebase = await createFirebaseFixture();
  const worker = createWorker(createAuthenticationService(firebase.transport));
  const env = { DB: db, ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test',
    SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', PRIVATE_EVIDENCE: {
      async get() { return null; }, async put() { throw new Error('Preview storage is not used during catalog publication.'); },
      async delete() {},
    } };
  const staff = await firebase.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);
  const owner = await firebase.token(G01_TEST_AUTH.ownerAdmin.uid, G01_TEST_AUTH.ownerAdmin.email);
  const superAdmin = await firebase.token(G01_TEST_AUTH.superAdmin.uid, G01_TEST_AUTH.superAdmin.email);
  const req = (route: string, token: string, method = 'GET', body?: unknown, workspace = 'solarcell') =>
    worker.fetch(new Request(`http://cabms-test/api/v1/workspaces/${workspace}/${route}`, {
      method, headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), env);

  for (const workspace of ['solarcell', 'smart_home', 'cctv'] as const) for (const source of draftSources) {
    const reviewer = workspace === 'solarcell' ? staff : superAdmin;
    const approver = workspace === 'solarcell' ? owner : superAdmin;
    const scopedRequest = (route: string, method = 'GET', body?: unknown) => req(route, reviewer, method, body, workspace);
    const schema = { sections: [{ title: 'Signed source fields', fields: [
      { key: 'job_site', label: 'Job and site details', type: 'LONG_TEXT', required: true },
      { key: 'worker_licences', label: 'Personnel and licences', type: 'LONG_TEXT', required: true },
      { key: 'risk_controls', label: 'Task hazards and controls', type: 'REPEATABLE_TABLE', required: true,
        validation: { max_rows: 12, columns: [
          { key: 'task', label: 'Task / hazard', type: 'TEXT', required: true },
          { key: 'control', label: 'Control / outcome', type: 'LONG_TEXT', required: true },
        ] } },
      { key: 'signoff', label: 'Authorized sign-off', type: 'SIGNATURE', required: true },
    ] }] };
    const formResponse = await scopedRequest('form-definitions', 'POST', {
      title: `${source.title} synthetic publication fixture`, code: `${source.formCode}-${workspace}`,
      description: 'Synthetic API lifecycle fixture; not a client-approved production form.',
      category: source.code === 'JSA' ? 'Safety' : 'Smoke Alarm', brand_id: workspace, schema,
    });
    assert.equal(formResponse.status, 201);
    const form = await formResponse.json() as { id: string; revision_id: string };
    const formDetail = await (await scopedRequest(`form-definitions/${form.id}`)).json() as any;
    const updatedAt = formDetail.revisions[0].updated_at as string;
    assert.equal((await scopedRequest(`form-definitions/${form.id}/revisions/${form.revision_id}/review`, 'POST',
      { expected_updated_at: updatedAt })).status, 200);
    if (workspace === 'solarcell') assert.equal((await req(`form-definitions/${form.id}/revisions/${form.revision_id}/approve`, staff, 'POST')).status, 403);
    assert.equal((await req(`form-definitions/${form.id}/revisions/${form.revision_id}/approve`, approver, 'POST', undefined, workspace)).status, 200);

    const typeResponse = await scopedRequest('document-types', 'POST', { code: source.code, title: source.title });
    assert.equal(typeResponse.status, 201);
    const docType = await typeResponse.json() as { id: string };
    if (workspace === 'solarcell') {
      assert.equal((await req(`document-types/${docType.id}/publish`, staff, 'POST')).status, 403);
      assert.equal((await req(`document-types/${docType.id}/publish`, owner, 'POST')).status, 400);
    }
    assert.equal((await scopedRequest(`document-types/${docType.id}/review`, 'POST')).status, 200);
    assert.equal((await req(`document-types/${docType.id}/publish`, approver, 'POST', undefined, workspace)).status, 200);

    const templateResponse = await scopedRequest('templates', 'POST', {
      name: `${source.title} synthetic review draft`, templateType: 'COMPLIANCE_DISCLAIMER',
      content: source.content,
      description: 'Synthetic-only API publication fixture. Draft wording contains unresolved source and issuer checks.',
      output: { category: 'Compliance', brand_id: workspace, linked_form_revision_id: form.revision_id,
        document_type_id: docType.id, layout: {}, dynamic_fields: {} },
    });
    assert.equal(templateResponse.status, 201);
    const template = await templateResponse.json() as { id: string; revisionId: string };
    assert.equal((await scopedRequest(`templates/${template.id}/revisions/${template.revisionId}/review`, 'POST')).status, 200);
    assert.equal((await req(`templates/${template.id}/revisions/${template.revisionId}/approve`, approver, 'POST', undefined, workspace)).status, 200);

    const optionsResponse = await req('documents/previews/options', superAdmin, 'GET', undefined, workspace);
    assert.equal(optionsResponse.status, 200);
    const options = await optionsResponse.json() as { template_revisions: Array<{ document_type_code: string; linked_form_revision_id: string | null }> };
    assert.ok(options.template_revisions.some(item => item.document_type_code === source.code
      && item.linked_form_revision_id === form.revision_id), `${workspace} ${source.code} published output is paired with its published form revision`);
  }
  const receipts = await db.prepare('SELECT count(*) AS n FROM synthetic_document_preview_receipts').first<{ n: number }>();
  assert.equal(receipts?.n, 0, 'publication test does not create preview or delivery receipts');
});
