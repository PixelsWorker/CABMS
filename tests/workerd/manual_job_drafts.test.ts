import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadVerifiedMigrations } from '../../backend/db/migrate.ts';
import type { D1Database } from '../../backend/db/d1.ts';
import { G01_TEST_AUTH, installG01TestAuthFixtures } from '../support/g01SyntheticFixtures.ts';
import { createFirebaseFixture } from '../support/firebaseTokens.ts';

import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { CabmsProvider } from '../../src/context/CabmsContext.tsx';
import { SessionContext, type Session } from '../../src/context/G01Session.tsx';
import { ManualWorkflowView } from '../../src/views/ManualWorkflowView.tsx';
import { ScheduleView } from '../../src/views/ScheduleView.tsx';
import { resetApiBase, setApiBase } from '../../src/services/g01Client.ts';
import { waitForReact } from '../support/waitForReact.ts';

const { createTestHarness } = createRequire(import.meta.url)('wrangler');
const manualMigrationName = '0043_manual_job_workflow.sql';
const migrations = loadVerifiedMigrations();
const manualMigrationIndex = migrations.findIndex(({name}) => name === manualMigrationName);
assert.ok(manualMigrationIndex >= 0, `${manualMigrationName} must be registered`);


test('manual jobs preserve typed behavior, seal pinned baselines, require exact mandatory items, and capture configuration atomically on disposable Worker/D1',
  { timeout: 120_000 }, async t => {
    const directory = mkdtempSync(path.join(tmpdir(), 'cabms-manual-job-d1-'));
    const migrationsDir = path.join(directory, 'migrations');
    mkdirSync(migrationsDir);
    for (const { name, bytes } of migrations.slice(0, manualMigrationIndex))
      writeFileSync(path.join(migrationsDir, name), bytes);
    const runId = randomUUID(), workerName = `cabms-manual-job-${runId}`;
    const identity = await createFirebaseFixture();
    const configPath = path.join(directory, 'wrangler.json');
    writeFileSync(configPath, JSON.stringify({
      name: workerName, main: path.resolve('tests/support/worker.ts'), compatibility_date: '2026-10-28',
      compatibility_flags: ['nodejs_compat'],
      d1_databases: [{ binding: 'DB', database_name: workerName, database_id: runId, migrations_dir: migrationsDir }],
      vars: { ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test', TEST_PUBLIC_JWKS: JSON.stringify(identity.jwks()),
        TEST_RUN_ID: runId, TEST_SETUP_SECRET: randomUUID() },
    }));
    const harness = createTestHarness({ workers: [{ configPath }] });
    t.after(async () => {
      await harness.close();
      const resolved = realpathSync(directory);
      assert.equal(path.dirname(resolved), realpathSync(tmpdir()));
      assert.match(path.basename(resolved), /^cabms-manual-job-d1-/);
      rmSync(resolved, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    });
    await harness.listen();
    const worker = harness.getWorker(workerName);
    await worker.applyD1Migrations('DB');
    const db = (await worker.getEnv()).DB as D1Database;
    assert.equal(await db.prepare('PRAGMA recursive_triggers').first<number>('recursive_triggers'),0,
      'disposable D1 uses SQLite REPLACE semantics with recursive delete triggers disabled');
    await installG01TestAuthFixtures(db);
    const owner = `Bearer ${await identity.token(G01_TEST_AUTH.ownerAdmin.uid, G01_TEST_AUTH.ownerAdmin.email)}`;
    const superAdmin = `Bearer ${await identity.token(G01_TEST_AUTH.superAdmin.uid, G01_TEST_AUTH.superAdmin.email)}`;
    const officeStaff = `Bearer ${await identity.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email)}`;
    const base = 'http://localhost/api/v1/workspaces/solarcell/compliance-jobs';
    const customerId = `manual-customer-${runId}`, now = new Date().toISOString();
    await db.batch([
      db.prepare(`INSERT INTO customers(id,workspace_id,myob_customer_id,name,contact_person,email,billing_address,sync_status,created_at,updated_at)
        VALUES(?,'solarcell',?,'Synthetic manual customer','Synthetic manual customer','manual@example.invalid','','SYNCED',?,?)`)
        .bind(customerId, `SYNTHETIC-${customerId}`, now, now),
      db.prepare(`INSERT INTO customer_brand_affiliations(customer_id,workspace_id,brand_id,created_at)
        VALUES(?,'solarcell','solarcell',?)`).bind(customerId, now),
    ]);
    const post = (url: string, auth: string, body: unknown, key = randomUUID(), headers: Record<string, string> = {}): Promise<Response> =>
      worker.fetch(url, { method: 'POST', headers: { Authorization: auth, 'Content-Type': 'application/json', 'Idempotency-Key': key, ...headers }, body: JSON.stringify(body) });

    const typed = await post(base, owner, { job_type_id: 'jt-solar-service', expected_policy_id: 'pol-solar-service-v1',
      title: 'Synthetic typed regression', billing_customer_id: customerId, site_address: '1 Synthetic Road' });
    assert.equal(typed.status, 201, await typed.clone().text());
    const typedId = (await typed.json() as { job_id: string }).job_id;
    const timestampMs=Date.now(),nowIso=new Date(timestampMs).toISOString(),fixturePrefix=`preserve-${runId}`;
    // Seed synthetic rows spanning every direct compliance_jobs child table.
    // Temporarily remove DB triggers only while assembling this intentionally
    // cross-linked preservation fixture; restore the exact definitions before
    // applying 0043. SQLite FK and CHECK constraints remain enabled throughout.
    const savedTriggers=(await db.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' AND sql IS NOT NULL ORDER BY name").all<{name:string;sql:string}>()).results;
    for(const trigger of savedTriggers)await db.prepare(`DROP TRIGGER "${trigger.name.replaceAll('"','""')}"`).run();
    const formId=`${fixturePrefix}-form`,formRevisionId=`${fixturePrefix}-form-revision`;
    await db.prepare(`INSERT INTO form_definitions(id,workspace_id,brand_id,code,title,created_at,updated_at,created_by)
      VALUES(?, 'solarcell','solarcell',?,'Synthetic preservation form',?,?,?)`).bind(formId,fixturePrefix,nowIso,nowIso,G01_TEST_AUTH.ownerAdmin.userId).run();
    await db.prepare(`INSERT INTO form_revisions(id,workspace_id,form_definition_id,version,status,created_at,updated_at,created_by)
      VALUES(?,'solarcell',?,'v1','DRAFT',?,?,?)`).bind(formRevisionId,formId,nowIso,nowIso,G01_TEST_AUTH.ownerAdmin.userId).run();
    await db.prepare("UPDATE form_revisions SET status='REVIEW' WHERE id=?").bind(formRevisionId).run();
    await db.prepare("UPDATE form_revisions SET status='PUBLISHED',approved_by=?,approved_at=? WHERE id=?")
      .bind(G01_TEST_AUTH.ownerAdmin.userId,nowIso,formRevisionId).run();
    await db.prepare("UPDATE form_definitions SET status='ACTIVE',published_revision_id=? WHERE id=?").bind(formRevisionId,formId).run();
    const alternateFormId=`${fixturePrefix}-alternate-form`,alternateFormRevisionId=`${fixturePrefix}-alternate-revision`;
    await db.prepare(`INSERT INTO form_definitions(id,workspace_id,brand_id,code,title,created_at,updated_at,created_by)
      VALUES(?, 'solarcell','solarcell',?,'Synthetic alternate form',?,?,?)`).bind(alternateFormId,`${fixturePrefix}-alternate`,nowIso,nowIso,G01_TEST_AUTH.ownerAdmin.userId).run();
    await db.prepare(`INSERT INTO form_revisions(id,workspace_id,form_definition_id,version,status,created_at,updated_at,created_by)
      VALUES(?,'solarcell',?,'v1','DRAFT',?,?,?)`).bind(alternateFormRevisionId,alternateFormId,nowIso,nowIso,G01_TEST_AUTH.ownerAdmin.userId).run();
    await db.prepare("UPDATE form_revisions SET status='REVIEW' WHERE id=?").bind(alternateFormRevisionId).run();
    await db.prepare("UPDATE form_revisions SET status='PUBLISHED',approved_by=?,approved_at=? WHERE id=?")
      .bind(G01_TEST_AUTH.ownerAdmin.userId,nowIso,alternateFormRevisionId).run();
    await db.prepare("UPDATE form_definitions SET status='ACTIVE',published_revision_id=? WHERE id=?")
      .bind(alternateFormRevisionId,alternateFormId).run();
    const addOp=`${fixturePrefix}-add`,answerOp=`${fixturePrefix}-answer`,signOp=`${fixturePrefix}-sign`,seedCompleteOp=`${fixturePrefix}-complete`;
    for(const [id,action,version] of [[addOp,'ADD',1],[answerOp,'SAVE',1],[signOp,'SIGN',1],[seedCompleteOp,'COMPLETE',1]] as const)
      await db.prepare('INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint) VALUES(?,?,?,?,?,?,?)')
        .bind(id,'solarcell',G01_TEST_AUTH.ownerAdmin.userId,action,typedId,version,randomUUID().replaceAll('-','').padEnd(64,'0')).run();
    const occurrence=`${fixturePrefix}-occurrence`;
    await db.prepare(`INSERT INTO compliance_requirements(workspace_id,job_id,occurrence_key,revision_id,origin,required,reason,operation_id)
      VALUES('solarcell',?, ?,?,'ADDITIONAL',1,'Synthetic preservation fixture',?)`).bind(typedId,occurrence,formRevisionId,addOp).run();
    await db.prepare(`INSERT INTO compliance_answers(workspace_id,job_id,occurrence_key,version,answers_json,operation_id)
      VALUES('solarcell',?,?,1,'{}',?)`).bind(typedId,occurrence,answerOp).run();
    await db.prepare(`INSERT INTO compliance_signoffs(workspace_id,job_id,occurrence_key,answer_version,snapshot_json,digest,operation_id)
      VALUES('solarcell',?,?,1,'{}',?,?)`).bind(typedId,occurrence,'a'.repeat(64),signOp).run();
    await db.prepare(`INSERT INTO compliance_visit_events(workspace_id,visit_id,version,job_id,technician_id,starts_at,duration_minutes,status,reason,actor_id,operation_key)
      VALUES('solarcell',?,1,?,?,'2026-12-19T09:00:00.000Z',60,'SCHEDULED','',?,?)`)
      .bind(`${fixturePrefix}-visit`,typedId,G01_TEST_AUTH.technician.userId,G01_TEST_AUTH.ownerAdmin.userId,fixturePrefix).run();
    const docId=`${fixturePrefix}-doc`,templateId=`${fixturePrefix}-template`,templateRevisionId=`${fixturePrefix}-template-revision`;
    await db.prepare(`INSERT INTO document_type_catalog(id,workspace_id,code,title,status,created_at,updated_at,created_by)
      VALUES(?,'solarcell',?,'Synthetic doc','DRAFT',?,?,?)`).bind(docId,fixturePrefix,nowIso,nowIso,G01_TEST_AUTH.ownerAdmin.userId).run();
    await db.prepare("UPDATE document_type_catalog SET status='REVIEW' WHERE id=?").bind(docId).run();
    await db.prepare("UPDATE document_type_catalog SET status='PUBLISHED',approved_by=?,approved_at=? WHERE id=?")
      .bind(G01_TEST_AUTH.ownerAdmin.userId,nowIso,docId).run();
    await db.prepare(`INSERT INTO document_templates(id,workspace_id,code,name,template_type,status,created_at,updated_at,created_by)
      VALUES(?,'solarcell',?,'Synthetic preservation template','COMPLIANCE_DISCLAIMER','ACTIVE',?,?,?)`)
      .bind(templateId,fixturePrefix,nowIso,nowIso,G01_TEST_AUTH.ownerAdmin.userId).run();
    await db.prepare(`INSERT INTO template_revisions(id,template_id,version,status,content,created_at,updated_at,created_by)
      VALUES(?,?,'v1','DRAFT','Synthetic only',?,?,?)`).bind(templateRevisionId,templateId,nowIso,nowIso,G01_TEST_AUTH.ownerAdmin.userId).run();
    await db.prepare(`INSERT INTO template_revision_output(revision_id,workspace_id,brand_id,category,document_type_id)
      VALUES(?,'solarcell','solarcell','Compliance',?)`).bind(templateRevisionId,docId).run();
    await db.prepare("UPDATE template_revisions SET status='REVIEW' WHERE id=?").bind(templateRevisionId).run();
    await db.prepare("UPDATE template_revisions SET status='PUBLISHED',approved_by=?,approved_at=? WHERE id=?")
      .bind(G01_TEST_AUTH.ownerAdmin.userId,nowIso,templateRevisionId).run();
    await db.prepare('UPDATE document_templates SET current_revision_id=? WHERE id=?').bind(templateRevisionId,templateId).run();
    await db.prepare(`INSERT INTO synthetic_document_preview_receipts(preview_id,workspace_id,job_id,occurrence_key,answer_version,
      template_revision_id,document_type_id,idempotency_key,issuer_label,source_sha256,content_sha256,private_object_key,byte_length,state,
      created_by,created_at_ms,retention_policy,retention_until_ms)
      VALUES(?,'solarcell',?,?,1,?,?,?,'SYNTHETIC TEST ISSUER (NO LEGAL ENTITY)',?,?,?,1,'RESERVED',?,?, 'DEFAULT_1_YEAR',?)`)
      .bind(`${fixturePrefix}-preview`,typedId,occurrence,templateRevisionId,docId,`${fixturePrefix}-preview-key`,'b'.repeat(64),'c'.repeat(64),
        `private/synthetic-document-previews/${fixturePrefix}.pdf`,G01_TEST_AUTH.ownerAdmin.userId,timestampMs,timestampMs+31536000000).run();
    await db.prepare(`INSERT INTO compliance_signing_sessions(session_id_hash,workspace_id,job_id,actor_id,idempotency_key_hash,
      firebase_auth_time,issued_at_ms,expires_at_ms,created_request_id)
      VALUES(?,'solarcell',?,?,?, ?,?,?,?)`).bind('d'.repeat(64),typedId,G01_TEST_AUTH.ownerAdmin.userId,'e'.repeat(64),
        Math.floor(timestampMs/1000),timestampMs,timestampMs+600000,fixturePrefix).run();
    await db.prepare(`INSERT INTO communication_policies(workspace_id,kind,enabled,delay_seconds,timezone,template_revision_id,version,updated_by,updated_at_ms)
      VALUES('solarcell','REMINDER',1,3600,'Australia/Brisbane',?,1,?,?)`).bind(templateRevisionId,G01_TEST_AUTH.ownerAdmin.userId,timestampMs).run();
    await db.prepare(`INSERT INTO communication_operations(workspace_id,operation_id,kind,job_id,visit_id,visit_version,recipient_email,
      template_revision_id,policy_version,frozen_input_json,due_at_ms,created_at_ms,updated_at_ms)
      VALUES('solarcell',?,'REMINDER',?,?,1,'preservation@example.invalid',?,1,'{}',?,?,?)`)
      .bind(`${fixturePrefix}-reminder`,typedId,`${fixturePrefix}-visit`,templateRevisionId,timestampMs,timestampMs,timestampMs).run();
    const quoteId=`${fixturePrefix}-quote`;
    await db.prepare(`INSERT INTO quotations(id,workspace_id,job_id,customer_id,brand_id,title,subtotal_cents,gst_cents,total_cents,
      acceptance_status,created_by,updated_by,created_at,updated_at)
      VALUES(?,'solarcell',?,?, 'solarcell','Synthetic preservation quote',100,10,110,'DRAFT',?,?,?,?)`)
      .bind(quoteId,typedId,customerId,G01_TEST_AUTH.ownerAdmin.userId,G01_TEST_AUTH.ownerAdmin.userId,nowIso,nowIso).run();
    await db.prepare(`INSERT INTO quotation_job_intents(quote_id,workspace_id,job_type_id,policy_id,customer_id,customer_name,job_title,
      site_address,created_by,created_at,converted_job_id,converted_by,converted_at)
      VALUES(?,'solarcell','jt-solar-service','pol-solar-service-v1',?,'Synthetic customer','Synthetic title','Synthetic address',?,?,?, ?,?)`)
      .bind(quoteId,customerId,G01_TEST_AUTH.ownerAdmin.userId,nowIso,typedId,G01_TEST_AUTH.ownerAdmin.userId,nowIso).run();
    const invoiceId=`${fixturePrefix}-invoice`;
    await db.prepare(`INSERT INTO accounting_invoices(id,workspace_id,job_id,customer_id,company_guid,customer_uid,provider_mode,quote_id,
      job_policy_id,configuration_version,direct_price_version,reference,snapshot_json,status,version,provider_receipt_json,issue_code,
      claimed_at,created_at,updated_at,updated_by,financial_revision)
      VALUES(?,'solarcell',?,?,? ,?,'synthetic',NULL,'pol-solar-service-v1',1,1,?,'{}','DRAFT',1,NULL,NULL,NULL,?,?,?,1)`)
      .bind(invoiceId,typedId,customerId,'11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222',
        `${fixturePrefix}-invoice-ref`,nowIso,nowIso,G01_TEST_AUTH.ownerAdmin.userId).run();
    for(const trigger of savedTriggers)await db.prepare(trigger.sql).run();
    const childTables=['compliance_requirements','compliance_visit_events','communication_operations','accounting_invoices',
      'accounting_job_billing_events','quotation_job_intents','compliance_signing_sessions','synthetic_document_preview_receipts'];
    const beforeDirectChildren=Object.fromEntries(await Promise.all(childTables.map(async table=>[table,
      (await db.prepare(`SELECT * FROM "${table}" WHERE ${table==='quotation_job_intents'?'converted_job_id':'job_id'}=? ORDER BY rowid`).bind(typedId).all()).results])));
    const beforeTriggerNames=savedTriggers.map(row=>row.name).sort();
    const beforeTyped = await db.prepare(`SELECT id,workspace_id,job_type_id,policy_id,title,status,version,assignee_id,operation_id,
      updated_at,customer_name,site_address FROM compliance_jobs WHERE id=?`).bind(typedId).first<Record<string, unknown>>();
    const beforeBilling = await db.prepare('SELECT * FROM accounting_job_billing_events WHERE job_id=?').bind(typedId).all();
    const beforeRequirements = await db.prepare('SELECT * FROM compliance_requirements WHERE job_id=? ORDER BY occurrence_key').bind(typedId).all();
    writeFileSync(path.join(migrationsDir, manualMigrationName), migrations[manualMigrationIndex].bytes);
    await worker.applyD1Migrations('DB');
    assert.deepEqual(await db.prepare(`SELECT id,workspace_id,job_type_id,policy_id,title,status,version,assignee_id,operation_id,
      updated_at,customer_name,site_address FROM compliance_jobs WHERE id=?`).bind(typedId).first(), beforeTyped,
      'typed job fields survive the full descendant-table rebuild');
    assert.deepEqual((await db.prepare('SELECT * FROM accounting_job_billing_events WHERE job_id=?').bind(typedId).all()).results,beforeBilling.results,
      'inbound billing child row survives unchanged');
    assert.deepEqual((await db.prepare('SELECT * FROM compliance_requirements WHERE job_id=? ORDER BY occurrence_key').bind(typedId).all()).results,beforeRequirements.results,
      'inbound compliance requirements survive unchanged');
    for(const table of childTables){
      const actual=(await db.prepare(`SELECT * FROM "${table}" WHERE ${table==='quotation_job_intents'?'converted_job_id':'job_id'}=? ORDER BY rowid`).bind(typedId).all()).results;
      assert.deepEqual(actual,beforeDirectChildren[table as keyof typeof beforeDirectChildren],`representative ${table} child data survives`);
    }
    const afterTriggerNames=(await db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all<{name:string}>()).results.map(r=>r.name).sort();
    assert.deepEqual(afterTriggerNames.filter(name=>beforeTriggerNames.includes(name)),beforeTriggerNames,'all prior triggers remain installed');
    const typedRow = await db.prepare('SELECT workflow_kind,job_type_id,policy_id,status FROM compliance_jobs WHERE id=?').bind(typedId).first<Record<string, unknown>>();
    assert.deepEqual(typedRow,{workflow_kind:'TYPED',job_type_id:'jt-solar-service',policy_id:'pol-solar-service-v1',status:'OPEN'},
      'typed CREATE remains available after migration');

    const missingBaseline = await post(base, owner, { workflow_kind: 'MANUAL', brand_id: 'solarcell', customer_id: customerId,
      title: 'Synthetic manual draft', site_address: '2 Synthetic Road' });
    assert.equal(missingBaseline.status, 201, await missingBaseline.clone().text());
    const manualId = (await missingBaseline.json() as { job_id: string }).job_id;
    assert.deepEqual(await db.prepare('SELECT job_type_id,policy_id,status,workflow_kind,manual_baseline_id,manual_baseline_version FROM compliance_jobs WHERE id=?')
      .bind(manualId).first<Record<string, unknown>>(), { job_type_id: null, policy_id: null, status: 'DRAFT', workflow_kind: 'MANUAL', manual_baseline_id: null, manual_baseline_version: null });
    const savedBeforeConfig = await post(`${base}/${manualId}?operation=ADD`, owner, { revision_id: formRevisionId,
      occurrence_key: `manual-extra-${runId}`, reason: 'Synthetic draft form before baseline', required: true }, `add-before-config-${runId}`, { 'If-Match': '"1"' });
    assert.equal(savedBeforeConfig.status, 200, `drafts may save/add forms without a baseline: ${await savedBeforeConfig.clone().text()}`);
    const openBeforeConfig = await post(`${base}/${manualId}?operation=OPEN`, owner, {}, `open-before-config-${runId}`, { 'If-Match': '"1"' });
    assert.equal(openBeforeConfig.status, 409, `opening must fail closed while mandatory configuration is absent: ${await openBeforeConfig.clone().text()}`);
    assert.equal((await db.prepare('SELECT status,version FROM compliance_jobs WHERE id=?').bind(manualId).first<{status:string;version:number}>())?.status, 'DRAFT');
    const blockedOpenOp=`blocked-open-${runId}`;
    await db.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint)
      VALUES(?,'solarcell',?,'ASSIGN',?,1,?)`).bind(blockedOpenOp,G01_TEST_AUTH.ownerAdmin.userId,manualId,'f'.repeat(64)).run();
    await assert.rejects(()=>db.prepare(`UPDATE compliance_jobs SET status='OPEN',version=version+1,operation_id=? WHERE id=?`)
      .bind(blockedOpenOp,manualId).run(),/BASELINE_REQUIRED/,'the database rejects OPEN when configuration is absent, independent of route validation');
    await db.prepare('INSERT INTO compliance_receipts(operation_id) VALUES(?)').bind(blockedOpenOp).run();

    await db.prepare(`CREATE TRIGGER baseline_revision_race BEFORE INSERT ON compliance_manual_baseline_forms
      WHEN NEW.revision_id='${formRevisionId}' BEGIN
        UPDATE form_revisions SET status='DRAFT' WHERE id=NEW.revision_id;
      END`).run();
    const racedBaseline = await post(`${base}?operation=SET_BASELINE`, superAdmin, { brand_id: 'solarcell', context_key: 'GENERAL', revision_ids: [formRevisionId],
      approval_reference: 'SYNTHETIC-RACE', reason: 'Synthetic commit-time revision race' }, `baseline-race-${runId}`, { 'If-Match': '"0"' });
    assert.ok([400,500].includes(racedBaseline.status), `commit-time race must be rejected; ${await racedBaseline.clone().text()}`);
    assert.equal(await db.prepare("SELECT count(*) FROM compliance_manual_requirement_baselines WHERE workspace_id='solarcell' AND brand_id='solarcell' AND context_key='GENERAL'").first<number>('count(*)'), 0,
      'a rejected commit-time race rolls back baseline and event writes');
    await db.exec('DROP TRIGGER baseline_revision_race');
    assert.equal((await db.prepare('SELECT status FROM form_revisions WHERE id=?').bind(formRevisionId).first<{status:string}>())?.status, 'PUBLISHED',
      'immutable published form revision remains PUBLISHED after rolled-back race');
    const baseline = await post(`${base}?operation=SET_BASELINE`, superAdmin, { brand_id: 'solarcell', context_key: 'GENERAL', revision_ids: [formRevisionId],
      approval_reference: 'SYNTHETIC-APPROVAL', reason: 'Synthetic populated baseline' }, `baseline-${runId}`, { 'If-Match': '"0"' });
    assert.equal(baseline.status, 200, await baseline.clone().text());
    const baselineResult=await baseline.json() as {configured:boolean;baseline_id:string};
    assert.equal(baselineResult.configured, true);
    const baselineSlot='manual-baseline:mandatory:1';
    const baselineRow=await db.prepare('SELECT sealed,version FROM compliance_manual_requirement_baselines WHERE id=?').bind(baselineResult.baseline_id)
      .first<{sealed:number;version:number}>();
    assert.deepEqual(baselineRow,{sealed:1,version:1},'approval commits an immutable fully-constructed version');
    const pinnedBefore=(await db.prepare('SELECT occurrence_key,revision_id FROM compliance_manual_baseline_forms WHERE baseline_id=?').bind(baselineResult.baseline_id).all()).results;
    assert.equal(pinnedBefore.length,1);
    const originalBaseline=await db.prepare('SELECT * FROM compliance_manual_requirement_baselines WHERE id=?').bind(baselineResult.baseline_id)
      .first<Record<string,unknown>>();
    assert.ok(originalBaseline);
    await assert.rejects(()=>db.prepare(`INSERT INTO compliance_manual_requirement_baselines
      (id,workspace_id,brand_id,context_key,version,configured,sealed,approval_reference,reason,approved_by,approved_at,created_by,created_at)
      VALUES(?, 'solarcell','solarcell',?,1,1,1,'SYNTHETIC-FORGED','No matching approval event',?,?,?,?)`)
      .bind(`forged-${runId}`,`FORGED-${runId}`,G01_TEST_AUTH.ownerAdmin.userId,now,G01_TEST_AUTH.ownerAdmin.userId,now).run(),
      /BASELINE_NOT_APPROVED/,'direct INSERT cannot forge an event-backed sealed baseline');
    await assert.rejects(()=>db.prepare(`INSERT OR REPLACE INTO compliance_manual_requirement_baselines
      SELECT * FROM compliance_manual_requirement_baselines WHERE id=?`).bind(baselineResult.baseline_id).run(),
      /HISTORY_IMMUTABLE/,'same-ID INSERT OR REPLACE is rejected before deleting the approved row');
    await assert.rejects(()=>db.prepare(`REPLACE INTO compliance_manual_requirement_baselines
      SELECT ?,workspace_id,brand_id,context_key,version,configured,sealed,approval_reference,reason,approved_by,approved_at,created_by,created_at
      FROM compliance_manual_requirement_baselines WHERE id=?`).bind(`replacement-${runId}`,baselineResult.baseline_id).run(),
      /HISTORY_IMMUTABLE/,'same scope/version REPLACE INTO under another ID is rejected');
    assert.deepEqual(await db.prepare('SELECT * FROM compliance_manual_requirement_baselines WHERE id=?').bind(baselineResult.baseline_id)
      .first<Record<string,unknown>>(),originalBaseline,'replacement attempts leave the approved baseline row unchanged');
    assert.deepEqual((await db.prepare('SELECT occurrence_key,revision_id FROM compliance_manual_baseline_forms WHERE baseline_id=? ORDER BY occurrence_key')
      .bind(baselineResult.baseline_id).all()).results,pinnedBefore,'replacement attempts leave the approved form set unchanged');
    await assert.rejects(()=>db.prepare(`INSERT OR REPLACE INTO compliance_manual_baseline_forms
      SELECT * FROM compliance_manual_baseline_forms WHERE baseline_id=?`).bind(baselineResult.baseline_id).run(),
      /HISTORY_IMMUTABLE/,'form-set INSERT OR REPLACE cannot rewrite a pinned occurrence');
    await assert.rejects(()=>db.prepare(`INSERT OR REPLACE INTO compliance_manual_baseline_events
      SELECT * FROM compliance_manual_baseline_events WHERE id=?`).bind(baselineResult.baseline_id).run(),
      /HISTORY_IMMUTABLE/,'approval-event INSERT OR REPLACE cannot rewrite audit history');
    await assert.rejects(() => db.prepare(`INSERT INTO compliance_manual_baseline_forms(workspace_id,baseline_id,occurrence_key,revision_id)
      VALUES('solarcell',?,'late-insert',?)`).bind(baselineResult.baseline_id,formRevisionId).run(), /HISTORY_IMMUTABLE/,
      'a sealed approved version rejects late INSERT as well as UPDATE/DELETE');
    await assert.rejects(() => db.prepare('UPDATE compliance_manual_requirement_baselines SET version=2 WHERE id=?').bind(baselineResult.baseline_id).run(), /HISTORY_IMMUTABLE/);
    await assert.rejects(() => db.prepare('DELETE FROM compliance_manual_baseline_forms WHERE baseline_id=?').bind(baselineResult.baseline_id).run(), /HISTORY_IMMUTABLE/);

    const staffBaselineDenied = await worker.fetch(`${base}?view=manual-baseline&brand_id=solarcell&context_key=GENERAL`, { headers: { Authorization: officeStaff } });
    assert.equal(staffBaselineDenied.status, 403, 'admin-only manual-baseline endpoint preserves RBAC against office staff');
    const staffDraftDetail = await worker.fetch(`${base}/${manualId}`, { headers: { Authorization: officeStaff } });
    assert.equal(staffDraftDetail.status, 200, await staffDraftDetail.clone().text());
    assert.deepEqual((await staffDraftDetail.json() as { manual_baseline_revision_ids: string[] }).manual_baseline_revision_ids, [formRevisionId],
      'office-staff draft detail exposes pending sealed baseline revisions without calling admin baseline API');
    const preBaselineDuplicateExtra = await post(`${base}/${manualId}?operation=ADD`, officeStaff, { revision_id: formRevisionId,
      occurrence_key: `manual-extra:dup-${runId}:0`, reason: 'Automatic selection after baseline sealed', required: true }, `add-dup-${runId}`, { 'If-Match': '"1"' });
    assert.equal(preBaselineDuplicateExtra.status, 422, 'pre-baseline draft rejects manual-extra duplicate of a sealed baseline revision');
    const preBaselineExplicitRepeat = await post(`${base}/${manualId}?operation=ADD`, officeStaff, { revision_id: formRevisionId,
      occurrence_key: `manual-repeat:legit-${runId}:0`, reason: 'Explicit repeat occurrence', required: true }, `add-repeat-${runId}`, { 'If-Match': '"1"' });
    assert.equal(preBaselineExplicitRepeat.status, 200, `explicit repeat occurrence remains allowed: ${await preBaselineExplicitRepeat.clone().text()}`);

    const opened = await post(`${base}/${manualId}?operation=OPEN`, owner, {}, `open-${runId}`, { 'If-Match': '"1"' });
    assert.equal(opened.status, 200, await opened.clone().text());
    const openedDetail=await worker.fetch(`${base}/${manualId}`,{headers:{Authorization:owner}});
    assert.equal(openedDetail.status,200);
    assert.ok((await openedDetail.json() as {history:Array<{action:string}>}).history.some(row=>row.action==='OPEN'),
      'manual open is exposed as an explicit audit event, not a misleading typed ASSIGN action');
    const invalidSecondOpen=await post(`${base}/${manualId}?operation=OPEN`,owner,{},`invalid-second-open-${runId}`,{'If-Match':'"2"'});
    assert.equal(invalidSecondOpen.status,409,'a new OPEN operation is rejected when the manual job is already OPEN');
    await assert.rejects(()=>db.prepare(`INSERT OR REPLACE INTO compliance_manual_job_events
      SELECT * FROM compliance_manual_job_events WHERE job_id=?`).bind(manualId).run(),/HISTORY_IMMUTABLE/,
      'OPEN audit event INSERT OR REPLACE cannot rewrite history');
    const captured=await db.prepare('SELECT manual_baseline_id,manual_baseline_version,status FROM compliance_jobs WHERE id=?').bind(manualId)
      .first<{manual_baseline_id:string;manual_baseline_version:number;status:string}>();
    assert.deepEqual(captured,{manual_baseline_id:baselineResult.baseline_id,manual_baseline_version:1,status:'OPEN'},
      'a preconfiguration draft captures the first eligible baseline exactly once at the opening boundary');
    const openRetry=await post(`${base}/${manualId}?operation=OPEN`,owner,{},`open-${runId}`,{'If-Match':'"1"'});
    assert.equal(openRetry.status,200,`an OPEN retry reconciles the committed capture: ${await openRetry.clone().text()}`);
    assert.equal((await db.prepare('SELECT manual_baseline_id FROM compliance_jobs WHERE id=?').bind(manualId).first<{manual_baseline_id:string}>())?.manual_baseline_id,
      baselineResult.baseline_id,'retry does not rebind the pinned version');
    const instances=(await db.prepare('SELECT occurrence_key,revision_id,required,origin FROM compliance_requirements WHERE job_id=? ORDER BY occurrence_key')
      .bind(manualId).all()).results;
    assert.ok(instances.some((row:any)=>row.occurrence_key===`manual-baseline:mandatory:1`&&row.revision_id===formRevisionId&&row.required===1&&row.origin==='CATALOG'),
      'opening atomically materializes every exact pinned mandatory item');
    const completeOp = `missing-baseline-${runId}`;
    await db.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint)
      VALUES(?,'solarcell',?,'COMPLETE',?,2,?)`).bind(completeOp,G01_TEST_AUTH.ownerAdmin.userId,manualId,'a'.repeat(64)).run();
    await assert.rejects(() => db.prepare(`UPDATE compliance_jobs SET status='COMPLETED',version=version+1,operation_id=? WHERE id=?`)
      .bind(completeOp,manualId).run(), /COMPLETION_BLOCKED/);

    const emptyBaseline = await post(`${base}?operation=SET_BASELINE`, superAdmin, { brand_id: 'solarcell', context_key: 'GENERAL', revision_ids: [],
      approval_reference: 'SYNTHETIC-EMPTY-APPROVAL', reason: 'Synthetic configured-empty baseline' }, `empty-baseline-${runId}`, { 'If-Match': '"1"' });
    assert.equal(emptyBaseline.status, 200, await emptyBaseline.clone().text());
    const emptyBaselineResult=await emptyBaseline.json() as {configured:boolean;baseline_id:string};
    assert.equal(emptyBaselineResult.configured, true);
    assert.deepEqual(await db.prepare('SELECT manual_baseline_id,manual_baseline_version FROM compliance_jobs WHERE id=?').bind(manualId)
      .first(),{manual_baseline_id:baselineResult.baseline_id,manual_baseline_version:1},'later baseline versions do not rebind an already-open job');
    await assert.rejects(()=>db.prepare('UPDATE compliance_jobs SET manual_baseline_id=?,manual_baseline_version=2 WHERE id=?')
      .bind(emptyBaselineResult.baseline_id,manualId).run(),/HISTORY_IMMUTABLE/,'a captured job cannot be rebound to a later approved version');
    const configuredDraft = await post(base, owner, { workflow_kind: 'MANUAL', brand_id: 'solarcell', customer_id: customerId,
      title: 'Synthetic configured-empty job', site_address: '3 Synthetic Road' });
    assert.equal(configuredDraft.status, 201, await configuredDraft.clone().text());
    const configuredId = (await configuredDraft.json() as { job_id: string }).job_id;
    assert.equal((await db.prepare('SELECT manual_baseline_id FROM compliance_jobs WHERE id=?').bind(configuredId).first<{manual_baseline_id:string}>())?.manual_baseline_id,
      emptyBaselineResult.baseline_id);
    const configuredOpen = await post(`${base}/${configuredId}?operation=OPEN`, owner, {}, `open-configured-${runId}`, { 'If-Match': '"1"' });
    assert.equal(configuredOpen.status, 200, await configuredOpen.clone().text());
    const oneSaveDraft=await post(base,owner,{workflow_kind:'MANUAL',brand_id:'solarcell',customer_id:customerId,title:'Synthetic one-save workflow job',
      site_address:'3 Synthetic Road',assignee_id:G01_TEST_AUTH.technician.userId},`one-save-create-${runId}`);
    assert.equal(oneSaveDraft.status,201,await oneSaveDraft.clone().text());
    const oneSaveJobId=(await oneSaveDraft.json() as {job_id:string}).job_id;
    const oneSaveOpened=await post(`${base}/${oneSaveJobId}?operation=OPEN`,owner,{},`one-save-open-${runId}`,{'If-Match':'"1"'});
    assert.equal(oneSaveOpened.status,200,await oneSaveOpened.clone().text());
    const oneSaveVisitId=`one-save-${runId}`;
    const oneSaveVisit=await worker.fetch('http://localhost/api/v1/workspaces/solarcell/visits',{method:'POST',headers:{Authorization:owner,'Content-Type':'application/json','Idempotency-Key':`one-save-visit-${runId}`},
      body:JSON.stringify({visit_id:oneSaveVisitId,job_id:oneSaveJobId,version:1,technician_id:G01_TEST_AUTH.technician.userId,starts_at:'2026-12-20T00:45:00.000Z',duration_minutes:60,status:'SCHEDULED',reason:''})});
    assert.equal(oneSaveVisit.status,200,await oneSaveVisit.clone().text());
    assert.equal(await db.prepare('SELECT count(*) FROM compliance_visit_events WHERE workspace_id=\'solarcell\' AND job_id=? AND visit_id=?').bind(oneSaveJobId,oneSaveVisitId).first('count(*)'),1);
    assert.equal(await db.prepare('SELECT count(*) FROM calendar_sync_outbox WHERE workspace_id=\'solarcell\' AND visit_id=? AND action=\'UPSERT\'').bind(oneSaveVisitId).first('count(*)'),1,
      'the integrated manual create/open/visit route path enqueues exactly one same-tenant outbox row');
    const blockers = await db.prepare("SELECT code FROM compliance_completion_blockers WHERE job_id=?").bind(configuredId).all<{code:string}>();
    assert.deepEqual(blockers.results, [], 'an explicitly configured empty baseline differs from a missing baseline');
    const completeEmptyBaseline=await post(`${base}/${configuredId}/complete`,owner,{expected_job_version:2},`empty-manual-complete-${runId}`);
    assert.equal(completeEmptyBaseline.status,200,await completeEmptyBaseline.clone().text());

    const populatedV3=await post(`${base}?operation=SET_BASELINE`,superAdmin,{brand_id:'solarcell',context_key:'GENERAL',revision_ids:[formRevisionId],
      approval_reference:'SYNTHETIC-V3-APPROVAL',reason:'Synthetic later populated baseline'},`baseline-v3-${runId}`,{'If-Match':'"2"'});
    assert.equal(populatedV3.status,200,await populatedV3.clone().text());
    const withdrawnDraft=await post(base,owner,{workflow_kind:'MANUAL',brand_id:'solarcell',customer_id:customerId,
      title:'Synthetic withdrawn baseline job',site_address:'4 Synthetic Road'},`withdrawn-draft-${runId}`);
    assert.equal(withdrawnDraft.status,201,await withdrawnDraft.clone().text());
    const withdrawnId=(await withdrawnDraft.json() as {job_id:string}).job_id;
    const withdrawnOpen=await post(`${base}/${withdrawnId}?operation=OPEN`,owner,{},`withdrawn-open-${runId}`,{'If-Match':'"1"'});
    assert.equal(withdrawnOpen.status,200,await withdrawnOpen.clone().text());
    // Baseline catalog occurrences are not withdrawable through the ordinary
    // route. Inject this synthetic inconsistent state while temporarily
    // disabling its decision guards, restore exact SQL, and verify completion.
    const decisionGuards=(await db.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' AND name IN ('compliance_decisions_actor','compliance_withdraw_guard')")
      .all<{name:string;sql:string}>()).results;
    assert.equal(decisionGuards.length,2);
    const withdrawOp=`synthetic-withdraw-${runId}`;
    await db.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint)
      VALUES(?,'solarcell',?,'WITHDRAW',?,2,?)`).bind(withdrawOp,G01_TEST_AUTH.ownerAdmin.userId,withdrawnId,'e'.repeat(64)).run();
    for(const trigger of decisionGuards)await db.prepare(`DROP TRIGGER "${trigger.name}"`).run();
    try{
      await db.prepare(`INSERT INTO compliance_decisions(workspace_id,job_id,occurrence_key,kind,reason,requested_by,later_review,operation_id)
        VALUES(?,?,?,'WITHDRAW','Synthetic corrupted-state fixture',?,1,?)`)
        .bind('solarcell',withdrawnId,baselineSlot,G01_TEST_AUTH.ownerAdmin.userId,withdrawOp).run();
    }finally{for(const trigger of decisionGuards)await db.prepare(trigger.sql).run();}
    assert.ok((await db.prepare('SELECT code FROM compliance_completion_blockers WHERE job_id=?').bind(withdrawnId).all<{code:string}>())
      .results.some(row=>row.code==='MANUAL_BASELINE_ITEM_REQUIRED'),'withdrawn mandatory baseline rows remain blockers');
    const withdrawnComplete=`withdrawn-complete-${runId}`;
    await db.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint)
      VALUES(?,'solarcell',?,'COMPLETE',?,2,?)`).bind(withdrawnComplete,G01_TEST_AUTH.ownerAdmin.userId,withdrawnId,'d'.repeat(64)).run();
    await assert.rejects(()=>db.prepare(`UPDATE compliance_jobs SET status='COMPLETED',version=version+1,operation_id=? WHERE id=?`)
      .bind(withdrawnComplete,withdrawnId).run(),/COMPLETION_BLOCKED/,'withdrawal cannot silently remove a pinned mandatory item');

    const manualBaselineBlockers=await db.prepare("SELECT code FROM compliance_completion_blockers WHERE job_id=?").bind(manualId).all<{code:string}>();
    assert.ok(manualBaselineBlockers.results.some(row=>row.code==='MANUAL_BASELINE_ITEM_REQUIRED'),
      'an exact but unsigned pinned mandatory item remains a completion blocker');
    const exactRequirement=await db.prepare(`SELECT workspace_id,job_id,occurrence_key,revision_id,origin,required,reason,operation_id
      FROM compliance_requirements WHERE job_id=? AND occurrence_key=?`).bind(manualId,baselineSlot)
      .first<{workspace_id:string;job_id:string;occurrence_key:string;revision_id:string;origin:string;required:number;reason:string;operation_id:string}>();
    assert.ok(exactRequirement);
    const assertDbCompleteBlocked=async(label:string)=>{
      const operation=`blocked-${label}-${runId}`;
      await db.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint)
        VALUES(?,'solarcell',?,'COMPLETE',?,2,?)`).bind(operation,G01_TEST_AUTH.ownerAdmin.userId,manualId,'c'.repeat(64)).run();
      await assert.rejects(()=>db.prepare(`UPDATE compliance_jobs SET status='COMPLETED',version=version+1,operation_id=? WHERE id=?`)
        .bind(operation,manualId).run(),/COMPLETION_BLOCKED/,`database boundary blocks ${label}`);
    };
    const integrityTriggers=(await db.prepare(`SELECT name,sql FROM sqlite_master WHERE type='trigger' AND name IN
      ('compliance_requirement_guard','compliance_requirements_no_delete','compliance_requirements_no_replace','compliance_requirements_no_update') ORDER BY name`)
      .all<{name:string;sql:string}>()).results;
    const mutateRequirement=async(names:string[],work:()=>Promise<void>)=>{
      const selected=integrityTriggers.filter(t=>names.includes(t.name));
      for(const trigger of selected)await db.prepare(`DROP TRIGGER "${trigger.name}"`).run();
      try{await work();}finally{for(const trigger of selected)await db.prepare(trigger.sql).run();}
    };
    await mutateRequirement(['compliance_requirement_guard','compliance_requirements_no_delete','compliance_requirements_no_replace'],async()=>{
      await db.prepare('DELETE FROM compliance_requirements WHERE workspace_id=? AND job_id=? AND occurrence_key=?')
        .bind('solarcell',manualId,baselineSlot).run();
      assert.ok((await db.prepare("SELECT code FROM compliance_completion_blockers WHERE job_id=?").bind(manualId).all<{code:string}>())
        .results.some(row=>row.code==='MANUAL_BASELINE_ITEM_REQUIRED'),'missing materialized item is blocked at the DB view');
      await assertDbCompleteBlocked('missing-item');
      await db.prepare(`INSERT INTO compliance_requirements(workspace_id,job_id,occurrence_key,revision_id,origin,required,reason,operation_id)
        VALUES(?,?,?,?,?,?,?,?)`).bind(exactRequirement!.workspace_id,exactRequirement!.job_id,exactRequirement!.occurrence_key,
        exactRequirement!.revision_id,exactRequirement!.origin,exactRequirement!.required,exactRequirement!.reason,exactRequirement!.operation_id).run();
    });
    const alternateRevision=alternateFormRevisionId;
    assert.ok(alternateRevision,'synthetic alternate published revision exists for mismatch coverage');
    await mutateRequirement(['compliance_requirements_no_update'],async()=>{
      await db.prepare('UPDATE compliance_requirements SET required=0 WHERE workspace_id=? AND job_id=? AND occurrence_key=?')
        .bind('solarcell',manualId,baselineSlot).run();
      assert.ok((await db.prepare("SELECT code FROM compliance_completion_blockers WHERE job_id=?").bind(manualId).all<{code:string}>())
        .results.some(row=>row.code==='MANUAL_BASELINE_ITEM_REQUIRED'),'optional instance does not satisfy mandatory baseline');
      await assertDbCompleteBlocked('optional-item');
      await db.prepare('UPDATE compliance_requirements SET required=1,revision_id=? WHERE workspace_id=? AND job_id=? AND occurrence_key=?')
        .bind(alternateRevision,'solarcell',manualId,baselineSlot).run();
      assert.ok((await db.prepare("SELECT code FROM compliance_completion_blockers WHERE job_id=?").bind(manualId).all<{code:string}>())
        .results.some(row=>row.code==='MANUAL_BASELINE_ITEM_REQUIRED'),'wrong revision does not satisfy the pinned baseline');
      await assertDbCompleteBlocked('wrong-revision');
      await db.prepare('UPDATE compliance_requirements SET revision_id=? WHERE workspace_id=? AND job_id=? AND occurrence_key=?')
        .bind(formRevisionId,'solarcell',manualId,baselineSlot).run();
    });
    const unsignedCompletion=await post(`${base}/${manualId}/complete`,owner,{expected_job_version:2},`unsigned-manual-complete-${runId}`);
    assert.equal(unsignedCompletion.status,409,await unsignedCompletion.clone().text());
    const unsignedBlockers=(await unsignedCompletion.json() as {blockers:Array<{code:string}>}).blockers;
    assert.ok(unsignedBlockers.some(blocker=>blocker.code==='ANSWERS_REQUIRED'),'manual completion still requires every pinned answer and signature');
    assert.ok(!unsignedBlockers.some(blocker=>blocker.code==='POLICY_UNAVAILABLE'),'manual completion resolves its separately pinned baseline, not a typed policy');
    await db.prepare('INSERT INTO compliance_signer_grants(workspace_id,revision_id,user_id) VALUES(?,?,?)')
      .bind('solarcell',formRevisionId,G01_TEST_AUTH.ownerAdmin.userId).run();
    for(const [index,slot] of [`manual-baseline:mandatory:1`,`manual-extra-${runId}`,`manual-repeat:legit-${runId}:0`].entries()){
      const save=await worker.fetch(`${base}/${manualId}`,{method:'PATCH',headers:{Authorization:owner,'Content-Type':'application/json',
        'Idempotency-Key':`save-${index}-${runId}`,'If-Match':'"2"'},body:JSON.stringify({occurrence_key:slot,expected_answer_version:0,answers:{}})});
      assert.equal(save.status,200,await save.clone().text());
      const signed=await post(`${base}/${manualId}/forms/${encodeURIComponent(slot)}/sign`,owner,
        {expected_job_version:2,answer_version:1,intent_version:'cabms-form-attestation-v1',evidence_by_field:{}},`sign-${index}-${runId}`,{'If-Match':'"2"'});
      assert.equal(signed.status,200,await signed.clone().text());
    }
    const completedManual=await post(`${base}/${manualId}/complete`,owner,{expected_job_version:2},`manual-complete-${runId}`);
    assert.equal(completedManual.status,200,await completedManual.clone().text());
    assert.equal((await db.prepare('SELECT status FROM compliance_jobs WHERE id=?').bind(manualId).first<{status:string}>())?.status,'COMPLETED',
      'route completion succeeds once every exact pinned mandatory item and other required occurrence is signed');

    // A privileged user may carry an active workspace technician profile.
    // Job details must resolve that workspace-scoped profile label rather
    // than the account-wide users.display_name or another workspace's label.
    await db.batch([
      db.prepare(`INSERT INTO workspace_technician_profiles(workspace_id,user_id,display_name,active,version,created_by,updated_by,created_at,updated_at)
        VALUES('solarcell',?,'Mark Thompson',1,1,?,?,?,?)`)
        .bind(G01_TEST_AUTH.superAdmin.userId,G01_TEST_AUTH.ownerAdmin.userId,G01_TEST_AUTH.ownerAdmin.userId,now,now),
      db.prepare(`INSERT INTO workspace_technician_profiles(workspace_id,user_id,display_name,active,version,created_by,updated_by,created_at,updated_at)
        VALUES('smart_home',?,'Other Workspace Name',1,1,?,?,?,?)`)
        .bind(G01_TEST_AUTH.superAdmin.userId,G01_TEST_AUTH.ownerAdmin.userId,G01_TEST_AUTH.ownerAdmin.userId,now,now),
    ]);
    const profileDraft=await post(base,owner,{workflow_kind:'MANUAL',brand_id:'solarcell',customer_id:customerId,title:'Synthetic profile job',site_address:'Profile Road'},`profile-draft-${runId}`);
    assert.equal(profileDraft.status,201,await profileDraft.clone().text());
    const profileId=(await profileDraft.json() as {job_id:string}).job_id;
    const profileOpen=await post(`${base}/${profileId}?operation=OPEN`,owner,{},`profile-open-${runId}`,{'If-Match':'"1"'});
    assert.equal(profileOpen.status,200,await profileOpen.clone().text());
    const assignment=await post(`${base}/${profileId}?operation=ASSIGN`,owner,{assignee_id:G01_TEST_AUTH.superAdmin.userId},
      `profile-assignment-${runId}`,{'If-Match':'"2"'});
    assert.equal(assignment.status,200,await assignment.clone().text());
    const assignedDetail=await worker.fetch(`${base}/${profileId}`,{headers:{Authorization:owner}});
    assert.equal(assignedDetail.status,200);
    assert.equal((await assignedDetail.json() as {job:{technician:string}}).job.technician,'Mark Thompson',
      'detail resolves the active same-workspace technician profile label for an assigned super admin');
    const technicianRoster=await worker.fetch(`${base}?view=technicians`,{headers:{Authorization:owner}});
    assert.equal(technicianRoster.status,200);
    assert.ok((await technicianRoster.json() as Array<{id:string;display_name:string}>).some(row=>
      row.id===G01_TEST_AUTH.superAdmin.userId&&row.display_name==='Mark Thompson'),
      'the eligible workspace technician roster and assigned detail use the same profile label');
    const visit={visit_id:`manual-profile-visit-${runId}`,job_id:profileId,version:1,technician_id:G01_TEST_AUTH.superAdmin.userId,
      starts_at:'2026-12-20T02:00:00.000Z',duration_minutes:60,status:'SCHEDULED',reason:''};
    const visitResponse=await worker.fetch('http://localhost/api/v1/workspaces/solarcell/visits',{method:'POST',headers:{Authorization:superAdmin,
      'Content-Type':'application/json','Idempotency-Key':`manual-profile-visit-${runId}`},body:JSON.stringify(visit)});
    assert.equal(visitResponse.status,200,`an active same-workspace profile qualifies the assigned super admin for a valid visit: ${await visitResponse.clone().text()}`);
    assert.equal((await db.prepare('SELECT status FROM compliance_visit_events WHERE workspace_id=? AND visit_id=? AND version=1')
      .bind('solarcell',visit.visit_id).first<{status:string}>())?.status,'SCHEDULED','the open job visit is persisted after the valid transition');
    await db.prepare(`UPDATE workspace_technician_profiles SET active=0 WHERE workspace_id='solarcell' AND user_id=?`)
      .bind(G01_TEST_AUTH.superAdmin.userId).run();
    const inactiveDetail=await worker.fetch(`${base}/${profileId}`,{headers:{Authorization:owner}});
    assert.equal((await inactiveDetail.json() as {job:{technician:string}}).job.technician,G01_TEST_AUTH.superAdmin.name,
      'inactive profile names are not returned, and a different workspace profile never leaks into this job');

    assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, []);
    assert.equal((await db.prepare("SELECT count(*) n FROM sqlite_master WHERE type='trigger' AND (tbl_name='compliance_jobs' OR sql LIKE '%compliance_jobs%')").first<number>('n')), 26,
      '25 legacy dependency triggers plus the new immutable manual job event guard are present');

    // Run current feature checks only after the historical upgrade assertions above.
    for (const { name, bytes } of migrations.slice(manualMigrationIndex + 1)) {
      writeFileSync(path.join(migrationsDir, name), bytes);
    }
    await worker.applyD1Migrations('DB');

    const reopenFixtures: Array<{ workspace: 'solarcell' | 'smart_home' | 'cctv'; jobId: string; customerId: string; enquiryId: string; kind: string }> = [];
    for (const ws of ['solarcell', 'smart_home', 'cctv'] as const) {
      const prefix = `entry-${ws}-${runId}`;
      const jobs = `http://localhost/api/v1/workspaces/${ws}/compliance-jobs`;
      const enquiries = `http://localhost/api/v1/workspaces/${ws}/website-enquiries`;
      const actor = G01_TEST_AUTH.superAdmin.userId;
      for (const suffix of ['baseline', 'optional']) {
        const form = `${prefix}-${suffix}`;
        const revision = `${form}-revision`;
        await db.prepare(`INSERT INTO form_definitions(id,workspace_id,brand_id,code,title,created_at,updated_at,created_by)
          VALUES(?,?,?,?,?,?,?,?)`).bind(form,ws,ws,form,`Synthetic ${suffix}`,now,now,actor).run();
        await db.prepare(`INSERT INTO form_revisions(id,workspace_id,form_definition_id,version,status,created_at,updated_at,created_by)
          VALUES(?,?,?,'v1','DRAFT',?,?,?)`).bind(revision,ws,form,now,now,actor).run();
        await db.prepare("UPDATE form_revisions SET status='REVIEW' WHERE id=?").bind(revision).run();
        await db.prepare("UPDATE form_revisions SET status='PUBLISHED',approved_by=?,approved_at=? WHERE id=?").bind(actor,now,revision).run();
        await db.prepare("UPDATE form_definitions SET status='ACTIVE',published_revision_id=? WHERE id=?").bind(revision,form).run();
      }
      const mandatory = `${prefix}-baseline-revision`;
      const optional = `${prefix}-optional-revision`;
      const template = `${prefix}-template`, policy = `${prefix}-policy`;
      await db.prepare(`INSERT INTO job_types(id,workspace_id,brand_id,code,name,status,created_at,updated_at)
        VALUES(?,?,?,?,?,'ACTIVE',?,?)`).bind(template,ws,ws,template,'Synthetic enquiry template',now,now).run();
      await db.prepare(`INSERT INTO job_type_compliance_policies(id,job_type_id,version,status,created_by,created_at,updated_at)
        VALUES(?,?,'1.0','DRAFT',?,?,?)`).bind(policy,template,actor,now,now).run();
      await db.prepare(`INSERT INTO policy_catalog_form_rules(id,workspace_id,policy_version_id,form_revision_id,required,display_order)
        VALUES(?,?,?,?,1,1)`).bind(`${prefix}-rule`,ws,policy,mandatory).run();
      await db.prepare("UPDATE job_type_compliance_policies SET status='REVIEW' WHERE id=?").bind(policy).run();
      await db.prepare("UPDATE job_type_compliance_policies SET status='PUBLISHED',approved_by=?,approved_at=? WHERE id=?").bind(actor,now,policy).run();
      await db.prepare('UPDATE job_types SET current_policy_version_id=? WHERE id=?').bind(policy,template).run();

      const priorVersion = await db.prepare(`SELECT coalesce(max(version),0) as n FROM compliance_manual_requirement_baselines
        WHERE workspace_id=? AND brand_id=? AND context_key='GENERAL'`).bind(ws,ws).first<number>('n');
      const configured = await post(jobs+'?operation=SET_BASELINE',superAdmin,{
        brand_id:ws,context_key:'GENERAL',revision_ids:[mandatory],reason:'Synthetic enquiry baseline',approval_reference:'FIXTURE',
      },randomUUID(),{'If-Match':`"${priorVersion}"`});
      assert.equal(configured.status,200,await configured.clone().text());
      const {baseline_id: baselineId} = await configured.json() as {baseline_id:string};

      for (const kind of ['TYPED','MANUAL']) {
        const email=`${ws}-${kind.toLowerCase()}-${runId}@example.invalid`;
        const intake=await post(enquiries,superAdmin,{workspace_id:ws,customer_name:`Synthetic ${kind} customer`,email,
          phone:'0411222333',site_address:'5 Synthetic Street',service_requested:'Inspection'});
        assert.equal(intake.status,201,await intake.clone().text());
        const {enquiry:lead}=await intake.json() as {enquiry:{id:string}};
        const url=`${enquiries}/${lead.id}/convert`;
        const body: Record<string, string>=kind==='MANUAL'?{workflow_kind:'MANUAL',customer_mode:'new'}:{job_type_id:template,customer_mode:'new'};
        const attempts=await Promise.all([post(url,superAdmin,body),post(url,superAdmin,body)]);
        assert.deepEqual(attempts.map(r=>r.status).sort(),[200,201],await attempts.find(r=>!r.ok)?.clone().text());
        const [first,second]=await Promise.all(attempts.map(r=>r.json())) as Array<{job_id:string;customer_id:string}>;
        assert.deepEqual(first,second);
        const list=await worker.fetch(enquiries,{headers:{Authorization:superAdmin}});
        const {enquiries:leads}=await list.json() as {enquiries:Array<{id:string;converted_job_id:string;matched_customer_id:string}>};
        const linked=leads.find(item=>item.id===lead.id);
        assert.equal(linked?.converted_job_id,first.job_id);
        assert.equal(linked?.matched_customer_id,first.customer_id);
        const detailUrl=`${jobs}/${linked.converted_job_id}`;
        const readJob=async()=>{
          const response=await worker.fetch(detailUrl,{headers:{Authorization:superAdmin}});
          assert.equal(response.status,200,await response.clone().text());
          return response.json() as Promise<{job:{id:string;version:number;status:string;job_type_id:string|null;manual_baseline_id:string|null};
            billing_customer?:{customer_id:string};requirements:Array<{revision_id:string;required:number}>;manual_baseline_revision_ids?:string[]}>;
        };
        const before=await readJob();
        assert.equal(before.job.id,first.job_id);
        assert.equal(before.job.status,kind==='MANUAL'?'DRAFT':'OPEN');
        assert.equal(before.job.job_type_id,kind==='MANUAL'?null:template);
        if(kind==='MANUAL'){
          assert.equal(before.job.manual_baseline_id,baselineId);
          assert.equal(before.billing_customer?.customer_id,first.customer_id);
          assert.deepEqual(before.manual_baseline_revision_ids,[mandatory]);
          const add=(revision:string)=>post(detailUrl+'?operation=ADD',superAdmin,{revision_id:revision,
            occurrence_key:`manual-extra:${revision}`,required:true,reason:'Synthetic form choice'},randomUUID(),{'If-Match':'"1"'});
          assert.equal((await add(mandatory)).status,422,'mandatory baseline cannot be duplicated as an additional form');
          const added=await add(optional);
          assert.equal(added.status,200,await added.clone().text());
          const open=await post(detailUrl+'?operation=OPEN',superAdmin,{},randomUUID(),{'If-Match':'"1"'});
          assert.equal(open.status,200,await open.clone().text());
          const opened=await readJob();
          assert.ok(opened.requirements.some(row=>row.revision_id===mandatory&&row.required));
          assert.ok(opened.requirements.some(row=>row.revision_id===optional&&row.required));
        } else {
          assert.ok(before.requirements.some(row=>row.revision_id===mandatory&&row.required));
        }

        const ready=await readJob();
        const technician=ws==='solarcell'?G01_TEST_AUTH.technician.userId:actor;
        if(ws!=='solarcell') {
          await db.prepare(`INSERT INTO workspace_technician_profiles(workspace_id,user_id,display_name,active,version,created_by,updated_by,created_at,updated_at)
            VALUES(?,?,'Synthetic scheduling technician',1,1,?,?,?,?)`).bind(ws,actor,actor,actor,now,now).run()
            .catch(async error => {
              if(!await db.prepare('SELECT 1 FROM workspace_technician_profiles WHERE workspace_id=? AND user_id=? AND active=1').bind(ws,actor).first()) throw error;
            });
        }
        const assign=await post(detailUrl+'?operation=ASSIGN',superAdmin,{assignee_id:technician},randomUUID(),{'If-Match':`"${ready.job.version}"`});
        assert.equal(assign.status,200,await assign.clone().text());
        const stale=await post(detailUrl+'?operation=ASSIGN',superAdmin,{assignee_id:technician},randomUUID(),{'If-Match':`"${ready.job.version}"`});
        assert.equal(stale.status,412);
        assert.equal((await stale.json() as {code:string}).code,'VERSION_CONFLICT');
        if(kind==='MANUAL'){
          const staleOpen=await post(detailUrl+'?operation=OPEN',superAdmin,{},randomUUID(),{'If-Match':`"${before.job.version}"`});
          assert.equal(staleOpen.status,409);
          assert.equal((await staleOpen.json() as {code:string}).code,'JOB_STATE_CONFLICT');
        }
        const refreshed=await readJob();
        assert.equal(refreshed.job.version,ready.job.version+1);
        const visit={visit_id:`visit-${prefix}-${kind}`,job_id:first.job_id,version:1,technician_id:technician,
          starts_at:kind==='MANUAL'?'2026-12-24T02:00:00.000Z':'2026-12-23T02:00:00.000Z',
          duration_minutes:60,status:'SCHEDULED',reason:''};
        const visits= `http://localhost/api/v1/workspaces/${ws}/visits`;
        const appointmentKey=randomUUID();
        const saved=await post(visits,superAdmin,visit,appointmentKey);
        assert.equal(saved.status,200,await saved.clone().text());
        assert.equal((await post(visits,superAdmin,visit,appointmentKey)).status,200);
        const alreadySaved=await post(visits,superAdmin,visit);
        assert.equal(alreadySaved.status,412);
        assert.equal((await alreadySaved.json() as {code:string}).code,'VERSION_CONFLICT');
        assert.equal(await db.prepare('SELECT count(*) n FROM compliance_visit_events WHERE workspace_id=? AND visit_id=?')
          .bind(ws,visit.visit_id).first('n'),1);
        assert.equal(await db.prepare('SELECT count(*) FROM customers WHERE workspace_id=? AND email=?').bind(ws,email).first('count(*)'),1);
        assert.equal((await (await post(url,superAdmin,body)).json() as {job_id:string}).job_id,first.job_id);
        reopenFixtures.push({
          workspace: ws, jobId: first.job_id, customerId: first.customer_id, enquiryId: lead.id, kind,
        });
        t.diagnostic(`${ws} ${kind}: linked job reopened, customer retained and duplicate conversion prevented`);
      }
    }

    const dom = new JSDOM('<!doctype html><div id="root"></div>', {url:'http://localhost'});
    const globals = new Map<string, PropertyDescriptor | undefined>();
    const setGlobal = (key:string,value:unknown) => {
      globals.set(key,Object.getOwnPropertyDescriptor(globalThis,key));
      Object.defineProperty(globalThis,key,{configurable:true,writable:true,value});
    };
    for (const name of ['window','document','navigator','HTMLElement','Event','HTMLInputElement',
      'HTMLSelectElement','HTMLDialogElement','localStorage','sessionStorage'] as const) {
      setGlobal(name,name==='window'?dom.window:dom.window[name]);
    }
    setGlobal('IS_REACT_ACT_ENVIRONMENT',true);
    const originalFetch = globalThis.fetch;
    let visitWrites = 0, openWrites = 0;
    setGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input,init);
      const url = new URL(request.url);
      if (url.origin!=='http://localhost'||!url.pathname.startsWith('/api/')) return originalFetch(input,init);
      if (request.method==='POST'&&url.pathname.endsWith('/visits')) visitWrites++;
      if (request.method==='POST'&&url.searchParams.get('operation')==='OPEN') openWrites++;
      return worker.fetch(request.url,{method:request.method,headers:request.headers,
        ...(request.body?{body:await request.text()}:{})});
    });
    setApiBase('http://localhost');
    const container = dom.window.document.getElementById('root')!;
    const root = createRoot(container);
    try {
      for (const fixture of reopenFixtures) {
        const session: Session = {
          profile:{user:{id:G01_TEST_AUTH.superAdmin.userId,email:G01_TEST_AUTH.superAdmin.email,display_name:'Synthetic admin'},
            memberships:[{workspace_id:fixture.workspace,name:fixture.workspace,role:'super_admin'}]},
          workspaceId:fixture.workspace,token:async()=>superAdmin.slice(7),selectWorkspace(){},login:async()=>{},logout:async()=>{},invalidate(){},loading:false,error:'',
        };
        for (const surface of ['workflow','schedule']) {
          const date = fixture.kind==='TYPED'
            ? (surface==='workflow'?'2026-12-25':'2026-12-26')
            : (surface==='workflow'?'2026-12-27':'2026-12-28');
          const view = surface==='workflow' ? React.createElement(ManualWorkflowView,{
            entry:{source:'schedule',workspaceId:fixture.workspace,jobId:fixture.jobId,customerId:fixture.customerId,
              customerName:'Synthetic enquiry customer',enquiryId:fixture.enquiryId,date,time:'11:00'},
          }) : React.createElement(ScheduleView,{initialJobId:fixture.jobId,initialAppointment:{date,time:'11:00'}});
          await act(async()=>root.render(React.createElement(SessionContext.Provider,{value:session},
            React.createElement(CabmsProvider,{key:`${fixture.workspace}-${surface}-${fixture.kind}`,children:view}))));
          const save = () => Array.from(container.querySelectorAll('button')).find(button=>button.textContent?.trim()==='Save visit');
          await waitForReact(()=>assert.ok(save()&&!save()!.matches(':disabled')));
          const totalBefore=visitWrites;
          await act(async()=>save()!.form!.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true})));
          await waitForReact(()=>assert.equal(visitWrites,totalBefore+1,container.querySelector('[role=alert]')?.textContent??''));
          const receipt = db.prepare('SELECT count(*) n FROM compliance_visit_events WHERE workspace_id=? AND job_id=? AND starts_at=?')
            .bind(fixture.workspace,fixture.jobId,`${date}T01:00:00.000Z`);
          let persisted = 0;
          for (let retry=0; retry<30 && !persisted; retry++) {
            await act(async()=>{ persisted = await receipt.first<number>('n') ?? 0; });
            if (!persisted) await act(async()=>{ await new Promise(resolve=>setTimeout(resolve,40)); });
          }
          assert.equal(persisted,1,`${surface} ${fixture.kind} must persist the chosen appointment`);
          t.diagnostic(`${fixture.workspace} ${surface} rendered against real Worker/D1: ${fixture.kind} reopened and appointment saved`);
        }
      }
      assert.equal(openWrites,0,'reopening linked assigned jobs does not issue a second OPEN');
    } finally {
      await act(async()=>root.unmount());
      resetApiBase();
      dom.window.close();
      for (const [key,descriptor] of globals) {
        if (descriptor) Object.defineProperty(globalThis,key,descriptor);
        else Reflect.deleteProperty(globalThis,key);
      }
    }
  });
