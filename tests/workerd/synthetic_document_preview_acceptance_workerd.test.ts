import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { test } from 'node:test';
import { PDFArray, PDFDocument, PDFRawStream, decodePDFRawStream } from 'pdf-lib';
import { loadVerifiedMigrations } from '../../backend/db/migrate.ts';
import type { D1Database } from '../../backend/db/d1.ts';
import type { Env } from '../../backend/types.ts';
import { createFirebaseFixture } from '../support/firebaseTokens.ts';
import { G01_TEST_AUTH, installG01TestAuthFixtures } from '../support/g01SyntheticFixtures.ts';

const { createTestHarness } = createRequire(import.meta.url)('wrangler');

async function decodedPdfPageStreams(bytes: Uint8Array): Promise<string[]> {
  const pdf = await PDFDocument.load(bytes);
  return pdf.getPages().map(page => {
    const contents = page.node.Contents();
    const streams = contents instanceof PDFArray
      ? contents.asArray().map(reference => pdf.context.lookup(reference))
      : contents ? [contents] : [];
    return streams.map(stream => stream instanceof PDFRawStream
      ? Buffer.from(decodePDFRawStream(stream).decode()).toString('latin1') : '').join('\n');
  });
}

test('disposable Worker/D1/R2 acceptance: publish business forms and seven policies, complete signed jobs, generate and download private synthetic PDFs', { timeout: 180000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cabms-document-acceptance-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const migrationsDir = join(dir, 'migrations'); mkdirSync(migrationsDir);
  for (const migration of loadVerifiedMigrations()) writeFileSync(join(migrationsDir, migration.name), migration.bytes);
  const fixture = await createFirebaseFixture();
  const workerName = `document-acceptance-${randomUUID()}`;
  const configPath = join(dir, 'wrangler.json');
  writeFileSync(configPath, JSON.stringify({
    name: workerName,
    main: resolve('tests/support/worker.ts'),
    compatibility_date: '2026-10-28',
    compatibility_flags: ['nodejs_compat'],
    d1_databases: [{ binding: 'DB', database_name: workerName, database_id: workerName, migrations_dir: migrationsDir }],
    r2_buckets: [{ binding: 'PRIVATE_EVIDENCE', bucket_name: 'cabms-private-evidence-test' }],
    vars: { ENVIRONMENT: 'test', SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED: 'true', FIREBASE_PROJECT_ID: 'cabms-test',
      TEST_PUBLIC_JWKS: JSON.stringify(fixture.jwks()), TEST_RUN_ID: randomUUID(), TEST_SETUP_SECRET: randomUUID() },
  }));
  const harness = createTestHarness({ workers: [{ configPath }] });
  try {
    await harness.listen();
    const worker = harness.getWorker(workerName);
    await worker.applyD1Migrations('DB');
    const env = await worker.getEnv() as Env;
    const db: D1Database = env.DB;
    await installG01TestAuthFixtures(db);
    const superToken = `Bearer ${await fixture.token(G01_TEST_AUTH.superAdmin.uid, G01_TEST_AUTH.superAdmin.email)}`;
    const officeToken = `Bearer ${await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email)}`;
    const call = async (workspace: string, path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}, token = superToken) => {
      const response = await worker.fetch(`http://localhost/api/v1/workspaces/${workspace}/${path}`, {
        method, headers: { Authorization: token, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text(); let json: any = null;
      try { json = text ? JSON.parse(text) : null; } catch { throw new Error(`Non-JSON response ${response.status} for ${method} ${workspace}/${path}`); }
      return { status: response.status, headers: response.headers, json, bytes: text };
    };
    const must = (response: {status:number;json:any}, expected: number, operation: string) => {
      assert.equal(response.status, expected, `${operation}: ${JSON.stringify(response.json)}`); return response.json;
    };
    const previewReceiptSchema = await db.prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='synthetic_document_preview_receipts'",
    ).first<{ sql: string }>();
    assert.ok(previewReceiptSchema, 'registered migrations initialize the synthetic preview receipt table');
    assert.match(previewReceiptSchema.sql, /GENERAL_JOB_RECORD_MINIMUM_5_YEARS/,
      'the registered 0041 schema is used by this Worker/D1 acceptance fixture');

    const workspaces = ['solarcell', 'smart_home', 'cctv'] as const;
    const requiredLegacyCodes: Record<string, string[]> = {
      'jt-solar-install': ['JSA', 'ELECTRICAL', 'TCA2'],
      'jt-inverter-rep': ['JSA', 'ELECTRICAL'],
      'jt-solar-service': [],
      'jt-automation-hub': ['JSA', 'ELECTRICAL', 'TCA1'],
      'jt-smoke-safety': ['JSA', 'SMOKE_ALARM'],
      'jt-cctv-enterprise': ['JSA', 'TCA1', 'TCA2'],
      'jt-intercom-access': ['JSA', 'TCA1'],
    };
    for (const workspace of workspaces) {
      const ready = must(await call(workspace, 'compliance-jobs?view=creation-options'), 200, `${workspace} initial legacy mapping readiness`);
      for (const [jobTypeId, expectedCodes] of Object.entries(requiredLegacyCodes)) {
        const applies = jobTypeId.startsWith('jt-solar-') ? workspace === 'solarcell'
          : jobTypeId.startsWith('jt-automation-') || jobTypeId.startsWith('jt-smoke-') ? workspace === 'smart_home'
            : jobTypeId.startsWith('jt-cctv-') || jobTypeId.startsWith('jt-intercom-') ? workspace === 'cctv' : false;
        if (!applies) continue;
        const row = ready.find((item: any) => item.id === jobTypeId);
        assert.ok(row, `${jobTypeId} is active in its workspace`);
        assert.deepEqual([...row.missing_mandatory_forms].sort(), [...expectedCodes].sort(), `${jobTypeId} fails closed until compatible published legacy forms are mapped`);
      }
      const draftCatalogCount = await db.prepare(`SELECT count(*) AS n FROM form_definitions WHERE workspace_id=? AND id LIKE 'seed-form-%' AND status='DRAFT'`).bind(workspace).first<number>('n');
      assert.equal(draftCatalogCount, 5, `${workspace} catalog placeholders are drafts and cannot satisfy required form mappings`);
    }
    const forms = new Map<string, { id:string; revision:string; code:string }>();
    for (const workspace of workspaces) {
      const wrongBrand = await call(workspace, 'form-definitions', 'POST', {
        title: 'Rejected cross-brand test form', code: `BAD-${workspace}`, description: 'Must not cross business scope.', category: 'Inspection',
        brand_id: workspaces[(workspaces.indexOf(workspace) + 1) % workspaces.length], schema: { sections: [{ title: 'Checks', fields: [{ key: 'result', label: 'Result', type: 'PASS_FAIL', required: true }] }] },
      });
      assert.equal(wrongBrand.status, 422, 'form creation must reject a brand/workspace mismatch');
      const code = `SYN-${workspace.toUpperCase()}`;
      const created = must(await call(workspace, 'form-definitions', 'POST', {
        title: `Synthetic ${workspace} Commissioning Checks`, code, description: `Disposable acceptance form for ${workspace}; no legal record.`, category: 'Inspection', brand_id: workspace,
        schema: { sections: [{ title: 'Commissioning measurements', description: 'Synthetic acceptance data only.', fields: [
          { key: 'inspection_result', label: 'Inspection result', type: 'PASS_FAIL', required: true, instructions: 'Select PASS only after the synthetic checks below.' },
          { key: 'measured_voltage', label: 'Measured voltage (V)', type: 'NUMBER', required: true, instructions: 'Enter the synthetic measured voltage.' },
          { key: 'inspection_date', label: 'Inspection date', type: 'DATE', required: true },
        ] }] },
      }), 201, `create ${workspace} form`);
      const detail = must(await call(workspace, `form-definitions/${created.id}`), 200, `read ${workspace} form`);
      const revision = detail.revisions.find((item: any) => item.id === created.revision_id);
      assert.equal(revision.status, 'DRAFT');
      assert.deepEqual(revision.sections[0].fields.map((field: any) => field.key), ['inspection_result', 'measured_voltage', 'inspection_date']);
      must(await call(workspace, `form-definitions/${created.id}/revisions/${created.revision_id}/review`, 'POST', { expected_updated_at: revision.updated_at }), 200, `submit ${workspace} form review`);
      must(await call(workspace, `form-definitions/${created.id}/revisions/${created.revision_id}/approve`, 'POST', {}), 200, `publish ${workspace} form`);
      const published = must(await call(workspace, `form-definitions?published=1`), 200, `list ${workspace} published forms`);
      assert.ok(published.some((form: any) => form.id === created.id && form.brand_id === workspace && form.published_revision_id === created.revision_id));
      forms.set(workspace, { id: created.id, revision: created.revision_id, code });
    }

    const legacyCodes: Record<string, string[]> = {
      solarcell: ['JSA', 'ELECTRICAL', 'TCA2'], smart_home: ['JSA', 'ELECTRICAL', 'TCA1', 'SMOKE_ALARM'], cctv: ['JSA', 'TCA1', 'TCA2'],
    };
    const legacyForms = new Map<string, { id:string; revision:string; code:string }>();
    for (const workspace of workspaces) for (const code of legacyCodes[workspace]) {
      const fields = code === 'JSA'
        ? Array.from({ length: 64 }, (_, index) => ({
          key: `custom_${String(index).padStart(2, '0')}`, label: `Custom field ${String(index).padStart(2, '0')}`,
          type: 'TEXT', required: true,
        }))
        : code === 'ELECTRICAL'
        ? [{ key: 'test_result', label: 'Electrical test result', type: 'PASS_FAIL', required: true }, { key: 'measured_voltage', label: 'Measured voltage (V)', type: 'NUMBER', required: true }]
        : code === 'SMOKE_ALARM'
          ? [{ key: 'alarm_test', label: 'Alarm test result', type: 'PASS_FAIL', required: true }, { key: 'inspection_date', label: 'Inspection date', type: 'DATE', required: true }]
          : [{ key: 'safety_check', label: `${code} safety check`, type: 'PASS_FAIL', required: true }, { key: 'inspection_date', label: 'Inspection date', type: 'DATE', required: true }];
      const created = must(await call(workspace, 'form-definitions', 'POST', {
        title: `Synthetic ${code} (${workspace})`, code, description: `Disposable ${code} acceptance form for ${workspace}.`, category: code === 'ELECTRICAL' ? 'Electrical' : 'Safety', brand_id: workspace,
        schema: { sections: [{ title: `${code} inspection`, fields }] },
      }), 201, `create legacy ${code} form for ${workspace}`);
      const detail = must(await call(workspace, `form-definitions/${created.id}`), 200, `read legacy ${code} form`);
      const revision = detail.revisions.find((item: any) => item.id === created.revision_id);
      if (code === 'JSA') assert.equal(revision.sections[0].fields.length, 64, `${workspace} JSA fixture publishes all 64 displayable fields`);
      must(await call(workspace, `form-definitions/${created.id}/revisions/${revision.id}/review`, 'POST', { expected_updated_at: revision.updated_at }), 200, `review legacy ${code} form`);
      must(await call(workspace, `form-definitions/${created.id}/revisions/${revision.id}/approve`, 'POST', {}), 200, `publish legacy ${code} form`);
      legacyForms.set(`${workspace}:${code}`, { id: created.id, revision: created.revision_id, code });
    }

    const jobTypeSpecs = [
      { workspace: 'solarcell', id: 'jt-solar-install', name: '10kW Commercial Solar PV System', legacy: ['JSA', 'ELECTRICAL', 'TCA2'] },
      { workspace: 'solarcell', id: 'jt-inverter-rep', name: 'Inverter Replacement & Grid Recommissioning', legacy: ['JSA', 'ELECTRICAL'] },
      { workspace: 'solarcell', id: 'jt-solar-service', name: 'Solar Panel Clean & Inspection', legacy: [] },
      { workspace: 'smart_home', id: 'jt-automation-hub', name: 'Smart Automation Hub & Wiring Integration', legacy: ['JSA', 'ELECTRICAL', 'TCA1'] },
      { workspace: 'smart_home', id: 'jt-smoke-safety', name: 'Interconnected Smoke Alarm Safety Cert', legacy: ['JSA', 'SMOKE_ALARM'] },
      { workspace: 'cctv', id: 'jt-cctv-enterprise', name: 'Commercial IP CCTV & NVR Deployment', legacy: ['JSA', 'TCA1', 'TCA2'] },
      { workspace: 'cctv', id: 'jt-intercom-access', name: 'Access Control & Video Intercom Setup', legacy: ['JSA', 'TCA1'] },
    ];
    const solarForm = legacyForms.get('solarcell:JSA')!;
    const foreignMapping = await call('cctv', 'job-types/jt-cctv-enterprise/policies', 'POST', { formRules: [{ form_revision_id: solarForm.revision, required: true }] });
    assert.equal(foreignMapping.status, 422, 'job policy must reject a form revision from another workspace/business');

    const jobsByWorkspace = new Map<string, Array<{ id:string; occurrence:string; revision:string; signoffs:number; templateRevision?:string }>>();
    const publishedTypes: Array<{ workspace:string; id:string; policyId:string; name:string; revision:string; legacy:string[] }> = [];
    const customerIds = new Map<string, string>();
    for (const workspace of workspaces) {
      const customer = must(await call(workspace, 'customers', 'POST', {
        name: `Synthetic Preview Customer ${workspace}`, email: `preview-${workspace}@example.invalid`, phone: `0400${String(workspaces.indexOf(workspace)).padStart(6, '0')}`,
        billing_address: `Synthetic ${workspace} address`, brand_affiliations: [workspace], simulated_outcome: 'SUCCESS',
      }, { 'Idempotency-Key': `synthetic-customer-${workspace}-${randomUUID()}` }), 201, `create synthetic billing customer ${workspace}`);
      customerIds.set(workspace, customer.customer.id);
    }
    for (const [index, spec] of jobTypeSpecs.entries()) {
      const workspace = spec.workspace;
      const policyInput: any = {};
      if (spec.id === 'jt-solar-service') {
        policyInput.isDirectToInvoice = false;
        policyInput.formRules = [{ form_revision_id: solarForm.revision, required: true }];
      }
      const created = must(await call(workspace, `job-types/${spec.id}/policies`, 'POST', policyInput), 201, `create successor policy ${spec.id}`);
      assert.ok(created.id && created.version, `successor policy created for ${spec.id}`);
      must(await call(workspace, `job-types/${spec.id}/policies/${created.id}/review`, 'POST', {}), 200, `review ${spec.id} policy`);
      must(await call(workspace, `job-types/${spec.id}/policies/${created.id}/approve`, 'POST', {}), 200, `publish ${spec.id} policy`);
      const details = must(await call(workspace, `job-types/${spec.id}`), 200, `read ${spec.id} policy`);
      const publishedPolicy = details.policies.find((policy: any) => policy.id === created.id && policy.status === 'PUBLISHED');
      assert.ok(publishedPolicy, `${spec.id} current policy is published`);
      publishedTypes.push({ workspace, id: spec.id, policyId: created.id, name: spec.name, revision: spec.id === 'jt-solar-service' ? solarForm.revision : legacyForms.get(`${workspace}:${spec.legacy[0]}`)!.revision, legacy: spec.legacy });

      const choices = must(await call(workspace, 'compliance-jobs?view=creation-options'), 200, `list ${spec.id} creation options`);
      const choice = choices.find((item: any) => item.id === spec.id);
      assert.ok(choice); assert.deepEqual(choice.missing_mandatory_forms, [], `${spec.id} has no missing mandatory legacy form mappings`);
      const job = must(await call(workspace, 'compliance-jobs', 'POST', { job_type_id: spec.id, expected_policy_id: created.id, title: `${spec.name} Job`, customer_name: `Synthetic Customer ${index}`, site_address: `Fixture Site ${index}`, billing_customer_id: customerIds.get(workspace) }, { 'Idempotency-Key': `acceptance-create-${index}-${randomUUID()}` }), 201, `create ${spec.id} job`);
      const detail = must(await call(workspace, `compliance-jobs/${job.job_id}`), 200, `read ${spec.id} job`);
      assert.equal(detail.job.workspace_id, workspace); assert.equal(detail.job.job_type_id, spec.id);
      const expectedRevisions = spec.id === 'jt-solar-service' ? [solarForm.revision] : spec.legacy.map(code => legacyForms.get(`${workspace}:${code}`)!.revision);
      assert.equal(detail.requirements.length, expectedRevisions.length); assert.deepEqual(detail.requirements.map((item: any) => item.revision_id).sort(), [...expectedRevisions].sort());
      for (const req of detail.requirements) {
        const form = spec.id === 'jt-solar-service' ? solarForm : [...legacyForms.values()].find(item => item.revision === req.revision_id)!;
        if (form.code === 'JSA') assert.equal(req.fields.length, 64, `${workspace} job pins all 64 JSA fields`);
        must(await call(workspace, `form-definitions/${form.id}/revisions/${form.revision}/signer-grants`, 'POST', { user_id: G01_TEST_AUTH.superAdmin.userId }), 201, `grant signer for ${spec.id}`);
        const answersByKey: Record<string, unknown> = {};
        for (const field of req.fields) {
          if (field.type === 'PASS_FAIL') answersByKey[field.key] = 'PASS';
          else if (field.type === 'NUMBER') answersByKey[field.key] = 230;
          else if (field.type === 'DATE') answersByKey[field.key] = '2026-12-14';
          else if (field.type === 'TEXT') answersByKey[field.key] = `Synthetic ${field.label}`;
        }
        const saved = must(await call(workspace, `compliance-jobs/${job.job_id}`, 'PATCH', {
          occurrence_key: req.occurrence_key, expected_answer_version: 0, answers: answersByKey,
        }, { 'Idempotency-Key': `acceptance-answer-${index}-${randomUUID()}`, 'If-Match': `\"${detail.job.version}\"` }), 200, `save ${spec.id} answers for ${req.occurrence_key}`);
        assert.equal(saved.answer_version, 1);
        const beforeSign = must(await call(workspace, `compliance-jobs/${job.job_id}`), 200, `read ${spec.id} before sign`);
        must(await call(workspace, `compliance-jobs/${job.job_id}/forms/${encodeURIComponent(req.occurrence_key)}/sign`, 'POST', {
          expected_job_version: beforeSign.job.version, answer_version: 1, intent_version: 'cabms-form-attestation-v1', evidence_by_field: {},
        }, { 'Idempotency-Key': `acceptance-sign-${index}-${randomUUID()}` }), 200, `authorized sign ${spec.id} ${req.occurrence_key}`);
      }
      const signedDetail = must(await call(workspace, `compliance-jobs/${job.job_id}`), 200, `read signed ${spec.id}`);
      assert.equal(signedDetail.requirements.filter((item: any) => typeof item.signed_digest === 'string' && item.signed_digest.length === 64).length, detail.requirements.length);
      const completed = must(await call(workspace, `compliance-jobs/${job.job_id}/complete`, 'POST', { expected_job_version: signedDetail.job.version }, { 'Idempotency-Key': `acceptance-complete-${index}-${randomUUID()}` }), 200, `complete ${spec.id}`);
      assert.equal(completed.status, 'COMPLETED');
      const jsaRevision = legacyForms.get(`${workspace}:JSA`)!.revision;
      const jsaRequirement = detail.requirements.find((item: any) => item.revision_id === jsaRevision);
      assert.ok(jsaRequirement, `${spec.id} has a pinned JSA occurrence for the synthetic JSA output`);
      const entries = jobsByWorkspace.get(workspace) ?? [];
      entries.push({ id: job.job_id, occurrence: jsaRequirement.occurrence_key, revision: jsaRequirement.revision_id, signoffs: detail.requirements.length }); jobsByWorkspace.set(workspace, entries);
    }

    for (const workspace of workspaces) {
      const typeRows = must(await call(workspace, 'job-types'), 200, `list ${workspace} job types`);
      const expectedTypes = publishedTypes.filter(type => type.workspace === workspace);
      for (const expected of expectedTypes) assert.ok(typeRows.some((row: any) => row.id === expected.id));
      const mappings = await db.prepare(`SELECT t.id AS job_type_id,t.workspace_id,t.brand_id,cr.form_revision_id
        FROM job_types t JOIN job_type_compliance_policies p ON p.id=t.current_policy_version_id
        JOIN policy_catalog_form_rules cr ON cr.policy_version_id=p.id AND cr.workspace_id=t.workspace_id
        JOIN form_revisions r ON r.id=cr.form_revision_id AND r.workspace_id=cr.workspace_id
        JOIN form_definitions f ON f.id=r.form_definition_id AND f.workspace_id=r.workspace_id
        WHERE t.workspace_id=? AND t.id IN (${expectedTypes.map(()=>'?' ).join(',')}) AND p.status='PUBLISHED' AND cr.required=1
          AND f.status='ACTIVE' AND f.published_revision_id=r.id AND f.brand_id=t.brand_id`).bind(workspace,...expectedTypes.map(type=>type.id)).all<{job_type_id:string;workspace_id:string;brand_id:string;form_revision_id:string}>();
      assert.equal(mappings.results.length, workspace === 'solarcell' ? 1 : 0);
      for (const row of mappings.results) { assert.equal(row.workspace_id, workspace); assert.equal(row.brand_id, workspace); assert.equal(row.form_revision_id, solarForm.revision); }
      const legacyMappingCount = await db.prepare(`SELECT count(*) AS n FROM compliance_legacy_mappings m JOIN job_type_required_forms l ON l.id=m.legacy_rule_id JOIN job_type_compliance_policies p ON p.id=l.policy_version_id JOIN job_types t ON t.id=p.job_type_id WHERE t.workspace_id=? AND t.id IN (${expectedTypes.map(()=>'?' ).join(',')})`).bind(workspace,...expectedTypes.map(type=>type.id)).first<number>('n');
      assert.equal(legacyMappingCount, expectedTypes.reduce((sum,type)=>sum+type.legacy.length,0), `${workspace} maps every required legacy rule`);
      for (const type of expectedTypes) {
        const typeMappingCount = await db.prepare(`SELECT count(*) AS n FROM compliance_legacy_mappings m
          JOIN job_type_required_forms l ON l.id=m.legacy_rule_id JOIN job_type_compliance_policies p ON p.id=l.policy_version_id
          WHERE p.job_type_id=? AND p.id=(SELECT current_policy_version_id FROM job_types WHERE id=?)`)
          .bind(type.id,type.id).first<number>('n');
        assert.equal(typeMappingCount,type.legacy.length,`${type.id} has a published compatible form for each of its existing required codes`);
        const jobChoices = must(await call(workspace, 'compliance-jobs?view=creation-options'), 200, `${type.id} readiness`);
        assert.deepEqual(jobChoices.find((item: any)=>item.id===type.id)?.missing_mandatory_forms, []);
      }
      assert.equal((jobsByWorkspace.get(workspace) ?? []).length, expectedTypes.length);
    }

    const templates = new Map<string, string>();
    for (const type of publishedTypes) {
      const workspace = type.workspace;
      const job = jobsByWorkspace.get(workspace)?.[publishedTypes.filter(item => item.workspace === workspace).indexOf(type)];
      const formRevision = job?.revision ?? type.revision;
      assert.ok(formRevision, `${type.id} has a completed occurrence revision for the preview template`);
      const isJsaReference = ['jt-solar-install', 'jt-automation-hub', 'jt-cctv-enterprise'].includes(type.id);
      // The existing migration-backed receipt trigger classifies preview document types as JSA;
      // JSA-001 remains a source/form code and is covered by the renderer normalization test.
      const documentCode = isJsaReference ? 'JSA' : `SYN-${type.id.toUpperCase()}`;
      const docType = must(await call(workspace, 'document-types', 'POST', { code: documentCode, title: `Synthetic ${type.name} Output` }), 201, `create ${type.id} document type`);
      must(await call(workspace, `document-types/${docType.id}/review`, 'POST', {}), 200, `review ${type.id} document type`);
      must(await call(workspace, `document-types/${docType.id}/publish`, 'POST', {}), 200, `publish ${type.id} document type`);
      const output = { category: 'Compliance', brand_id: workspace, document_type_id: docType.id,
        linked_form_revision_id: formRevision, layout: { paper: 'A4', orientation: 'portrait' }, dynamic_fields: {} };
      const template = must(await call(workspace, 'templates', 'POST', { name: `Synthetic ${type.name} Output`, templateType: 'COMPLIANCE_DISCLAIMER',
        content: `SYNTHETIC ACCEPTANCE OUTPUT FOR ${type.id}. NOT FOR ISSUE OR CUSTOMER DELIVERY.`, output }), 201, `create ${type.id} template`);
      const detail = must(await call(workspace, `templates/${template.id}`), 200, `read ${workspace} template`);
      const revision = detail.revisions.find((item: any) => item.id === template.revision_id) ?? detail.revisions[0];
      assert.equal(revision.status, 'DRAFT');
      assert.equal(revision.output.document_type_id, docType.id);
      assert.equal(revision.output.linked_form_revision_id, formRevision);
      must(await call(workspace, `templates/${template.id}/revisions/${revision.id}/review`, 'POST', {}), 200, `review ${type.id} template`);
      must(await call(workspace, `templates/${template.id}/revisions/${revision.id}/approve`, 'POST', {}), 200, `publish ${type.id} template`);
      templates.set(type.id, revision.id);
    }

    // Join the manual-job draft/save/resume path to the same revision-authorized
    // sign -> private persisted PDF -> authenticated download acceptance path.
    // This uses only synthetic fixtures and the published solar-service form/template.
    const manualRevision = solarForm.revision;
    const baselineVersion = await db.prepare(`SELECT coalesce(max(version),0) AS n FROM compliance_manual_requirement_baselines
      WHERE workspace_id='solarcell' AND brand_id='solarcell' AND context_key='GENERAL'`).first<number>('n');
    must(await call('solarcell', 'compliance-jobs?operation=SET_BASELINE', 'POST', {
      brand_id: 'solarcell', context_key: 'GENERAL', revision_ids: [manualRevision],
      approval_reference: 'SYNTHETIC-ACCEPTANCE', reason: 'Synthetic manual PDF journey baseline',
    }, { 'Idempotency-Key': `manual-pdf-baseline-${randomUUID()}`, 'If-Match': `"${baselineVersion}"` }), 200, 'configure synthetic manual baseline');
    const manualDraft = must(await call('solarcell', 'compliance-jobs', 'POST', {
      workflow_kind: 'MANUAL', brand_id: 'solarcell', customer_id: customerIds.get('solarcell'),
      title: 'Synthetic manual PDF journey', site_address: '1 Synthetic Manual Road',
    }, { 'Idempotency-Key': `manual-pdf-create-${randomUUID()}` }), 201, 'create manual draft');
    const manualJobId = manualDraft.job_id;
    const manualPath = `compliance-jobs/${manualJobId}`;
    must(await call('solarcell', `${manualPath}?operation=OPEN`, 'POST', {},
      { 'Idempotency-Key': `manual-pdf-open-${randomUUID()}`, 'If-Match': '"1"' }), 200, 'open manual draft');
    const declarationsPath = `${manualPath}?view=manual-declarations`;
    const emptyDeclarations = must(await call('solarcell', declarationsPath), 200, 'read empty declarations through Worker route');
    assert.deepEqual(emptyDeclarations.declarations, []);
    const declarationInput = { id: 'manual-third-party-demo', third_party_name: 'Synthetic third-party technician',
      organization: 'Synthetic demo contractor', declaration: 'Synthetic manual declaration for disposable acceptance.' };
    const addedDeclaration = must(await call('solarcell', declarationsPath, 'POST', declarationInput),
      201, 'create manual declaration through Worker/D1 route');
    assert.equal(addedDeclaration.version, 1);
    const declarationHistory = must(await call('solarcell', declarationsPath), 200, 'read persisted declaration history through Worker route');
    assert.equal(declarationHistory.declarations.length, 1);
    assert.equal(declarationHistory.declarations[0].third_party_name, declarationInput.third_party_name);
    const revisedDeclaration = must(await call('solarcell', declarationsPath, 'PUT',
      { ...declarationInput, declaration: 'Synthetic revised declaration for disposable acceptance.' },
      { 'If-Match': '"1"' }), 200, 'revise declaration through Worker/D1 route');
    assert.equal(revisedDeclaration.version, 2);
    const revisedHistory = must(await call('solarcell', declarationsPath), 200, 'verify append-only declaration revisions through Worker route');
    assert.deepEqual(revisedHistory.declarations.map((item: any) => item.version), [1, 2]);
    const resumedManual = must(await call('solarcell', manualPath), 200, 'resume manual job after save');
    const manualRequirement = resumedManual.requirements.find((row: any) => row.revision_id === manualRevision);
    assert.ok(manualRequirement, 'resumed manual job retains its pinned form revision');
    const manualAnswers: Record<string, unknown> = {};
    for (const field of manualRequirement.fields) {
      if (field.type === 'PASS_FAIL') manualAnswers[field.key] = 'PASS';
      else if (field.type === 'NUMBER') manualAnswers[field.key] = 230;
      else if (field.type === 'DATE') manualAnswers[field.key] = '2026-12-14';
      else if (field.type === 'TEXT') manualAnswers[field.key] = `Synthetic manual ${field.label}`;
    }
    const savedManual = must(await call('solarcell', manualPath, 'PATCH', {
      occurrence_key: manualRequirement.occurrence_key, expected_answer_version: 0, answers: manualAnswers,
    }, { 'Idempotency-Key': `manual-pdf-save-${randomUUID()}`, 'If-Match': `"${resumedManual.job.version}"` }), 200, 'save manual form answers');
    assert.equal(savedManual.answer_version, 1);
    const beforeGrantManual = must(await call('solarcell', manualPath), 200, 'resume saved manual answers before grant');
    const deniedManualSign = await call('solarcell', `${manualPath}/forms/${encodeURIComponent(manualRequirement.occurrence_key)}/sign`, 'POST', {
      expected_job_version: beforeGrantManual.job.version, answer_version: 1,
      intent_version: 'cabms-form-attestation-v1', evidence_by_field: {},
    }, { 'Idempotency-Key': `manual-pdf-denied-sign-${randomUUID()}` }, officeToken);
    assert.equal(deniedManualSign.status, 403, `signing before the exact revision grant is denied: ${JSON.stringify(deniedManualSign.json)}`);
    await must(await call('solarcell', `form-definitions/${solarForm.id}/revisions/${manualRevision}/signer-grants`, 'POST',
      { user_id: G01_TEST_AUTH.superAdmin.userId }), 201, 'authorize signer for exact manual form revision');
    const beforeManualSign = must(await call('solarcell', manualPath), 200, 'resume saved manual answers after grant');
    const manualSigned = await call('solarcell', `${manualPath}/forms/${encodeURIComponent(manualRequirement.occurrence_key)}/sign`, 'POST', {
      expected_job_version: beforeManualSign.job.version, answer_version: 1,
      intent_version: 'cabms-form-attestation-v1', evidence_by_field: {},
    }, { 'Idempotency-Key': `manual-pdf-sign-${randomUUID()}` });
    assert.equal(manualSigned.status, 200, `sign authorized manual revision: ${JSON.stringify(manualSigned.json)}`);
    const signedManualDetail = must(await call('solarcell', manualPath), 200, 'read signed manual job');
    const manualSignoff = await db.prepare(`SELECT snapshot_json FROM compliance_signoffs
      WHERE workspace_id='solarcell' AND job_id=? AND occurrence_key=? AND answer_version=1`)
      .bind(manualJobId, manualRequirement.occurrence_key).first<{ snapshot_json: string }>();
    assert.ok(manualSignoff, 'manual signoff snapshot is persisted in D1');
    const persistedManualAnswers = JSON.parse(manualSignoff.snapshot_json).answers as Record<string, unknown>;
    assert.deepEqual(persistedManualAnswers, manualAnswers,
      'persisted signed manual snapshot contains the exact saved answers');
    must(await call('solarcell', `${manualPath}/complete`, 'POST', { expected_job_version: signedManualDetail.job.version },
      { 'Idempotency-Key': `manual-pdf-complete-${randomUUID()}` }), 200, 'complete signed manual job');
    const manualPreview = must(await call('solarcell', 'documents/previews', 'POST', {
      job_id: manualJobId, occurrence_key: manualRequirement.occurrence_key, answer_version: 1,
      template_revision_id: templates.get('jt-solar-service'), idempotency_key: `manual-private-preview-${randomUUID()}`,
    }), 201, 'persist manual signed synthetic PDF');
    assert.equal(manualPreview.status, 'PREVIEW_ONLY');
    assert.equal('storage_key' in manualPreview, false);
    const manualReceipt = await db.prepare(`SELECT private_object_key,content_sha256,byte_length,state FROM synthetic_document_preview_receipts
      WHERE workspace_id='solarcell' AND preview_id=?`).bind(manualPreview.receipt_id)
      .first<{private_object_key:string;content_sha256:string;byte_length:number;state:string}>();
    assert.ok(manualReceipt); assert.equal(manualReceipt.state, 'READY_FOR_TEST_DELIVERY');
    const manualObject = await env.PRIVATE_EVIDENCE!.get(manualReceipt.private_object_key);
    assert.ok(manualObject, 'manual PDF is persisted in private R2 storage');
    const manualBytes = new Uint8Array(await manualObject.arrayBuffer());
    assert.equal(createHash('sha256').update(manualBytes).digest('hex'), manualReceipt.content_sha256);
    const manualDownload = await worker.fetch(`http://localhost${manualPreview.content_path}`, { headers: { Authorization: superToken } });
    assert.equal(manualDownload.status, 200);
    assert.equal(manualDownload.headers.get('Content-Type'), 'application/pdf');
    assert.deepEqual(new Uint8Array(await manualDownload.arrayBuffer()), manualBytes,
      'manual-job download returns the exact private persisted demo PDF bytes');
    const manualPdfPages = await decodedPdfPageStreams(manualBytes);
    const manualWatermark = Buffer.from('DRAFT - SYNTHETIC DATA - NOT FOR ISSUE', 'ascii').toString('hex').toUpperCase();
    assert.ok(manualPdfPages.length > 0, 'manual PDF has actual pages');
    assert.ok(manualPdfPages.every(pageText => pageText.includes(manualWatermark)),
      'every actual downloaded manual PDF page contains its NOT FOR ISSUE watermark');

    const receipts: Array<{workspace:string;receiptId:string;sha:string;length:number;filename:string}> = [];
    for (const workspace of workspaces) {
      const options = must(await call(workspace, 'documents/previews/options'), 200, `list ${workspace} preview options`);
      assert.equal(options.status, 'SYNTHETIC_PREVIEW_MODE');
      const workspaceTypes = publishedTypes.filter(type => type.workspace === workspace);
      assert.equal(options.template_revisions.length, workspaceTypes.length);
      const workspaceJobs = jobsByWorkspace.get(workspace)!;
      assert.equal(options.completed_signoffs.length, workspaceJobs.reduce((sum, job) => sum + job.signoffs, 0) + (workspace === 'solarcell' ? 1 : 0), `${workspace} presents every completed signed form occurrence, including the joined manual job`);
      for (const [index, type] of workspaceTypes.entries()) {
        const job = workspaceJobs[index];
        assert.ok(job, `${type.id} has a completed synthetic job`);
        assert.ok(options.completed_signoffs.some((signoff: any) => signoff.job_id === job.id && signoff.occurrence_key === job.occurrence && signoff.answer_version === 1));
        const preview = must(await call(workspace, 'documents/previews', 'POST', { job_id: job.id, occurrence_key: job.occurrence, answer_version: 1,
          template_revision_id: templates.get(type.id), idempotency_key: `private-preview-${type.id}-${randomUUID()}` }), 201, `generate ${type.id} PDF preview`);
        assert.equal(preview.status, 'PREVIEW_ONLY'); assert.equal(preview.issuer_label, 'SYNTHETIC TEST ISSUER (NO LEGAL ENTITY)');
        assert.equal('storage_key' in preview, false); assert.equal(preview.preview_state, 'READY_FOR_TEST_DELIVERY');
        assert.match(preview.content_sha256, /^[0-9a-f]{64}$/); assert.ok(preview.byte_length > 500);
        const receipt = await db.prepare(`SELECT private_object_key,content_sha256,byte_length,state FROM synthetic_document_preview_receipts WHERE workspace_id=? AND preview_id=?`).bind(workspace,preview.receipt_id).first<{private_object_key:string;content_sha256:string;byte_length:number;state:string}>();
        assert.ok(receipt); assert.equal(receipt.state, 'READY_FOR_TEST_DELIVERY');
        const object = await env.PRIVATE_EVIDENCE!.get(receipt.private_object_key); assert.ok(object);
        const storedBytes = new Uint8Array(await object.arrayBuffer());
        assert.equal(storedBytes.length, receipt.byte_length);
        assert.equal(createHash('sha256').update(storedBytes).digest('hex'), receipt.content_sha256);
        assert.equal(new TextDecoder().decode(storedBytes.subarray(0, 8)), '%PDF-1.7');
        const download = await worker.fetch(`http://localhost${preview.content_path}`, { headers: { Authorization: superToken } });
        assert.equal(download.status, 200); assert.equal(download.headers.get('Content-Type'), 'application/pdf');
        assert.equal(download.headers.get('X-Preview-Status'), 'PREVIEW_ONLY'); assert.equal(download.headers.get('X-Preview-SHA256'), receipt.content_sha256);
        assert.match(download.headers.get('Content-Disposition') ?? '', /filename=\"synthetic-preview\.pdf\"/);
        const downloaded = new Uint8Array(await download.arrayBuffer());
        assert.deepEqual(downloaded, storedBytes, 'authenticated download returns the same private R2 bytes verified from storage');
        if (type.id === 'jt-solar-install' || type.id === 'jt-automation-hub' || type.id === 'jt-cctv-enterprise') {
          const signoffRow = await db.prepare(`SELECT snapshot_json FROM compliance_signoffs WHERE workspace_id=? AND job_id=? AND occurrence_key=? AND answer_version=1`)
            .bind(workspace, job.id, job.occurrence).first<{ snapshot_json: string }>();
          assert.ok(signoffRow);
          const signedAnswers = JSON.parse(signoffRow.snapshot_json).answers as Record<string, unknown>;
          assert.equal(Object.keys(signedAnswers).length, 64,
            'D1 signed snapshot contains all custom answer fields before PDF render');
          for (let fieldIndex = 0; fieldIndex < 64; fieldIndex++) {
            const expectedValue = `Synthetic Custom field ${String(fieldIndex).padStart(2, '0')}`;
            assert.ok(Object.values(signedAnswers).includes(expectedValue), `D1 signed snapshot contains ${expectedValue}`);
          }
          const pdfPages = await decodedPdfPageStreams(downloaded);
          const pdfText = pdfPages.join('\n');
          for (const heading of [
            '1. Job and site details', '2. Personnel and competency', '3. Risk assessment matrix',
            '4. Task, hazards and controls', '5. PPE and equipment', '6. Isolation, permits and high-risk work',
            '7. Emergency preparedness', '8. Worker declarations', '9. Document control',
          ]) assert.ok(pdfText.includes(Buffer.from(heading, 'ascii').toString('hex').toUpperCase()), `synthetic JSA PDF renders ${heading}`);
          const watermark = Buffer.from('DRAFT - SYNTHETIC DATA - NOT FOR ISSUE', 'ascii').toString('hex').toUpperCase();
          assert.ok(pdfPages.length > 1, 'the JSA demo PDF spans multiple actual PDF pages');
          assert.ok(pdfPages.every(pageText => pageText.includes(watermark)), 'every actual JSA PDF page contains its NOT FOR ISSUE watermark');
          for (let fieldIndex = 0; fieldIndex < 64; fieldIndex++) {
            const suffix = String(fieldIndex).padStart(2, '0');
            const fieldLabel = Buffer.from(`Custom field ${suffix}`, 'ascii').toString('hex').toUpperCase();
            const fieldValue = Buffer.from(`Synthetic Custom field ${suffix}`, 'ascii').toString('hex').toUpperCase();
            assert.equal(pdfText.split(fieldLabel).length - 1, 2,
              `migration-backed JSA field ${suffix} appears once as a label and once inside its single generated answer`);
            assert.equal(pdfText.split(fieldValue).length - 1, 1, `migration-backed JSA answer ${suffix} appears once`);
          }
        }
        if (workspace !== 'solarcell') {
          const foreign = await call(workspace, `documents/previews/${preview.receipt_id}/content`, 'GET', undefined, {}, officeToken);
          assert.equal(foreign.status, 403, 'receipt content is isolated from a different workspace member');
        }
        receipts.push({ workspace, receiptId: preview.receipt_id, sha: receipt.content_sha256, length: receipt.byte_length, filename: download.headers.get('Content-Disposition') ?? '' });
      }
    }
    assert.equal(receipts.length, 7);
    assert.equal((await db.prepare('SELECT count(*) AS n FROM synthetic_document_preview_receipts WHERE state=\'READY_FOR_TEST_DELIVERY\'').first<number>('n')), 8);
    assert.equal((await db.prepare('SELECT count(*) AS n FROM compliance_jobs WHERE status=\'COMPLETED\'').first<number>('n')), 8);
    assert.equal((await db.prepare('SELECT count(*) AS n FROM compliance_signoffs WHERE length(digest)=64').first<number>('n')), 17);
  } finally {
    await harness.close();
  }
});
