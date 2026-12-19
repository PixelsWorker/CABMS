import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { G01_MIGRATION_MANIFEST } from '../../backend/db/migrate.ts';
import type { D1Database } from '../../backend/db/d1.ts';
import { G01_TEST_AUTH, installG01TestAuthFixtures } from '../support/g01SyntheticFixtures.ts';
import { createFirebaseFixture } from '../support/firebaseTokens.ts';

const { createTestHarness } = createRequire(import.meta.url)('wrangler');
const quoteFirstMigration = '0039_quote_first_job_conversion.sql';

function normalizeSql(sql: string | null): string {
  return (sql ?? '').replace(/\s+/g, ' ').trim().replace(/;$/, '');
}

async function rows(db: D1Database, table: string): Promise<string[]> {
  const result = await db.prepare(`SELECT * FROM "${table}"`).all<Record<string, unknown>>();
  return result.results.map(row => JSON.stringify(row)).sort();
}

async function dispatchSchemaObjects(db: D1Database): Promise<Record<string, string>> {
  const result = await db.prepare(`
    SELECT type, name, sql FROM sqlite_master
    WHERE sql IS NOT NULL
      AND ((type='index' AND tbl_name='quotation_dispatch_operations')
        OR (type='trigger' AND tbl_name IN ('quotation_dispatch_operations','quotation_dispatch_reconciliations')))
    ORDER BY type, name
  `).all<{ type: string; name: string; sql: string }>();
  return Object.fromEntries(result.results.map(row => [`${row.type}:${row.name}`, normalizeSql(row.sql)]));
}

test('0039 preserves quote dispatch, reconciliation schema and records while making quote jobs optional', { timeout: 120_000 }, async t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'cabms-quote-first-migration-d1-'));
  const migrationsDir = path.join(directory, 'migrations');
  mkdirSync(migrationsDir);
  const allMigrations = G01_MIGRATION_MANIFEST.map(([name]) => ({ name, bytes: readFileSync(path.resolve('migrations', name)) }));
  const quoteMigration = allMigrations.find(migration => migration.name === quoteFirstMigration);
  assert.ok(quoteMigration, '0039 is registered and present');
  for (const migration of allMigrations.filter(item => item.name !== quoteFirstMigration)) {
    writeFileSync(path.join(migrationsDir, migration.name), migration.bytes);
  }

  const runId = randomUUID();
  const workerName = `cabms-quote-first-migration-${runId}`;
  const identity = await createFirebaseFixture();
  const configPath = path.join(directory, 'wrangler.json');
  writeFileSync(configPath, JSON.stringify({
    name: workerName,
    main: path.resolve('tests/support/worker.ts'),
    compatibility_date: '2026-10-28',
    compatibility_flags: ['nodejs_compat'],
    d1_databases: [{ binding: 'DB', database_name: workerName, database_id: runId, migrations_dir: migrationsDir }],
    vars: {
      ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test', TEST_PUBLIC_JWKS: JSON.stringify(identity.jwks()),
      TEST_RUN_ID: runId, TEST_SETUP_SECRET: randomUUID(),
    },
  }));

  const harness = createTestHarness({ workers: [{ configPath }] });
  t.after(async () => {
    await harness.close();
    const resolved = realpathSync(directory);
    assert.equal(path.dirname(resolved), realpathSync(tmpdir()));
    assert.match(path.basename(resolved), /^cabms-quote-first-migration-d1-/);
    rmSync(resolved, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });

  await harness.listen();
  const worker = harness.getWorker(workerName);
  await worker.applyD1Migrations('DB');
  const db = (await worker.getEnv()).DB as D1Database;
  await installG01TestAuthFixtures(db);

  const now = '2026-12-17T09:00:00.000Z';
  const customerId = `customer-${runId}`;
  await db.batch([
    db.prepare(`INSERT INTO customers(id,workspace_id,myob_customer_id,name,contact_person,email,billing_address,sync_status,created_at,updated_at)
      VALUES(?,'solarcell',?,'Synthetic migration customer','Synthetic migration customer','migration@example.invalid','','SYNCED',?,?)`)
      .bind(customerId, `SYNTHETIC-${customerId}`, now, now),
    db.prepare(`INSERT INTO customer_brand_affiliations(customer_id,workspace_id,brand_id,created_at)
      VALUES(?,'solarcell','solarcell',?)`).bind(customerId, now),
  ]);
  const ownerToken = `Bearer ${await identity.token(G01_TEST_AUTH.ownerAdmin.uid, G01_TEST_AUTH.ownerAdmin.email)}`;
  const jobResponse = await worker.fetch('http://localhost/api/v1/workspaces/solarcell/compliance-jobs', {
    method: 'POST',
    headers: { Authorization: ownerToken, 'Content-Type': 'application/json', 'Idempotency-Key': `job-create-${runId}` },
    body: JSON.stringify({
      title: 'Migration fixture job', job_type_id: 'jt-solar-service', expected_policy_id: 'pol-solar-service-v1',
      customer_name: 'Synthetic migration customer', site_address: '1 Synthetic Road', billing_customer_id: customerId,
    }),
  });
  assert.equal(jobResponse.status, 201, await jobResponse.clone().text());
  const jobId = (await jobResponse.json() as { job_id: string }).job_id;

  await db.batch([
    db.prepare(`INSERT INTO quotations(id,workspace_id,job_id,customer_id,brand_id,title,subtotal_cents,gst_cents,total_cents,
      acceptance_status,created_by,updated_by,created_at,updated_at,supersedes_quote_id)
      VALUES('q-migration-source','solarcell',?,NULL,'solarcell','Synthetic quote source',10000,1000,11000,'SENT',?,?,?, ?,NULL)`)
      .bind(jobId, G01_TEST_AUTH.officeStaff.userId, G01_TEST_AUTH.officeStaff.userId, now, now),
    db.prepare(`INSERT INTO quotations(id,workspace_id,job_id,customer_id,brand_id,title,subtotal_cents,gst_cents,total_cents,
      acceptance_status,created_by,updated_by,created_at,updated_at,supersedes_quote_id)
      VALUES('q-migration-revision','solarcell',?,NULL,'solarcell','Synthetic quote revision',12000,1200,13200,'DRAFT',?,?,?, ?, 'q-migration-source')`)
      .bind(jobId, G01_TEST_AUTH.officeStaff.userId, G01_TEST_AUTH.officeStaff.userId, now, now),
    db.prepare(`INSERT INTO quotation_line_items(id,workspace_id,quote_id,line_order,description,quantity,unit_price_cents,total_cents)
      VALUES('qli-migration','solarcell','q-migration-revision',1,'Synthetic item',1,12000,12000)`),
    db.prepare(`INSERT INTO quotation_follow_ups(id,workspace_id,quote_id,stage,scheduled_date,status,created_at,updated_at)
      VALUES('qfu-migration','solarcell','q-migration-source','STAGE_1_COURTESY','2026-12-20','SCHEDULED',?,?)`).bind(now, now),
    db.prepare(`INSERT INTO quotation_events(id,workspace_id,quote_id,event_type,actor_user_id,actor_name,request_id,details_json,created_at)
      VALUES('qevt-migration','solarcell','q-migration-source','SENT',?,'Synthetic operator','req-migration','{}',?)`)
      .bind(G01_TEST_AUTH.officeStaff.userId, now),
    db.prepare(`INSERT INTO quotation_dispatch_operations(workspace_id,quote_id,operation_id,action,payload_hash,actor_user_id,
      request_id,delivery_id,phase,transport,created_at,updated_at)
      VALUES('solarcell','q-migration-source','dispatch-migration','SEND',?,?,'req-dispatch-migration',NULL,'SENT','SMTP',?,?)`)
      .bind('b'.repeat(64), G01_TEST_AUTH.officeStaff.userId, now, now),
    db.prepare(`INSERT INTO quotation_dispatch_reconciliations(id,workspace_id,quote_id,operation_id,historical_reference,
      actor_user_id,outcome,evidence_reference,request_id,created_at)
      VALUES('qrec-migration','solarcell','q-migration-source','dispatch-migration',NULL,?,'SENT','synthetic evidence','req-reconcile-migration',?)`)
      .bind(G01_TEST_AUTH.ownerAdmin.userId, now),
  ]);

  const preservedTables = [
    'quotations', 'quotation_line_items', 'quotation_follow_ups', 'quotation_events',
    'quotation_dispatch_operations', 'quotation_dispatch_reconciliations',
  ];
  const beforeRows = Object.fromEntries(await Promise.all(preservedTables.map(async table => [table, await rows(db, table)])));
  const beforeDispatchSchema = await dispatchSchemaObjects(db);
  assert.equal(beforeRows.quotation_dispatch_operations.length, 1);
  assert.equal(beforeRows.quotation_dispatch_reconciliations.length, 1);

  writeFileSync(path.join(migrationsDir, quoteMigration.name), quoteMigration.bytes);
  await worker.applyD1Migrations('DB');

  const afterRows = Object.fromEntries(await Promise.all(preservedTables.map(async table => [table, await rows(db, table)])));
  assert.deepEqual(afterRows, beforeRows, 'all quotation, child, dispatch and reconciliation rows survive unchanged');
  assert.deepEqual(await dispatchSchemaObjects(db), beforeDispatchSchema, 'dispatch indexes and triggers are recreated without changes');
  const quoteColumns = await db.prepare('PRAGMA table_info(quotations)').all<{ name: string; notnull: number }>();
  assert.equal(quoteColumns.results.find(column => column.name === 'job_id')?.notnull, 0, 'quote-first job_id is nullable');
  assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, [], 'no foreign-key violations remain');
  const dispatchForeignKeys = await db.prepare('PRAGMA foreign_key_list(quotation_dispatch_operations)').all<Record<string, unknown>>();
  assert.ok(dispatchForeignKeys.results.some(row => row.table === 'quotations' && row.from === 'quote_id'));
  assert.ok(dispatchForeignKeys.results.every(row => !String(row.table).includes('quote_first_0039')));
  const reconciliationForeignKeys = await db.prepare('PRAGMA foreign_key_list(quotation_dispatch_reconciliations)').all<Record<string, unknown>>();
  assert.ok(reconciliationForeignKeys.results.some(row => row.table === 'quotations' && row.from === 'quote_id'));
  assert.ok(reconciliationForeignKeys.results.some(row => row.table === 'quotation_dispatch_operations'));

  const ledgerCount = await db.prepare('SELECT COUNT(*) AS n FROM d1_migrations').first<number>('n');
  assert.equal(ledgerCount, G01_MIGRATION_MANIFEST.length, '0039 is the final recorded migration');
});
