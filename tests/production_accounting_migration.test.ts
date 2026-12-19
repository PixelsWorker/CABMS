import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createLocalD1Database, isDisposableInMemoryD1, type D1Database } from '../backend/db/d1.ts';
import { loadVerifiedMigrations, planLocalMigrations, runLocalMigrations } from '../backend/db/migrate.ts';
import { G01_TEST_AUTH, installG01TestAuthFixtures } from './support/g01SyntheticFixtures.ts';

const proposalFiles = [
  '../proposals/0033_google_gmail_transport.proposed.sql',
  '../proposals/0034_google_calendar_outbox.proposed.sql',
  '../proposals/0035_synthetic_document_preview_receipts.proposed.sql',
  '../proposals/0036_production_accounting_isolated.forward.sql',
];
const proposals = proposalFiles.map(file => readFileSync(new URL(file, import.meta.url), 'utf8'));
function closeDb(db: D1Database) {
  (db as D1Database & {getSqliteHandle(): {close(): void}}).getSqliteHandle().close();
}

async function baseSchema() {
  const db = createLocalD1Database();
  assert.equal(isDisposableInMemoryD1(db), true);
  await runLocalMigrations(db, {disposableTest: true});
  return db;
}

async function proposalBaseline0032() {
  const db = createLocalD1Database();
  assert.equal(isDisposableInMemoryD1(db), true);
  // The proposal tests exercise 0033–0036 themselves, so assemble a verified
  // registered prefix through 0032 rather than running the current full chain.
  const verified = loadVerifiedMigrations();
  const prefix = verified.filter(migration => migration.name < '0033_google_gmail_transport.sql');
  const {before, pair, after} = planLocalMigrations(prefix);
  for (const migration of before) await db.exec(migration.bytes.toString('utf8'));
  await db.exec(`BEGIN TRANSACTION;\n${pair[0].bytes.toString('utf8')}\n${pair[1].bytes.toString('utf8')}\nCOMMIT;`);
  for (const migration of after) await db.exec(migration.bytes.toString('utf8'));
  return db;
}

async function applyProposal(db: D1Database) {
  // Apply the owner-approved proposal sequence in numeric order; wrap each
  // migration atomically as Wrangler does, including the 0036 table rebuild.
  for (const [index, sql] of proposals.entries()) {
    await db.exec(index === proposals.length - 1 ? `BEGIN TRANSACTION;\n${sql}\nCOMMIT;` : sql);
  }
}

async function applyProductionProposal(db: D1Database) {
  await db.exec(`BEGIN TRANSACTION;\n${proposals[proposals.length - 1]}\nCOMMIT;`);
}

const PROD_COMPANY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TEST_UIDS = {
  customer: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  account: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  gst: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  gstFree: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
};
const TEST_NOW = '2026-12-14T00:00:00.000Z';

async function productionGrantFixture() {
  const db = await baseSchema();
  await applyProductionProposal(db);
  await installG01TestAuthFixtures(db);
  // 0037 retires singleton-era Super Admin authority; use a verified,
  // workspace-scoped Owner Admin for the production proposal fixture.
  const owner = G01_TEST_AUTH.ownerAdmin.userId;
  // Production workspace grants are approved independently for each workspace.
  // Seed the synthetic Owner Admin's scoped membership/approval rows explicitly.
  for (const workspaceId of ['smart_home','cctv']) {
    await db.prepare(`INSERT INTO workspace_memberships(id,workspace_id,user_id,role,created_at,updated_at,membership_status)
      VALUES(?,?,?,'owner_admin',?,?, 'ACTIVE')`).bind(`prod-owner-${workspaceId}`,workspaceId,owner,TEST_NOW,TEST_NOW).run();
    await db.prepare(`INSERT INTO privileged_identity_approvals(id,user_id,provider_id,provider_subject_id,workspace_id,role,granted_at,granted_by)
      VALUES(?,?,'firebase',?,?,'owner_admin',?,?)`).bind(`prod-approval-${workspaceId}`,owner,G01_TEST_AUTH.ownerAdmin.uid,workspaceId,TEST_NOW,'fixture').run();
  }
  await db.prepare(`UPDATE legal_issuers SET legal_issuer_name=?,abn=?,version=version+1,updated_at=?
    WHERE workspace_id='solarcell'`).bind('Shared MYOB Company Pty Ltd','12345678901',TEST_NOW).run();
  await db.prepare(`INSERT INTO accounting_production_company(singleton_id,company_guid,expected_company_name,
    legal_issuer_name,issuer_abn,identity_verified_by,identity_verified_at) VALUES(1,?,?,?,?,?,?)`)
    .bind(PROD_COMPANY,'Shared MYOB Company Pty Ltd','Shared MYOB Company Pty Ltd','12345678901',owner,TEST_NOW).run();
  for (const workspaceId of ['solarcell','smart_home','cctv']) {
    await db.prepare(`INSERT INTO accounting_production_workspaces(workspace_id,company_singleton_id,enabled,authorized_by,authorized_at)
      VALUES(?,1,1,?,?)`).bind(workspaceId,owner,TEST_NOW).run();
  }
  const issuer = await db.prepare("SELECT id,version FROM legal_issuers WHERE workspace_id='solarcell'")
    .first<{id: string; version: number}>();
  assert.ok(issuer);
  await db.prepare(`INSERT INTO accounting_invoice_policy(workspace_id,company_guid,legal_issuer_id,legal_issuer_version,
    issuer_abn,timezone,due_days,sales_account_uid,gst_tax_code_uid,gst_free_tax_code_uid,version,enabled,approved_by,approved_at)
    VALUES('solarcell',?,?,?,?,?,?,?,?,?,1,1,?,?)`)
    .bind(PROD_COMPANY,issuer.id,issuer.version,'12345678901','Australia/Brisbane',14,TEST_UIDS.account,TEST_UIDS.gst,
      TEST_UIDS.gstFree,owner,TEST_NOW).run();

  const policy = await db.prepare(`SELECT p.id,p.job_type_id,t.workspace_id,t.brand_id FROM job_type_compliance_policies p
    JOIN job_types t ON t.id=p.job_type_id WHERE t.workspace_id='solarcell' AND p.status='PUBLISHED' LIMIT 1`)
    .first<{id: string; job_type_id: string; workspace_id: string; brand_id: string}>();
  assert.ok(policy);
  const jobTriggers = await db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='compliance_jobs'")
    .all<{name: string}>();
  const dropJobTriggers = jobTriggers.results.map(({name}) => `DROP TRIGGER "${name.replaceAll('"','""')}";`).join('\n');
  await db.exec(`DROP TRIGGER accounting_invoice_scope; ${dropJobTriggers}`);
  const jobId = 'job-production-grant-fixture';
  const customerId = 'customer-production-grant-fixture';
  await db.prepare(`INSERT INTO customers(id,workspace_id,myob_customer_id,name,contact_person,email,sync_status,created_at,updated_at)
    VALUES(?,?,?,'Synthetic production grant customer','Test operator','grant@example.invalid','PENDING',?,?)`)
    .bind(customerId,policy.workspace_id,'myob-customer-grant',TEST_NOW,TEST_NOW).run();
  const operationId = 'operation-production-grant-fixture';
  await db.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint)
    VALUES(?,?,?,'CREATE',?,0,?)`).bind(operationId,policy.workspace_id,owner,jobId,'a'.repeat(64)).run();
  await db.prepare(`INSERT INTO compliance_jobs(id,workspace_id,job_type_id,policy_id,title,operation_id,brand_id)
    VALUES(?,?,?,?,?,?,?)`).bind(jobId,policy.workspace_id,policy.job_type_id,policy.id,'Synthetic grant fixture',operationId,policy.brand_id).run();
  const invoiceId = 'invoice-production-grant-fixture';
  await db.prepare(`INSERT INTO accounting_invoices(id,workspace_id,job_id,customer_id,company_guid,customer_uid,
    provider_mode,quote_id,job_policy_id,configuration_version,direct_price_version,reference,snapshot_json,status,version,
    created_at,updated_at,updated_by) VALUES(?,?,?,?,?,?,'production',NULL,?,1,1,?,?,'DRAFT',1,?,?,?)`)
    .bind(invoiceId,policy.workspace_id,jobId,customerId,PROD_COMPANY,TEST_UIDS.customer,policy.id,
      'CABMS-PROD-GRANT-FIXTURE','{"brand":"solarcell"}',TEST_NOW,TEST_NOW,owner).run();
  await db.exec('CREATE TRIGGER accounting_invoice_scope BEFORE INSERT ON accounting_invoices BEGIN SELECT RAISE(ABORT,"TEST_SOURCE_GUARD"); END;');
  return {db, owner, workspaceId: policy.workspace_id, jobId, invoiceId};
}

async function insertProductionGrant(db: D1Database, input: {
  id: string; workspaceId: string; jobId: string; invoiceId: string; owner: string; financialRevision?: number;
}) {
  return db.prepare(`INSERT INTO accounting_production_write_grants(id,workspace_id,company_singleton_id,invoice_id,job_id,
    configuration_version,financial_revision,operation,authorized_by,authorized_at,expires_at)
    VALUES(?,?,1,?,?,1,?,'issue_invoice',?,?,?)`)
    .bind(input.id,input.workspaceId,input.invoiceId,input.jobId,input.financialRevision ?? 1,
      input.owner,TEST_NOW,'2026-12-15T00:00:00.000Z').run();
}

async function claimProductionInvoice(db: D1Database, input: {invoiceId: string; grantId: string; owner: string; version: number; at?: string}) {
  return db.prepare(`UPDATE accounting_invoices SET status='SUBMITTING',production_write_grant_id=?,claimed_at=?,
      updated_at=?,updated_by=?,version=version+1,submission_proof=NULL,issue_code=NULL
    WHERE id=? AND status='DRAFT' AND version=?`)
    .bind(input.grantId,input.at ?? TEST_NOW,input.at ?? TEST_NOW,input.owner,input.invoiceId,input.version).run();
}

test('proposal sequence 0033-0036 applies on a fresh disposable 0032 schema', async () => {
  const db = await proposalBaseline0032();
  try {
    await applyProposal(db);
    const mode = await db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='accounting_invoices'")
      .first<{sql: string}>();
    assert.match(mode?.sql ?? '', /'production'/);
    assert.equal(await db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='accounting_production_write_grants'")
      .first<number>('n'), 1);
    assert.equal((await db.prepare('PRAGMA foreign_key_check').all()).results.length, 0);
  } finally {
    closeDb(db);
  }
});

test('proposal sequence 0033-0036 preserves invoice and append-only history on upgrade', async () => {
  const db = await proposalBaseline0032();
  try {
    const policy = await db.prepare(`SELECT p.id,p.job_type_id,t.workspace_id FROM job_type_compliance_policies p
      JOIN job_types t ON t.id=p.job_type_id WHERE p.status='PUBLISHED' LIMIT 1`)
      .first<{id: string; job_type_id: string; workspace_id: string}>();
    const actor = await db.prepare('SELECT id FROM users LIMIT 1').first<{id: string}>();
    assert.ok(policy && actor, '0032 synthetic baseline must provide policy and actor fixtures');
    // Bypass business validation only while constructing synthetic history;
    // retain SQLite foreign-key enforcement during the table rebuild.
    const jobTriggers = await db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='compliance_jobs'")
      .all<{name: string}>();
    const dropJobTriggers = jobTriggers.results.map(({name}) => `DROP TRIGGER "${name.replaceAll('"','""')}";`).join('\n');
    await db.exec(`DROP TRIGGER accounting_invoice_scope; ${dropJobTriggers}`);
    const jobId = 'job-synthetic-upgrade';
    const customerId = 'customer-synthetic-upgrade';
    await db.prepare(`INSERT INTO customers(id,workspace_id,myob_customer_id,name,contact_person,email,sync_status,created_at,updated_at)
      VALUES(?,?,?,'Synthetic upgrade customer','Test operator','upgrade@example.invalid','PENDING',?,?)`)
      .bind(customerId,policy.workspace_id,'myob-customer-upgrade','2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z').run();
    const operationId = 'operation-synthetic-upgrade';
    await db.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint)
      VALUES(?,?,?,'CREATE',?,0,?)`).bind(operationId,policy.workspace_id,actor.id,jobId,'a'.repeat(64)).run();
    await db.prepare(`INSERT INTO compliance_jobs(id,workspace_id,job_type_id,policy_id,title,operation_id)
      VALUES(?,?,?,?,?,?)`).bind(jobId,policy.workspace_id,policy.job_type_id,policy.id,'Synthetic upgrade job',operationId).run();
    await db.prepare(`INSERT INTO accounting_invoices(id,workspace_id,job_id,customer_id,company_guid,customer_uid,
      provider_mode,quote_id,job_policy_id,configuration_version,direct_price_version,reference,snapshot_json,status,version,
      created_at,updated_at,updated_by) VALUES(?,?,?,?,?,?,'sandbox',NULL,?,1,1,?,?,'DRAFT',1,?,?,?)`)
      .bind('invoice-synthetic',policy.workspace_id,jobId,customerId,
        '11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222',
        policy.id,'CABMS-QA-synthetic','{"brand":"synthetic"}',
        '2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z',actor.id).run();
    await db.prepare(`INSERT INTO accounting_invoice_attempts(workspace_id,invoice_id,claim_version,financial_revision,actor_id,claimed_at)
      VALUES(?,?,?,?,?,?)`).bind(policy.workspace_id,'invoice-synthetic',2,1,actor.id,'2026-12-01T00:01:00.000Z').run();
    await db.prepare(`INSERT INTO accounting_invoice_attempt_outcomes(workspace_id,invoice_id,claim_version,outcome,proof,issue_code,actor_id,settled_at)
      VALUES(?,?,?,'UNCERTAIN',NULL,'PROVIDER_OUTCOME_UNVERIFIED',?,?)`)
      .bind(policy.workspace_id,'invoice-synthetic',2,actor.id,'2026-12-01T00:02:00.000Z').run();
    const preMigrationForeignKeys = await db.prepare('PRAGMA foreign_key_check').all();
    assert.deepEqual(preMigrationForeignKeys.results, [], 'synthetic upgrade fixture has valid baseline foreign keys');

    await applyProposal(db);
    const row = await db.prepare('SELECT provider_mode,production_write_grant_id,status FROM accounting_invoices WHERE id=?')
      .bind('invoice-synthetic').first<{provider_mode: string; production_write_grant_id: string | null; status: string}>();
    assert.equal(row?.provider_mode, 'sandbox');
    assert.equal(row?.production_write_grant_id, null);
    assert.equal(row?.status, 'DRAFT');
    assert.equal(await db.prepare('SELECT count(*) AS n FROM accounting_invoice_events WHERE invoice_id=?')
      .bind('invoice-synthetic').first<number>('n'), 1);
    assert.equal(await db.prepare('SELECT count(*) AS n FROM accounting_invoice_revisions WHERE invoice_id=?')
      .bind('invoice-synthetic').first<number>('n'), 1);
    assert.equal(await db.prepare('SELECT count(*) AS n FROM accounting_invoice_attempts WHERE invoice_id=?')
      .bind('invoice-synthetic').first<number>('n'), 1);
    assert.equal(await db.prepare('SELECT count(*) AS n FROM accounting_invoice_attempt_outcomes WHERE invoice_id=?')
      .bind('invoice-synthetic').first<number>('n'), 1);
    assert.equal((await db.prepare('PRAGMA foreign_key_check').all()).results.length, 0);
  } finally {
    closeDb(db);
  }
});

test('recovered production draft consumes a new revision-bound grant and preserves the old grant', async () => {
  const {db,owner,workspaceId,jobId,invoiceId} = await productionGrantFixture();
  try {
    await insertProductionGrant(db,{id:'grant-revision-1',workspaceId,jobId,invoiceId,owner,financialRevision:1});
    await claimProductionInvoice(db,{invoiceId,grantId:'grant-revision-1',owner,version:1});
    await db.prepare(`UPDATE accounting_invoices SET status='REJECTED',issue_code='INVALID_REQUEST',
      submission_proof='MYOB_HTTP_400_REQUIRED',updated_at=?,updated_by=?,version=version+1
      WHERE id=? AND status='SUBMITTING'`).bind(TEST_NOW,owner,invoiceId).run();
    await db.prepare(`UPDATE accounting_invoices SET status='DRAFT',financial_revision=2,recovery_reason='Definitive non-delivery',
      submission_proof=NULL,issue_code=NULL,claimed_at=NULL,updated_at=?,updated_by=?,version=version+1
      WHERE id=? AND status='REJECTED'`).bind(TEST_NOW,owner,invoiceId).run();

    await insertProductionGrant(db,{id:'grant-revision-2',workspaceId,jobId,invoiceId,owner,financialRevision:2});
    await claimProductionInvoice(db,{invoiceId,grantId:'grant-revision-2',owner,version:4,at:'2026-12-14T00:05:00.000Z'});
    const grants = await db.prepare(`SELECT id,financial_revision,consumed_at,consumed_invoice_id
      FROM accounting_production_write_grants ORDER BY id`).all<{
        id: string; financial_revision: number; consumed_at: string | null; consumed_invoice_id: string | null;
      }>();
    assert.equal(grants.results.length,2);
    assert.deepEqual(grants.results.map(row=>row.id),['grant-revision-1','grant-revision-2']);
    assert.ok(grants.results.every(row=>row.consumed_at && row.consumed_invoice_id===invoiceId));
    assert.deepEqual(grants.results.map(row=>row.financial_revision),[1,2]);
    await assert.rejects(db.prepare(`UPDATE accounting_production_write_grants SET consumed_at=NULL,consumed_invoice_id=NULL
      WHERE id='grant-revision-1'`).run());
    const invoice = await db.prepare('SELECT production_write_grant_id,status,financial_revision FROM accounting_invoices WHERE id=?')
      .bind(invoiceId).first<{production_write_grant_id: string; status: string; financial_revision: number}>();
    assert.equal(invoice?.production_write_grant_id,'grant-revision-2');
    assert.equal(invoice?.status,'SUBMITTING');
    assert.equal(invoice?.financial_revision,2);
  } finally {
    closeDb(db);
  }
});

test('production grant insert rejects a mismatched financial revision', async () => {
  const {db,owner,workspaceId,jobId,invoiceId} = await productionGrantFixture();
  try {
    await assert.rejects(insertProductionGrant(db,{id:'grant-wrong-revision',workspaceId,jobId,invoiceId,owner,financialRevision:2}));
    assert.equal(await db.prepare('SELECT count(*) AS n FROM accounting_production_write_grants')
      .first<number>('n'),0);
  } finally {
    closeDb(db);
  }
});

test('production claim rejects a grant made stale by a later invoice revision', async () => {
  const {db,owner,workspaceId,jobId,invoiceId} = await productionGrantFixture();
  try {
    await insertProductionGrant(db,{id:'grant-stale-revision',workspaceId,jobId,invoiceId,owner,financialRevision:1});
    // Simulate a stale concurrent state transition after grant issuance. The
    // application transition guard is bypassed only to exercise the claim-time
    // revalidation independently of grant-insert validation.
    await db.exec('DROP TRIGGER accounting_invoice_update;');
    await db.prepare('UPDATE accounting_invoices SET financial_revision=2,version=version+1,updated_at=?,updated_by=? WHERE id=?')
      .bind(TEST_NOW,owner,invoiceId).run();
    await assert.rejects(claimProductionInvoice(db,{invoiceId,grantId:'grant-stale-revision',owner,version:2}));
    assert.equal(await db.prepare("SELECT consumed_at FROM accounting_production_write_grants WHERE id='grant-stale-revision'")
      .first('consumed_at'),null);
  } finally {
    closeDb(db);
  }
});

test('production claim revalidates revoked owner approval and disabled workspace', async t => {
  await t.test('revoked owner permission', async () => {
    const {db,owner,workspaceId,jobId,invoiceId} = await productionGrantFixture();
    try {
      await insertProductionGrant(db,{id:'grant-revoked',workspaceId,jobId,invoiceId,owner});
      await db.prepare(`UPDATE privileged_identity_approvals SET revoked_at=?,revoked_by=?
        WHERE workspace_id=? AND user_id=? AND role='owner_admin' AND revoked_at IS NULL`)
        .bind(TEST_NOW,'test-revoker',workspaceId,owner).run();
      await assert.rejects(claimProductionInvoice(db,{invoiceId,grantId:'grant-revoked',owner,version:1}));
      assert.equal(await db.prepare("SELECT consumed_at FROM accounting_production_write_grants WHERE id='grant-revoked'")
        .first('consumed_at'),null);
    } finally {
      closeDb(db);
    }
  });
  await t.test('disabled production workspace', async () => {
    const {db,owner,workspaceId,jobId,invoiceId} = await productionGrantFixture();
    try {
      await insertProductionGrant(db,{id:'grant-disabled-workspace',workspaceId,jobId,invoiceId,owner});
      await db.prepare('UPDATE accounting_production_workspaces SET enabled=0 WHERE workspace_id=?').bind(workspaceId).run();
      await assert.rejects(claimProductionInvoice(db,{invoiceId,grantId:'grant-disabled-workspace',owner,version:1}));
      assert.equal(await db.prepare("SELECT consumed_at FROM accounting_production_write_grants WHERE id='grant-disabled-workspace'")
        .first('consumed_at'),null);
    } finally {
      closeDb(db);
    }
  });
});

test('uncertain production invoices cannot change or reuse a consumed grant', async () => {
  const {db,owner,workspaceId,jobId,invoiceId} = await productionGrantFixture();
  try {
    await insertProductionGrant(db,{id:'grant-uncertain',workspaceId,jobId,invoiceId,owner});
    await claimProductionInvoice(db,{invoiceId,grantId:'grant-uncertain',owner,version:1});
    await db.prepare(`UPDATE accounting_invoices SET status='UNCERTAIN',issue_code='PROVIDER_OUTCOME_UNVERIFIED',
      updated_at=?,updated_by=?,version=version+1 WHERE id=? AND status='SUBMITTING'`).bind(TEST_NOW,owner,invoiceId).run();
    await assert.rejects(db.prepare(`UPDATE accounting_invoices SET production_write_grant_id='grant-replacement',
      version=version+1,updated_at=?,updated_by=? WHERE id=? AND status='UNCERTAIN'`).bind(TEST_NOW,owner,invoiceId).run());
    await assert.rejects(insertProductionGrant(db,{id:'grant-after-uncertain',workspaceId,jobId,invoiceId,owner}));
    assert.ok(await db.prepare("SELECT consumed_at FROM accounting_production_write_grants WHERE id='grant-uncertain'")
      .first('consumed_at'));
  } finally {
    closeDb(db);
  }
});

test('issued production invoices cannot change their consumed grant', async () => {
  const {db,owner,workspaceId,jobId,invoiceId} = await productionGrantFixture();
  try {
    await insertProductionGrant(db,{id:'grant-issued',workspaceId,jobId,invoiceId,owner});
    await claimProductionInvoice(db,{invoiceId,grantId:'grant-issued',owner,version:1});
    await db.prepare(`UPDATE accounting_invoices SET status='ISSUED',provider_receipt_json=?,
      updated_at=?,updated_by=?,version=version+1 WHERE id=? AND status='SUBMITTING'`)
      .bind('{"uid":"ffffffff-ffff-4fff-8fff-ffffffffffff"}',TEST_NOW,owner,invoiceId).run();
    await assert.rejects(db.prepare(`UPDATE accounting_invoices SET production_write_grant_id='grant-replacement',
      version=version+1,updated_at=?,updated_by=? WHERE id=? AND status='ISSUED'`).bind(TEST_NOW,owner,invoiceId).run());
    const invoice = await db.prepare('SELECT status,production_write_grant_id FROM accounting_invoices WHERE id=?')
      .bind(invoiceId).first<{status: string; production_write_grant_id: string}>();
    assert.equal(invoice?.status,'ISSUED');
    assert.equal(invoice?.production_write_grant_id,'grant-issued');
    assert.ok(await db.prepare("SELECT consumed_at FROM accounting_production_write_grants WHERE id='grant-issued'")
      .first('consumed_at'));
  } finally {
    closeDb(db);
  }
});
