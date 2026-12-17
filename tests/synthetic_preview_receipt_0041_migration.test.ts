import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createLocalD1Database, type LocalD1Database } from '../backend/db/d1.ts';

const sql = (name: string) => readFileSync(resolve(process.cwd(), name), 'utf8');
const receiptNames = [
  'preview_id','workspace_id','job_id','occurrence_key','answer_version','template_revision_id','document_type_id',
  'idempotency_key','issuer_label','source_sha256','content_sha256','private_object_key','byte_length','state',
  'created_by','created_at_ms','retention_policy','retention_until_ms',
].join(',');

async function base(db: LocalD1Database) {
  await db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE workspaces(id TEXT PRIMARY KEY);
    CREATE TABLE users(id TEXT PRIMARY KEY);
    CREATE TABLE template_revisions(id TEXT PRIMARY KEY,status TEXT NOT NULL,template_id TEXT NOT NULL,version TEXT NOT NULL,content TEXT NOT NULL);
    CREATE TABLE document_templates(id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL,status TEXT NOT NULL,name TEXT NOT NULL);
    CREATE TABLE template_revision_output(revision_id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL,category TEXT NOT NULL,linked_form_revision_id TEXT,document_type_id TEXT NOT NULL);
    CREATE TABLE document_type_catalog(id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL,status TEXT NOT NULL,code TEXT NOT NULL,title TEXT NOT NULL,UNIQUE(workspace_id,id));
    CREATE TABLE compliance_jobs(workspace_id TEXT NOT NULL,id TEXT NOT NULL,status TEXT NOT NULL,PRIMARY KEY(workspace_id,id));
    CREATE TABLE compliance_signoffs(workspace_id TEXT NOT NULL,job_id TEXT NOT NULL,occurrence_key TEXT NOT NULL,answer_version INTEGER NOT NULL,digest TEXT NOT NULL,snapshot_json TEXT NOT NULL,PRIMARY KEY(workspace_id,job_id,occurrence_key,answer_version));
    INSERT INTO users VALUES('owner');`);
}

async function seedSource(db: LocalD1Database, workspace: string, code: string) {
  const key = `${workspace}-${code.toLowerCase()}`;
  await db.exec(`INSERT OR IGNORE INTO workspaces VALUES('${workspace}')`);
  await db.prepare('INSERT INTO document_type_catalog VALUES(?,?,?,?,?)').bind(`doc-${key}`, workspace, 'PUBLISHED', code, code).run();
  await db.prepare('INSERT INTO document_templates VALUES(?,?,?,?)').bind(`tpl-${key}`, workspace, 'ACTIVE', code).run();
  await db.prepare('INSERT INTO template_revisions VALUES(?,?,?,?,?)').bind(`rev-${key}`, 'PUBLISHED', `tpl-${key}`, 'v1', code).run();
  await db.prepare('INSERT INTO template_revision_output VALUES(?,?,?,?,?)').bind(`rev-${key}`, workspace, 'Compliance', `form-${key}`, `doc-${key}`).run();
  await db.prepare('INSERT INTO compliance_jobs VALUES(?,?,?)').bind(workspace, `job-${key}`, 'COMPLETED').run();
  await db.prepare('INSERT INTO compliance_signoffs VALUES(?,?,?,?,?,?)').bind(workspace, `job-${key}`, `occ-${key}`, 1, 'a'.repeat(64), '{}').run();
  return { workspace, code, job: `job-${key}`, occurrence: `occ-${key}`, revision: `rev-${key}`, docType: `doc-${key}` };
}

async function insertReceipt(db: LocalD1Database, source: Awaited<ReturnType<typeof seedSource>>, policy: string,
  retentionDelta: number, id: string) {
  const now = 1000;
  await db.prepare(`INSERT INTO synthetic_document_preview_receipts (${receiptNames})
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(id, source.workspace, source.job, source.occurrence, 1,
    source.revision, source.docType, `${id}-idempotency-key`, 'SYNTHETIC TEST ISSUER (NO LEGAL ENTITY)',
    'b'.repeat(64), 'c'.repeat(64), `private/synthetic-document-previews/${id}.pdf`, 512, 'RESERVED',
    'owner', now, policy, now + retentionDelta).run();
}

async function migrationScenario(hasLegacyTable: boolean) {
  const db = createLocalD1Database() as LocalD1Database;
  try {
    await base(db);
    const legacy = await Promise.all([
      seedSource(db, 'solarcell', 'COTC'), seedSource(db, 'solarcell', 'TCA2'), seedSource(db, 'solarcell', 'TCA1'),
    ]);
    if (hasLegacyTable) {
      await db.exec(sql('proposals/0035_synthetic_document_preview_receipts.proposed.sql'));
      await insertReceipt(db, legacy[0], 'COTC_MINIMUM_5_YEARS', 157766400000, 'existing-cotc');
      await insertReceipt(db, legacy[1], 'TCA2_MINIMUM_12_MONTHS', 31536000000, 'existing-tca2');
      await insertReceipt(db, legacy[2], 'DEFAULT_1_YEAR', 31536000000, 'existing-default');
    }
    const before = hasLegacyTable
      ? (await db.prepare(`SELECT ${receiptNames} FROM synthetic_document_preview_receipts ORDER BY preview_id`).all()).results
      : [];
    await db.exec(sql('proposals/0041_synthetic_preview_job_record_retention.proposed.sql'));
    const after = (await db.prepare(`SELECT ${receiptNames} FROM synthetic_document_preview_receipts ORDER BY preview_id`).all()).results;
    assert.deepEqual(after, before, 'copy/rebuild preserves every pre-existing receipt column and row');
    assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, [],
      'migration leaves no foreign-key violations');
    const indexes = (await db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='synthetic_document_preview_receipts'").all<{name:string}>()).results.map(row => row.name);
    assert.ok(indexes.includes('synthetic_preview_job_history'));
    const triggers = (await db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='synthetic_document_preview_receipts'").all<{name:string}>()).results.map(row => row.name).sort();
    assert.deepEqual(triggers, ['synthetic_preview_insert_guard','synthetic_preview_no_delete','synthetic_preview_state_transition']);
    if (hasLegacyTable) {
      await db.prepare("UPDATE synthetic_document_preview_receipts SET state='READY_FOR_TEST_DELIVERY' WHERE preview_id='existing-cotc'").run();
      await assert.rejects(() => db.prepare("UPDATE synthetic_document_preview_receipts SET source_sha256=? WHERE preview_id='existing-cotc'").bind('d'.repeat(64)).run(),
        /SYNTHETIC_PREVIEW_RECEIPT_IMMUTABLE/);
      await assert.rejects(() => db.prepare("DELETE FROM synthetic_document_preview_receipts WHERE preview_id='existing-cotc'").run(),
        /SYNTHETIC_PREVIEW_RECEIPT_IMMUTABLE/);
    }

    const jsa = await seedSource(db, 'smart_home', 'JSA');
    const smoke = await seedSource(db, 'cctv', 'SMOKE_ALARM');
    await insertReceipt(db, jsa, 'GENERAL_JOB_RECORD_MINIMUM_5_YEARS', 157766400000, 'new-jsa');
    await insertReceipt(db, smoke, 'GENERAL_JOB_RECORD_MINIMUM_5_YEARS', 157766400000, 'new-smoke');
    await insertReceipt(db, legacy[0], 'COTC_MINIMUM_5_YEARS', 157766400000, 'new-cotc');
    await insertReceipt(db, legacy[1], 'TCA2_MINIMUM_12_MONTHS', 31536000000, 'new-tca2');
    await insertReceipt(db, legacy[2], 'DEFAULT_1_YEAR', 31536000000, 'new-default');
    await assert.rejects(() => insertReceipt(db, jsa, 'DEFAULT_1_YEAR', 31536000000, 'bad-jsa-default'), /SYNTHETIC_PREVIEW_SOURCE_UNAVAILABLE/);
    await assert.rejects(() => insertReceipt(db, smoke, 'DEFAULT_1_YEAR', 31536000000, 'bad-smoke-default'), /SYNTHETIC_PREVIEW_SOURCE_UNAVAILABLE/);

    const jsaTooShort = await seedSource(db, 'solarcell', 'JSA');
    await assert.rejects(() => insertReceipt(db, jsaTooShort, 'GENERAL_JOB_RECORD_MINIMUM_5_YEARS', 31536000000, 'bad-jsa-retention'), /SYNTHETIC_PREVIEW_SOURCE_UNAVAILABLE/);
    await assert.rejects(() => insertReceipt(db, jsaTooShort, 'GENERAL_JOB_RECORD_MINIMUM_5_YEARS', 158112000001, 'bad-jsa-retention-max'), /CHECK constraint failed/);
    await assert.rejects(() => insertReceipt(db, legacy[0], 'DEFAULT_1_YEAR', 31536000000, 'bad-cotc-default'), /SYNTHETIC_PREVIEW_SOURCE_UNAVAILABLE/);
    const wrongCode = await seedSource(db, 'cctv', 'TCA1');
    await assert.rejects(() => insertReceipt(db, wrongCode, 'GENERAL_JOB_RECORD_MINIMUM_5_YEARS', 157766400000, 'bad-tca1-general'), /SYNTHETIC_PREVIEW_SOURCE_UNAVAILABLE/);
    assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, []);
  } finally {
    db.getSqliteHandle().close();
  }
}

test('0041 receipt guard upgrade preserves existing 0035 data and supports absent-table clean schema', async t => {
  await t.test('existing 0035 receipt table and rows', async () => migrationScenario(true));
  await t.test('receipt table absent on clean schema', async () => migrationScenario(false));
});
