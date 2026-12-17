import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { loadVerifiedMigrations } from '../../backend/db/migrate.ts';
import type { D1Database } from '../../backend/db/d1.ts';
import type { AuthenticationService } from '../../backend/workers/auth.ts';
import { fingerprint, handleComplianceJobs, handleJobBillingCustomer } from '../../backend/workers/routes/complianceJobs.ts';
import { createFirebaseFixture } from '../support/firebaseTokens.ts';
import { G01_TEST_AUTH, installG01TestAuthFixtures } from '../support/g01SyntheticFixtures.ts';

const { createTestHarness } = createRequire(import.meta.url)('wrangler');
const companyId = 'ed1538a2-94c4-4188-81c6-c21ee5bff73c';
const providerCustomerId = '22222222-2222-4222-8222-222222222222';
const allowedJob = 'accounting-allowed-job';
const otherJob = 'accounting-other-job';
const customerId = 'CUST-ACCOUNTING-QA';

test('authenticated Worker routes share the verified customer identity from OAuth through invoice payment lookup', {timeout: 70_000}, async () => {
  const proposedMyob = process.env.CABMS_MYOB_PROPOSED_MIGRATION;
  const proposedInvoices = process.env.CABMS_TEST_INVOICE_MIGRATION;
  assert.ok(proposedMyob && proposedInvoices, 'Supply both exact SQL proposals for disposable execution');
  const directory = mkdtempSync(join(tmpdir(), 'cabms-accounting-integration-'));
  const migrations = join(directory, 'migrations');
  mkdirSync(migrations);
  for (const migration of loadVerifiedMigrations()) writeFileSync(join(migrations, migration.name), migration.bytes);
  const writeProposals = () => {
    writeFileSync(join(migrations, '0028_myob_sandbox_accounting.sql'), readFileSync(proposedMyob));
    writeFileSync(join(migrations, '0029_persistent_invoice_workflow.sql'), readFileSync(proposedInvoices));
  };
  const fresh = process.env.CABMS_ACCOUNTING_FRESH_FIXTURE === '1';
  if (fresh) writeProposals();

  const firebase = await createFirebaseFixture();
  const setup = randomUUID();
  const name = 'cabms-accounting-integrated';
  const callback = 'https://cabms.test/oauth/myob';
  const config = join(directory, 'wrangler.json');
  writeFileSync(config, JSON.stringify({
    name, main: resolve('tests/support/accountingIntegratedWorker.ts'), compatibility_date: '2026-10-28',
    compatibility_flags: ['nodejs_compat'],
    d1_databases: [{binding: 'DB', database_name: name, database_id: randomUUID(), migrations_dir: migrations}],
    vars: {
      ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test', TEST_PUBLIC_JWKS: JSON.stringify(firebase.jwks()),
      MYOB_ACCOUNTING_MODE: 'sandbox',
      TEST_SETUP_SECRET: setup, MYOB_SANDBOX_WORKSPACE: 'solarcell', MYOB_SANDBOX_COMPANY_GUID: companyId,
      MYOB_FORBIDDEN_PRODUCTION_GUID: '33333333-3333-4333-8333-333333333333', MYOB_CLIENT_ID: 'unusable-fixture-id',
      MYOB_CLIENT_SECRET: 'unusable-fixture-secret', MYOB_CALLBACK_URI: callback, MYOB_TOKEN_ENCRYPTION_KEY: 'ab'.repeat(32),
      MYOB_SANDBOX_APPROVED_WRITES: 'true', MYOB_SANDBOX_APPROVED_SALES_SCOPE: 'true',
      MYOB_SANDBOX_TEST_CUSTOMER_IDS: customerId, MYOB_SANDBOX_TEST_INVOICE_JOB_IDS: allowedJob,
    },
  }));
  const harness = createTestHarness({workers: [{configPath: config}]});
  try {
    await harness.listen();
    const worker = harness.getWorker(name);
    await worker.applyD1Migrations('DB');
    if (!fresh) {
      writeProposals();
      await worker.applyD1Migrations('DB');
    }
    let db: D1Database = (await worker.getEnv()).DB;
    await installG01TestAuthFixtures(db);
    const actor = G01_TEST_AUTH.ownerAdmin;
    const token = await firebase.token(actor.uid, actor.email);
    const workspace = '/api/v1/workspaces/solarcell';
    const officeToken = await firebase.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);
    const call = async (path: string, method = 'GET', body?: object, version?: number, credential = token) => {
      const result = await worker.fetch('http://localhost' + path, {
        method, headers: {Authorization: 'Bearer ' + credential, 'X-Test-Setup': setup,
          ...(body ? {'Content-Type': 'application/json'} : {}),
          ...(method === 'POST' && path.endsWith('/compliance-jobs') ? {'Idempotency-Key': randomUUID()} : {}),
          ...(version !== undefined ? {'If-Match': '"' + version + '"'} : {})},
        ...(body ? {body: JSON.stringify(body)} : {}),
      });
      return {status: result.status, body: await result.json() as any, instance:result.headers.get('X-Test-Worker-Instance')};
    };
    const authorization = await call(workspace + '/myob/authorize', 'POST');
    assert.equal(authorization.status, 200, JSON.stringify(authorization.body));
    const state = new URL(authorization.body.authorization_url).searchParams.get('state');
    assert.ok(state);
    const query = new URLSearchParams({state, businessId: companyId, businessName: 'MYOB Shared Sandbox 04', code: 'owned-fixture'});
    const connection = await call(workspace + '/myob/callback', 'POST', {callback_url: callback + '?' + query});
    assert.equal(connection.body.connection_status, 'CONNECTED_SANDBOX');

    const now = new Date().toISOString();
    await db.batch([
      db.prepare(`INSERT INTO customers(id,workspace_id,myob_customer_id,name,contact_person,email,billing_address,sync_status,created_at,updated_at)
        VALUES(?,'solarcell','SYNTHETIC','CABMS QA Integration','CABMS QA Integration','accounting@example.test','','SYNCED',?,?)`).bind(customerId, now, now),
      db.prepare('INSERT INTO customer_brand_affiliations VALUES(?,?,?,?)').bind(customerId, 'solarcell', 'solarcell', now),
      db.prepare("UPDATE legal_issuers SET legal_issuer_name='Synthetic QA Issuer',abn='12 345 678 901' WHERE workspace_id='solarcell'"),
      db.prepare("INSERT INTO accounting_invoice_policy VALUES('solarcell',?,'iss_solarcell',1,'12345678901','Australia/Brisbane',14,?,?,?,1,1,?,?)")
        .bind(companyId, '8f752571-be3e-400a-8b9e-d41442bc0011', '8f752571-be3e-400a-8b9e-d41442bc0012', '8f752571-be3e-400a-8b9e-d41442bc0013', actor.userId, now),
      db.prepare("INSERT INTO accounting_direct_prices VALUES('solarcell','pol-solar-service-v1','Synthetic service fixture',36950,'GST_FREE',1,1,?,?)")
        .bind(actor.userId, now),
    ]);
    const syncPath = workspace + '/customers/' + customerId + '/myob/sync';
    const card = await call(syncPath, 'POST', {expected_version: 1, identity: {kind: 'company', name: 'CABMS QA Integration'}});
    assert.equal(card.body.operation?.status, 'CONFIRMED', JSON.stringify(card.body));
    assert.equal(await db.prepare('SELECT provider_uid FROM myob_customer_links WHERE customer_id=?').bind(customerId).first('provider_uid'), providerCustomerId);
    const jobInput = {title: 'Billing fixture', job_type_id: 'jt-solar-service', expected_policy_id: 'pol-solar-service-v1',
      site_address: 'Synthetic site', customer_name: 'Synthetic snapshot', billing_customer_id: customerId};
    const manual = await call(workspace + '/compliance-jobs', 'POST', jobInput);
    assert.equal(manual.status, 201, JSON.stringify(manual.body));
    const billingPath = workspace + '/compliance-jobs/' + manual.body.job_id + '/billing-customer';
    const readBilling = await call(billingPath);
    assert.equal(readBilling.status, 200, JSON.stringify(readBilling.body));
    assert.equal(readBilling.body.customer_id, customerId);
    assert.equal(readBilling.body.version, 1);
    const invalid = await call(workspace + '/compliance-jobs', 'POST', {...jobInput, billing_customer_id: 'different-customer'});
    assert.equal(invalid.status, 422, JSON.stringify(invalid.body));
    const createdCustomer = await call(workspace + '/customers', 'POST',
      {name:'Synthetic new billing customer',email:'new-bill@example.test',brand_affiliations:['solarcell']});
    assert.equal(createdCustomer.status,201,JSON.stringify(createdCustomer.body));
    const selectedNew = await call(workspace + '/compliance-jobs','POST',{...jobInput,billing_customer_id:createdCustomer.body.customer.id});
    assert.equal(selectedNew.status,201,JSON.stringify(selectedNew.body));
    assert.equal((await call(workspace+'/compliance-jobs/'+selectedNew.body.job_id)).body.billing_customer.customer_id,createdCustomer.body.customer.id);
    const change = {customer_id:createdCustomer.body.customer.id,reason:'Correct synthetic billing selection'};
    assert.equal((await call(billingPath,'PUT',change,1,officeToken)).status,403);
    const revised = await call(billingPath,'PUT',change,1);
    assert.equal(revised.status,200,JSON.stringify(revised.body));
    assert.equal(revised.body.version,2);
    assert.equal((await call(billingPath,'PUT',change,1)).status,412);
    await db.batch([
      db.prepare(`INSERT INTO customers(id,workspace_id,myob_customer_id,name,contact_person,email,sync_status,created_at,updated_at)
        VALUES('billing-wrong-brand','solarcell','SYNTHETIC','Different brand','Fixture','wrong-brand@example.test','SYNCED',?,?)`).bind(now,now),
      db.prepare(`INSERT INTO customers(id,workspace_id,myob_customer_id,name,contact_person,email,sync_status,created_at,updated_at)
        VALUES('billing-wrong-workspace','cctv','SYNTHETIC','Different workspace','Fixture','wrong-workspace@example.test','SYNCED',?,?)`).bind(now,now),
    ]);
    for (const foreign of ['billing-wrong-brand','billing-wrong-workspace']) {
      assert.equal((await call(workspace+'/compliance-jobs','POST',{...jobInput,billing_customer_id:foreign})).status,422);
      const rejected = await call(billingPath,'PUT',{customer_id:foreign,reason:'Reject foreign billing customer'},2);
      assert.equal(rejected.status,422,JSON.stringify(rejected.body));
      assert.equal(rejected.body.code,'INVALID_FIELD');
    }
    const billingAfterForeignAttempts = await call(billingPath);
    assert.equal(billingAfterForeignAttempts.body.customer_id,createdCustomer.body.customer.id,
      'rejected foreign customer attempts leave the in-workspace billing choice unchanged');
    assert.equal(billingAfterForeignAttempts.body.version,2);

    // Simulate affiliation removal after the route's user-facing validation but before its write.
    const workerEnv = await worker.getEnv();
    let affiliationRemoved = false;
    let writeContainsAtomicAffiliationGuard = false;
    let observedScopeSql = '';
    const raceDb = new Proxy(workerEnv.DB, {
      get(target, property) {
        if (property === 'prepare') return (sql: string) => {
          const statement = target.prepare(sql);
          const isScopeQuery = sql.trimStart().startsWith('SELECT 1 FROM customers c');
          if (isScopeQuery) observedScopeSql = sql;
          if (isScopeQuery && !affiliationRemoved) {
            const wrapStatement = (inner: ReturnType<typeof target.prepare>): ReturnType<typeof target.prepare> =>
              new Proxy(inner, {
                get(statementTarget, method) {
                  if (method === 'bind') return (...args: unknown[]) => wrapStatement(statementTarget.bind(...args));
                  if (method === 'first') return async (colName?: string) => {
                    const row = await statementTarget.first(colName);
                    await target.prepare(`DELETE FROM customer_brand_affiliations
                      WHERE workspace_id='solarcell' AND customer_id=? AND brand_id='solarcell'`)
                      .bind(customerId).run();
                    affiliationRemoved = true;
                    return row;
                  };
                  const value = Reflect.get(statementTarget, method, statementTarget);
                  return typeof value === 'function' ? value.bind(statementTarget) : value;
                },
              });
            return wrapStatement(statement);
          }
          if (sql.includes('INSERT INTO accounting_job_billing_events')) {
            writeContainsAtomicAffiliationGuard = /AND EXISTS\s*\(SELECT 1 FROM customers c\s+JOIN customer_brand_affiliations a/i.test(sql);
          }
          return statement;
        };
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1Database;
    try {
      const raced = await handleJobBillingCustomer(new Request('http://cabms.test/billing-customer', {
        method: 'PUT', headers: { 'If-Match': '"2"', 'Content-Type': 'application/json' },
        body: JSON.stringify({ customer_id: customerId, reason: 'Synthetic affiliation race check' }),
      }), { ...workerEnv, DB: raceDb }, 'solarcell', manual.body.job_id, 'race-check', {
        authenticateRequest: async () => ({ userId: actor.userId, email: actor.email, displayName: null,
          providerId: 'firebase', providerSubjectId: actor.uid }),
      } as unknown as AuthenticationService);
      assert.ok(affiliationRemoved,`the test removed the affiliation after the route validation query: ${observedScopeSql}`);
      assert.ok(writeContainsAtomicAffiliationGuard,'the conditional insert rechecks workspace and brand affiliation atomically');
      assert.equal(raced.status,412,await raced.clone().text());
      const afterRace = await call(billingPath);
      assert.equal(afterRace.body.customer_id,createdCustomer.body.customer.id,'the stale customer was not committed');
      assert.equal(afterRace.body.version,2,'the failed race did not advance billing history');
    } finally {
      await db.prepare(`INSERT OR IGNORE INTO customer_brand_affiliations(customer_id,workspace_id,brand_id,created_at)
        VALUES(?,'solarcell','solarcell',?)`).bind(customerId,now).run();
    }

    // Remove the billing customer's business mapping after the precheck but before the create batch.
    const createKey = randomUUID();
    const createOperationId = await fingerprint(['solarcell',actor.userId,'CREATE',createKey]);
    let createAffiliationRemoved = false;
    let operationInsertHasAtomicCustomerGuard = false;
    let billingInsertHasCustomerGuard = false;
    const createRaceDb = new Proxy(db, {
      get(target, property) {
        if (property === 'prepare') return (sql: string) => {
          const statement = target.prepare(sql);
          const isCustomerPrecheck = sql.trimStart().startsWith('SELECT c.name FROM customers c');
          if (isCustomerPrecheck && !createAffiliationRemoved) {
            const wrapStatement = (inner: ReturnType<typeof target.prepare>): ReturnType<typeof target.prepare> =>
              new Proxy(inner, {
                get(statementTarget, method) {
                  if (method === 'bind') return (...args: unknown[]) => wrapStatement(statementTarget.bind(...args));
                  if (method === 'first') return async (colName?: string) => {
                    const row = await statementTarget.first(colName);
                    await target.prepare(`DELETE FROM customer_brand_affiliations
                      WHERE workspace_id='solarcell' AND customer_id=? AND brand_id='solarcell'`).bind(customerId).run();
                    createAffiliationRemoved = true;
                    return row;
                  };
                  const value = Reflect.get(statementTarget, method, statementTarget);
                  return typeof value === 'function' ? value.bind(statementTarget) : value;
                },
              });
            return wrapStatement(statement);
          }
          if (sql.trimStart().startsWith('INSERT INTO compliance_operations')) {
            operationInsertHasAtomicCustomerGuard = /AND EXISTS\s*\(SELECT 1 FROM customers c\s+JOIN customer_brand_affiliations a/i.test(sql);
          }
          if (sql.trimStart().startsWith('INSERT INTO accounting_job_billing_events')) {
            billingInsertHasCustomerGuard = /JOIN customer_brand_affiliations a\s+ON a\.workspace_id=c\.workspace_id AND a\.customer_id=c\.id AND a\.brand_id=t\.brand_id/i.test(sql);
          }
          return statement;
        };
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1Database;
    const jobsBeforeCreateRace = await db.prepare("SELECT count(*) FROM compliance_jobs WHERE workspace_id='solarcell'").first<number>('count(*)');
    try {
      const racedCreate = await handleComplianceJobs(new Request('http://cabms.test/compliance-jobs', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': createKey },
        body: JSON.stringify({ title: 'Atomic job creation affiliation race', job_type_id: 'jt-solar-service',
          expected_policy_id: 'pol-solar-service-v1', assignee_id: G01_TEST_AUTH.technician.userId,
          customer_name: 'Synthetic race customer', site_address: 'Synthetic race site', billing_customer_id: customerId }),
      }), { ...workerEnv, DB: createRaceDb }, 'solarcell', undefined, 'create-race-check', {
        authenticateRequest: async () => ({ userId: actor.userId, email: actor.email, displayName: null,
          providerId: 'firebase', providerSubjectId: actor.uid }),
      } as unknown as AuthenticationService);
      assert.equal(racedCreate.status,422,await racedCreate.clone().text());
      assert.ok(createAffiliationRemoved,'the billing customer lost its business mapping after precheck');
      assert.ok(operationInsertHasAtomicCustomerGuard,'the create operation insert rechecks customer business scope');
      assert.ok(billingInsertHasCustomerGuard,'the billing event insert is tied to the created job business');
      assert.equal(await db.prepare("SELECT count(*) FROM compliance_jobs WHERE workspace_id='solarcell'").first<number>('count(*)'),jobsBeforeCreateRace,
        'the failed create batch leaves no job');
      assert.equal(await db.prepare('SELECT count(*) FROM compliance_operations WHERE id=?').bind(createOperationId).first<number>('count(*)'),0,
        'the failed create batch leaves no operation receipt');
    } finally {
      await db.prepare(`INSERT OR IGNORE INTO customer_brand_affiliations(customer_id,workspace_id,brand_id,created_at)
        VALUES(?,'solarcell','solarcell',?)`).bind(customerId,now).run();
    }
    await db.prepare(`INSERT INTO website_enquiries(id,workspace_id,customer_name,email,phone,service_requested,dedup_fingerprint,status,matched_customer_id,converted_job_id)
      VALUES('billing-conflicting-enquiry','solarcell','Synthetic fixture','link@example.test','0400000000','Synthetic QA service',?,
        'CONVERTED_TO_JOB',?,?)`).bind('d'.repeat(64),customerId,manual.body.job_id).run();
    assert.equal((await call(billingPath)).body.state,'CONFLICT');
    assert.equal((await call(billingPath,'PUT',change,2)).status,412);
    assert.equal((await call(billingPath,'PUT',{customer_id:customerId,reason:'Match originating enquiry'},2)).body.state,'LINKED');
    for (const jobId of [allowedJob, otherJob]) {
      await db.batch([
        db.prepare("INSERT INTO compliance_operations VALUES(?,'solarcell',?,'CREATE',?,0,?)").bind(jobId + '-create', actor.userId, jobId, 'a'.repeat(64)),
        db.prepare(`INSERT INTO compliance_jobs(id,workspace_id,job_type_id,policy_id,title,operation_id,customer_name,site_address)
          VALUES(?,'solarcell','jt-solar-service','pol-solar-service-v1','Synthetic QA service',?,'CABMS QA Integration','Synthetic site')`).bind(jobId, jobId + '-create'),
        db.prepare("INSERT INTO compliance_operations VALUES(?,'solarcell',?,'COMPLETE',?,1,?)").bind(jobId + '-complete', actor.userId, jobId, 'b'.repeat(64)),
        db.prepare("UPDATE compliance_jobs SET status='COMPLETED',version=2,operation_id=? WHERE id=?").bind(jobId + '-complete', jobId),
        db.prepare(`INSERT INTO website_enquiries(id,workspace_id,customer_name,email,phone,service_requested,dedup_fingerprint,status,matched_customer_id,converted_job_id)
          VALUES(?,'solarcell','CABMS QA Integration','accounting@example.test','0400000000','Synthetic QA service',?,
          'CONVERTED_TO_JOB',?,?)`).bind(jobId + '-enquiry', 'c'.repeat(64), customerId, jobId),
      ]);
    }
    const jobPath = (jobId: string) => workspace + '/compliance-jobs/' + jobId + '/invoice';
    const refused = await call(jobPath(otherJob) + '?action=draft', 'POST');
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    const draft = await call(jobPath(allowedJob) + '?action=draft', 'POST');
    assert.equal(draft.body.invoice?.total_cents, 36950, JSON.stringify(draft.body));
    const frozenPath = workspace + '/compliance-jobs/' + allowedJob + '/billing-customer';
    assert.equal((await call(frozenPath)).body.frozen,1);
    assert.equal((await call(frozenPath,'PUT',{customer_id:customerId,reason:'Frozen fixture'},0)).status,412);
    const issue = () => call(jobPath(allowedJob) + '?action=issue', 'POST', undefined, draft.body.invoice.version);
    await db.prepare("UPDATE myob_sandbox_connections SET expires_at=0 WHERE workspace_id='solarcell'").run();
    const refreshBlocked = await issue();
    assert.equal(refreshBlocked.status, 429, JSON.stringify(refreshBlocked.body));
    assert.equal(refreshBlocked.body.code, 'RATE_LIMITED');
    const stillDraft = await call(jobPath(allowedJob));
    assert.equal(stillDraft.body.invoice?.status, 'DRAFT');
    assert.equal(stillDraft.body.invoice?.version, draft.body.invoice.version);
    assert.deepEqual((await call('/test/accounting-receipt-counts')).body, {customerCreates: 1, invoiceCreates: 0});
    const issuedAfterRefresh = await issue();
    assert.equal(issuedAfterRefresh.status, 200, JSON.stringify(issuedAfterRefresh.body));
    const concurrent = await Promise.all([issue(), issue()]);
    assert.ok(concurrent.every(response => response.status === 412));
    const issued = await call(jobPath(allowedJob));
    assert.equal(issued.body.invoice?.status, 'ISSUED', JSON.stringify(issued.body));
    assert.match(issued.body.invoice.reference, /^CABMS-QA-/);
    assert.equal(issued.body.invoice.provider_number, 'QA-TEST-0001');
    assert.equal(issued.body.invoice.payment_state, 'unpaid');
    const paid = await call(jobPath(allowedJob) + '?action=refresh', 'POST', undefined, issued.body.invoice.version);
    assert.equal(paid.body.invoice?.payment_state, 'paid', JSON.stringify(paid.body));
    assert.equal(paid.body.invoice.balance_due_cents, 0);
    assert.deepEqual((await call('/test/accounting-receipt-counts')).body, {customerCreates: 1, invoiceCreates: 1});
    assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, []);
    const currentBilling = await call(billingPath);
    assert.ok(currentBilling.instance);
    await harness.update({workers:[{configPath:config,vars:{TEST_GENERATION:1}}]});
    const restartedBilling = await call(billingPath);
    assert.ok(restartedBilling.instance && restartedBilling.instance!==currentBilling.instance);
    assert.deepEqual(restartedBilling.body,currentBilling.body);
    assert.equal((await call(jobPath(allowedJob))).body.invoice.payment_state,'paid');
    db = (await worker.getEnv()).DB;
    assert.equal(await db.prepare('SELECT count(*) FROM accounting_job_billing_events WHERE workspace_id=? AND job_id=?')
      .bind('solarcell',manual.body.job_id).first('count(*)'),3);
  } finally {
    await harness.close();
    rmSync(directory, {recursive: true, force: true});
  }
});
