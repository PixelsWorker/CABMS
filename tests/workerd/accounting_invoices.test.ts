import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import { join, resolve } from 'node:path';
import { loadVerifiedMigrations } from '../../backend/db/migrate.ts';
import { createFirebaseFixture } from '../support/firebaseTokens.ts';
import { G01_TEST_AUTH, installG01TestAuthFixtures } from '../support/g01SyntheticFixtures.ts';
import { COMPANY_GUID } from '../support/accountingInvoiceFixtures.ts';
import type { D1Database } from '../../backend/db/d1.ts';

const { createTestHarness } = createRequire(import.meta.url)('wrangler');

test('authenticated invoice operations on disposable Workerd/D1', {timeout: 90_000}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cabms-invoices-'));
  const migrations = join(dir, 'migrations');
  mkdirSync(migrations);
  const invoiceMigrationName = '0029_persistent_invoice_workflow.sql';
  const rebuildMigrationName = '0032_accounting_invoice_draft_rebuild.sql';
  const verified = loadVerifiedMigrations();
  for (const migration of verified) if (migration.name !== invoiceMigrationName && migration.name !== rebuildMigrationName)
    writeFileSync(join(migrations, migration.name), migration.bytes);
  const pendingMigration = process.env.CABMS_TEST_INVOICE_MIGRATION;
  const myobMigration = process.env.CABMS_MYOB_PROPOSED_MIGRATION;
  if (myobMigration && !verified.some(migration => migration.name==='0028_myob_sandbox_accounting.sql')) {
    writeFileSync(join(migrations,'0028_myob_sandbox_accounting.sql'),readFileSync(myobMigration));
  }
  const firebase = await createFirebaseFixture();
  const config = join(dir, 'wrangler.json');
  const name = 'cabms-invoice-fixture';
  writeFileSync(config, JSON.stringify({
    name, main: resolve('tests/support/accountingInvoiceWorker.ts'), compatibility_date: '2026-10-28',
    compatibility_flags: ['nodejs_compat'],
    d1_databases: [{ binding: 'DB', database_name: name, database_id: name, migrations_dir: migrations }],
    vars: { ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test', TEST_PUBLIC_JWKS: JSON.stringify(firebase.jwks()) },
  }));
  const harness = createTestHarness({workers: [{configPath: config}]});
  try {
    await harness.listen();
    const worker = harness.getWorker(name);
    await worker.applyD1Migrations('DB');
    let db: D1Database = (await worker.getEnv()).DB;
    await installG01TestAuthFixtures(db);
    const admin = await firebase.token(G01_TEST_AUTH.ownerAdmin.uid, G01_TEST_AUTH.ownerAdmin.email);
    const office = await firebase.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);
    const tech = await firebase.token(G01_TEST_AUTH.technician.uid, G01_TEST_AUTH.technician.email);
    const actor = G01_TEST_AUTH.ownerAdmin.userId;
    const now = '2026-12-02T01:00:00.000Z';
    async function job(id: string, hasEnquiry = true) {
      await db.batch([
        db.prepare("INSERT INTO compliance_operations VALUES(?,'solarcell',?,'CREATE',?,0,?)").bind(id + '-create', actor, id, 'a'.repeat(64)),
        db.prepare("INSERT INTO compliance_jobs(id,workspace_id,job_type_id,policy_id,title,operation_id,customer_name,site_address) VALUES(?,'solarcell','jt-solar-service','pol-solar-service-v1',?,?,'Synthetic Invoice Customer','Synthetic site')").bind(id, id, id + '-create'),
        db.prepare("INSERT INTO compliance_operations VALUES(?,'solarcell',?,'COMPLETE',?,1,?)").bind(id + '-complete', actor, id, 'b'.repeat(64)),
        db.prepare("UPDATE compliance_jobs SET status='COMPLETED',version=2,operation_id=? WHERE id=?").bind(id + '-complete', id),
        ...(hasEnquiry ? [db.prepare(`INSERT INTO website_enquiries(id,workspace_id,customer_name,email,phone,service_requested,dedup_fingerprint,status,matched_customer_id,converted_job_id)
          VALUES(?,'solarcell','Synthetic invoice customer','invoice@example.invalid','0400000000','Invoice fixture',?,
          'CONVERTED_TO_JOB','invoice-test-customer',?)`).bind(id + '-enquiry', 'c'.repeat(64), id)] : []),
      ]);
    }
    const call = async (workspace: string, id: string, token?: string, action?: string, version?: number, body?: string) => {
      const response = await worker.fetch('http://localhost/api/v1/workspaces/' + workspace + '/compliance-jobs/' + id + '/invoice' + (action ? '?action=' + action : ''), {
        method: action ? 'POST' : 'GET', headers: {...(token ? {Authorization: 'Bearer ' + token} : {}),
          ...(version === undefined ? {} : {'If-Match': '"' + version + '"'}), ...(body ? {'Content-Type': 'application/json'} : {})}, body,
      });
      return {status: response.status, body: await response.json() as any, instance: response.headers.get('X-Test-Worker-Instance')};
    };
    const solar = (id: string, action?: string, version?: number, body?: string) => call('solarcell', id, admin, action, version, body);

    await db.prepare(`INSERT INTO customers(id,workspace_id,myob_customer_id,name,contact_person,email,sync_status,created_at,updated_at)
      VALUES('invoice-test-customer','solarcell','fixture-card','Synthetic Invoice Customer','Fixture','invoice@example.invalid','SYNCED',?,?)`).bind(now, now).run();
    await db.prepare("INSERT INTO customer_brand_affiliations VALUES('invoice-test-customer','solarcell','solarcell',?)").bind(now).run();
    await job('invoice-test-direct', false);
    await job('invoice-test-quote', false);
    await job('invoice-test-browser');
    assert.equal((await solar('invoice-test-direct')).status, 503);
    if (pendingMigration) {
      // Unapproved schema is tested solely in this generated local D1 directory.
      writeFileSync(join(migrations, invoiceMigrationName),readFileSync(pendingMigration));
    } else {
      const invoiceMigration = verified.find(migration => migration.name === invoiceMigrationName);
      if (!invoiceMigration) throw new Error('Supply CABMS_TEST_INVOICE_MIGRATION pointing to the exact 0029 proposal');
      writeFileSync(join(migrations, invoiceMigrationName),invoiceMigration.bytes);
    }
    const rebuildMigration = verified.find(migration => migration.name === rebuildMigrationName);
    if (!rebuildMigration) throw new Error('The approved 0032 rebuild migration is absent from the verified inventory');
    writeFileSync(join(migrations, rebuildMigrationName),rebuildMigration.bytes);
    await worker.applyD1Migrations('DB');
    await db.prepare(`INSERT INTO accounting_job_billing_events
      (workspace_id,job_id,version,customer_id,actor_id,reason,occurred_at)
      VALUES('solarcell','invoice-test-direct',1,'invoice-test-customer',?,'Manual billing fixture',?)`).bind(actor,now).run();
    assert.equal((await db.prepare('PRAGMA foreign_key_check').all()).results.length, 0);
    await db.prepare('CREATE TABLE invoice_test_receipts(uid TEXT PRIMARY KEY,reference TEXT UNIQUE,receipt_json TEXT)').run();
    assert.equal((await call('solarcell', 'invoice-test-direct')).status, 401);
    assert.equal((await call('solarcell','invoice-test-direct',tech)).status, 403);
    assert.equal((await call('solarcell','invoice-test-direct',office,'draft')).status, 403);
    assert.equal((await call('smart_home','invoice-test-direct',admin)).status, 403);
    assert.equal((await solar('invoice-test-direct','draft')).body.code, 'INVOICE_POLICY_REQUIRED');
    await db.prepare("UPDATE legal_issuers SET legal_issuer_name='Synthetic Invoice Issuer',abn='12 345 678 901' WHERE workspace_id='solarcell'").run();
    await db.prepare(`INSERT INTO accounting_invoice_policy
      VALUES('solarcell',?,'iss_solarcell',1,'12345678901','Australia/Brisbane',14,?,?,?,1,1,?,?)`)
      .bind(COMPANY_GUID, '8f752571-be3e-400a-8b9e-d41442bc0011', '8f752571-be3e-400a-8b9e-d41442bc0012',
        '8f752571-be3e-400a-8b9e-d41442bc0013', actor, now).run();

    await db.prepare("UPDATE legal_issuers SET abn='98765432109' WHERE workspace_id='solarcell'").run();
    assert.equal((await solar('invoice-test-direct','draft')).body.code, 'INVOICE_POLICY_REQUIRED',
      'an issuer whose current ABN no longer matches the approved workspace policy cannot be invoiced');
    await db.prepare("UPDATE legal_issuers SET abn='12 345 678 901' WHERE workspace_id='solarcell'").run();

    assert.equal((await solar('invoice-test-direct','draft')).body.code, 'DIRECT_PRICE_APPROVAL_REQUIRED');
    await db.prepare(`INSERT INTO accounting_direct_prices VALUES('solarcell','pol-solar-service-v1','Fixture service',36950,'GST_FREE',1,1,?,?)`).bind(actor,now).run();
    assert.equal((await solar('invoice-test-direct','draft',undefined,'{"total_cents":145000}')).status, 400);
    const [draft, duplicate] = await Promise.all([solar('invoice-test-direct','draft'),solar('invoice-test-direct','draft')]);
    assert.equal(draft.status, 200, JSON.stringify(draft.body));
    assert.equal(draft.body.invoice.id, duplicate.body.invoice.id);
    assert.equal(draft.body.invoice.total_cents, 36950);
    assert.equal(draft.body.invoice.gst_cents, 0);
    assert.equal(draft.body.invoice.provider_mode, 'synthetic');
    assert.equal(draft.body.invoice.issuer_name, 'Synthetic Invoice Issuer');
    assert.equal(draft.body.invoice.issuer_abn, '12345678901');
    assert.equal((await solar('invoice-test-direct','issue',99)).status, 412);
    const [first, concurrent] = await Promise.all([solar('invoice-test-direct','issue',1),solar('invoice-test-direct','issue',1)]);
    assert.ok([200,412].includes(first.status) && [200,412].includes(concurrent.status));
    const issued = (await solar('invoice-test-direct')).body.invoice;
    assert.equal(issued.status, 'ISSUED', JSON.stringify({first,concurrent,issued,receipts:await db.prepare('SELECT * FROM invoice_test_receipts').all()}));
    assert.equal(issued.payment_state, 'unpaid');
    assert.equal(await db.prepare('SELECT count(*) AS n FROM invoice_test_receipts').first('n'), 1);
    await db.prepare(`UPDATE invoice_test_receipts SET receipt_json=json_set(receipt_json,'$.paymentState','paid','$.balanceDueMinor',0,'$.rowVersion','2')
      WHERE uid=?`).bind(issued.id).run();
    const paid = (await solar('invoice-test-direct','refresh',issued.version)).body.invoice;
    assert.equal(paid.payment_state, 'paid');
    assert.equal((await solar('invoice-test-direct')).body.invoice.version, paid.version);

    await db.batch([
      db.prepare(`INSERT INTO quotations(id,workspace_id,job_id,customer_id,brand_id,title,subtotal_cents,gst_cents,total_cents,created_at,updated_at)
        VALUES('invoice-fixture-quote','solarcell','invoice-test-quote','invoice-test-customer','solarcell','Fixture quote',1253,125,1378,?,?)`).bind(now,now),
      db.prepare(`INSERT INTO quotation_line_items VALUES('invoice-fixture-line','solarcell','invoice-fixture-quote',0,'Fixture ambiguous',1.25,1002,1253)`),
      db.prepare(`UPDATE quotations SET acceptance_status='ACCEPTED', accepted_at=?,
        frozen_issuer_snapshot=? WHERE id='invoice-fixture-quote'`).bind(now,'Synthetic Invoice Issuer \u2022 ABN 12 345 678 901'),
    ]);
    const quoted = await solar('invoice-test-quote','draft');
    assert.equal(quoted.status, 200, JSON.stringify(quoted.body));
    let quoteDraft = quoted.body.invoice;
    assert.equal(quoteDraft.total_cents, 1378);
    assert.equal(quoteDraft.quote_id, 'invoice-fixture-quote');
    await db.prepare("UPDATE accounting_invoice_policy SET version=version+1 WHERE workspace_id='solarcell'").run();
    assert.equal((await solar('invoice-test-quote')).body.invoice.can_rebuild, true);
    const rebuiltQuote = await solar('invoice-test-quote','rebuild',quoteDraft.version,'{"reason":"Synthetic accepted-quote policy rebuild"}');
    assert.equal(rebuiltQuote.status, 200, JSON.stringify(rebuiltQuote.body));
    assert.equal(rebuiltQuote.body.invoice.id, quoteDraft.id);
    assert.equal(rebuiltQuote.body.invoice.reference, quoteDraft.reference);
    assert.equal(rebuiltQuote.body.invoice.quote_id, 'invoice-fixture-quote');
    assert.equal(rebuiltQuote.body.invoice.total_cents, 1378);
    assert.equal(rebuiltQuote.body.invoice.can_rebuild, false);
    quoteDraft = rebuiltQuote.body.invoice;
    const uncertain = (await solar('invoice-test-quote','issue',quoteDraft.version)).body.invoice;
    assert.equal(uncertain.status,'UNCERTAIN');
    assert.equal(uncertain.can_reconcile,true);
    assert.equal((await solar('invoice-test-quote','issue',uncertain.version)).body.invoice.status,'UNCERTAIN');
    await db.prepare(`UPDATE invoice_test_receipts SET receipt_json=json_set(receipt_json,'$.taxMinor',124) WHERE uid=?`).bind(uncertain.id).run();
    const mismatch = (await solar('invoice-test-quote','refresh',uncertain.version)).body.invoice;
    assert.equal(mismatch.status,'UNCERTAIN');
    assert.equal(mismatch.issue_code,'RECEIPT_MISMATCH');
    await db.prepare(`UPDATE invoice_test_receipts SET receipt_json=json_set(receipt_json,'$.taxMinor',125) WHERE uid=?`).bind(uncertain.id).run();
    const reconciled = (await solar('invoice-test-quote','refresh',mismatch.version)).body.invoice;
    assert.equal(reconciled.status,'ISSUED');
    assert.equal(reconciled.total_cents,1378);
    assert.equal(await db.prepare('SELECT count(*) AS n FROM invoice_test_receipts').first('n'), 2);
    assert.equal(await db.prepare('SELECT count(*) AS n FROM accounting_invoice_events WHERE invoice_id=?').bind(uncertain.id).first('n'), 6);
    assert.equal((await db.prepare('PRAGMA foreign_key_check').all()).results.length, 0);

    const {chromium} = createRequire(join(tmpdir(), 'cabms-browser-tools', 'entry.js'))('playwright-core');
    const frontend = await createServer({configFile:false,envDir:false,root:resolve('.'),cacheDir:join(dir,'vite'),
      plugins: [react()], server:{host:'127.0.0.1',port:0,strictPort:true,hmr:false,watch:null}});
    try {
      await frontend.listen();
      const address = frontend.httpServer?.address();
      assert.ok(address && typeof address === 'object' && address.address === '127.0.0.1');
      const origin = 'http://127.0.0.1:' + address.port;
      const fixturePath = '/tests/support/accounting-invoice-browser.html';
      assert.equal((await fetch(origin + fixturePath)).status,200);
      const browser = await chromium.launch({headless:true,...(process.env.CABMS_CHROME_PATH ?
        {executablePath:process.env.CABMS_CHROME_PATH} : {channel:'chrome'})});
      try {
        const context = await browser.newContext({serviceWorkers:'block'});
        await context.addInitScript((token: string) => {window.invoiceFixtureToken = token;},admin);
        await context.route('**/*',async (route: any) => {
          const request = route.request();
          const url = new URL(request.url());
          if (url.origin !== origin) return route.abort();
          if (!url.pathname.startsWith('/api/')) return route.continue();
          if (!url.pathname.endsWith('/invoice-test-browser/invoice')) return route.abort();
          const response = await worker.fetch('http://localhost' + url.pathname + url.search, {
            method: request.method(), headers: await request.allHeaders(),
          });
          return route.fulfill({status:response.status, contentType:'application/json', body:await response.text()});
        });
        const page = await context.newPage();
        await page.goto(origin + fixturePath);
        await page.getByRole('button',{name:'Prepare invoice draft'}).click();
        await page.getByText(/Draft.*Synthetic MYOB fixture/).waitFor();
        await page.getByRole('button',{name:'Review invoice before sending'}).click();
        await page.getByLabel('I reviewed this invoice and authorize sending this saved revision.').check();
        const dispatch = page.waitForResponse((response: any) => response.url().endsWith('?action=issue'));
        await page.getByRole('button',{name:'Confirm and send invoice'}).click();
        assert.equal((await dispatch).status(),200);
        await page.getByText(/Issued.*Synthetic MYOB fixture/).waitFor();
        await page.reload();
        await page.getByText(/Issued.*Synthetic MYOB fixture/).waitFor();
        await page.getByText('Unpaid', {exact:false}).waitFor();
        assert.equal(await db.prepare('SELECT count(*) AS n FROM invoice_test_receipts').first('n'),3);
      } finally {
        await browser.close();
      }
    } finally {
      await frontend.close();
    }

    await assert.rejects(db.prepare(`UPDATE accounting_invoices
      SET version=version+1,snapshot_json=json_set(snapshot_json,'$.totalMinor',1)
      WHERE id=?`).bind(issued.id).run(), /INVOICE_TRANSITION_INVALID/);

    await job('invoice-test-stale-policy');
    const stalePolicy = await solar('invoice-test-stale-policy', 'draft');
    assert.equal(stalePolicy.status, 200);
    await db.prepare("UPDATE accounting_invoice_policy SET version=version+1 WHERE workspace_id='solarcell'").run();
    const refusedStalePolicy = await solar('invoice-test-stale-policy', 'issue', stalePolicy.body.invoice.version);
    assert.equal(refusedStalePolicy.status, 409);
    assert.equal(refusedStalePolicy.body.code, 'INVOICE_POLICY_OR_ACCESS_CHANGED');
    const stalePolicyView = await solar('invoice-test-stale-policy');
    assert.equal(stalePolicyView.body.invoice.can_rebuild, true);
    const stalePolicyVersion = stalePolicyView.body.invoice.version;
    const deniedStalePolicyRebuild = await call('solarcell','invoice-test-stale-policy',office,'rebuild',stalePolicyVersion,'{"reason":"Synthetic policy rebuild"}');
    assert.equal(deniedStalePolicyRebuild.status, 403);
    const rebuildReplies = await Promise.all(Array.from({length: 2}, () =>
      solar('invoice-test-stale-policy','rebuild',stalePolicyVersion,'{"reason":"Synthetic policy rebuild"}')));
    assert.deepEqual(rebuildReplies.map(result => result.status).sort(), [200,412]);
    const rebuiltPolicyDraft = (await solar('invoice-test-stale-policy')).body.invoice;
    assert.equal(rebuiltPolicyDraft.status, 'DRAFT');
    assert.equal(rebuiltPolicyDraft.id, stalePolicy.body.invoice.id);
    assert.equal(rebuiltPolicyDraft.reference, stalePolicy.body.invoice.reference);
    assert.equal(rebuiltPolicyDraft.financial_revision, stalePolicy.body.invoice.financial_revision + 1);
    assert.equal(rebuiltPolicyDraft.can_rebuild, false);
    const policyRevisions = await db.prepare(`SELECT revision,configuration_version,recovery_reason
      FROM accounting_invoice_revisions WHERE invoice_id=? ORDER BY revision`).bind(rebuiltPolicyDraft.id)
      .all<{revision:number;configuration_version:number;recovery_reason:string|null}>();
    assert.deepEqual(policyRevisions.results.map(row=>row.revision), [1,2]);
    assert.deepEqual(policyRevisions.results.map(row=>row.configuration_version), [2,3]);
    assert.deepEqual(policyRevisions.results.map(row=>row.recovery_reason), [null,'Synthetic policy rebuild']);

    await job('invoice-test-interrupted');
    const interrupted = await solar('invoice-test-interrupted', 'draft');
    assert.equal(interrupted.status, 200);
    await db.prepare(`UPDATE accounting_invoices SET status='SUBMITTING',version=version+1,claimed_at=?
      WHERE id=?`).bind('2026-12-01T00:00:00.000Z', interrupted.body.invoice.id).run();
    const recovered = await solar('invoice-test-interrupted', 'refresh', interrupted.body.invoice.version+1);
    assert.equal(recovered.body.invoice.status, 'UNCERTAIN');
    assert.equal(recovered.body.invoice.issue_code, 'RECEIPT_NOT_FOUND');
    assert.equal((await solar('invoice-test-interrupted', 'issue', recovered.body.invoice.version)).body.invoice.status, 'UNCERTAIN');
    assert.equal((await solar('invoice-test-interrupted', 'recover', recovered.body.invoice.version, '{"reason":"Synthetic review"}')).status, 409);
    assert.equal(await db.prepare('SELECT count(*) AS n FROM invoice_test_receipts').first('n'), 3);
    assert.equal((await db.prepare('PRAGMA foreign_key_check').all()).results.length, 0);

    await job('invoice-test-not-dispatched');
    await db.prepare("UPDATE accounting_direct_prices SET version=version+1,description='Fixture not dispatched' WHERE workspace_id='solarcell'").run();
    const unsent = (await solar('invoice-test-not-dispatched', 'draft')).body.invoice;
    const retained = await solar('invoice-test-not-dispatched', 'issue', unsent.version);
    assert.equal(retained.body.invoice.status, 'DRAFT');
    assert.equal(retained.body.invoice.can_recover, false);
    assert.equal(await db.prepare("SELECT outcome FROM accounting_invoice_attempt_outcomes WHERE invoice_id=?")
      .bind(unsent.id).first('outcome'), 'NOT_DISPATCHED');
    assert.equal(await db.prepare("SELECT count(*) AS n FROM invoice_test_receipts").first('n'), 3);
    await db.prepare("UPDATE accounting_direct_prices SET version=version+1,unit_cents=52000,description='Fixture rebuilt after local non-dispatch' WHERE workspace_id='solarcell'").run();
    const staleUnsent = await solar('invoice-test-not-dispatched');
    assert.equal(staleUnsent.body.invoice.can_rebuild, true);
    const rebuiltUnsent = await solar('invoice-test-not-dispatched','rebuild',staleUnsent.body.invoice.version,'{"reason":"Synthetic local non-dispatch rebuild"}');
    assert.equal(rebuiltUnsent.status, 200, JSON.stringify(rebuiltUnsent.body));
    assert.equal(rebuiltUnsent.body.invoice.id, unsent.id);
    assert.equal(rebuiltUnsent.body.invoice.reference, unsent.reference);
    assert.equal(rebuiltUnsent.body.invoice.total_cents, 52000);
    assert.equal(rebuiltUnsent.body.invoice.financial_revision, unsent.financial_revision + 1);
    assert.equal(rebuiltUnsent.body.invoice.can_rebuild, false);
    assert.equal(await db.prepare("SELECT count(*) AS n FROM accounting_invoice_attempt_outcomes WHERE invoice_id=? AND outcome='NOT_DISPATCHED' AND proof='LOCAL_NO_REQUEST' AND issue_code IS NOT NULL")
      .bind(unsent.id).first('n'), 1);

    await job('invoice-test-definitive-reject');
    await db.prepare("UPDATE accounting_direct_prices SET version=version+1,description='Fixture provider rejected' WHERE workspace_id='solarcell'").run();
    const prior = (await solar('invoice-test-definitive-reject', 'draft')).body.invoice;
    const rejectedReply = await solar('invoice-test-definitive-reject', 'issue', prior.version);
    const rejected = rejectedReply.body.invoice;
    assert.equal(rejected.status, 'REJECTED');
    assert.equal(rejected.can_recover, true);
    assert.equal((await solar('invoice-test-definitive-reject','refresh',rejected.version)).status, 409);
    assert.equal((await solar('invoice-test-definitive-reject','recover',rejected.version-1,'{"reason":"Synthetic correction"}')).status, 412);
    assert.equal((await solar('invoice-test-definitive-reject','recover',rejected.version,'{"reason":""}')).status, 400);
    const deniedRecovery = await call('solarcell','invoice-test-definitive-reject',office,'recover',rejected.version,'{"reason":"Synthetic correction"}');
    assert.equal(deniedRecovery.status, 403);
    await harness.update({workers: [{configPath:config, vars:{TEST_GENERATION:1}}]});
    db = (await worker.getEnv()).DB;
    const restarted = await solar('invoice-test-definitive-reject');
    assert.ok(restarted.instance && rejectedReply.instance);
    assert.notEqual(restarted.instance, rejectedReply.instance);
    assert.deepEqual(restarted.body.invoice, rejected);
    await db.prepare("UPDATE accounting_direct_prices SET version=version+1,unit_cents=119900,description='Fixture corrected' WHERE workspace_id='solarcell'").run();
    const requests = await Promise.all(Array.from({length: 2}, () =>
      solar('invoice-test-definitive-reject','recover',rejected.version,'{"reason":"Corrected approved direct price and details"}')));
    assert.deepEqual(requests.map(result=>result.status).sort(), [200,412]);
    const revised = (await solar('invoice-test-definitive-reject')).body.invoice;
    assert.equal(revised.id, prior.id);
    assert.equal(revised.reference, prior.reference);
    assert.equal(revised.status, 'DRAFT');
    assert.equal(revised.total_cents, 119900);
    assert.equal(revised.financial_revision, prior.financial_revision+1);
    const revisions = await db.prepare(`SELECT revision,json_extract(snapshot_json,'$.totalMinor') AS total,recovery_reason
      FROM accounting_invoice_revisions WHERE invoice_id=? ORDER BY revision`).bind(prior.id).all<{total:number; recovery_reason:string|null}>();
    assert.deepEqual(revisions.results.map(row=>row.total), [52000,119900]);
    assert.deepEqual(revisions.results.map(row=>row.recovery_reason), [null,'Corrected approved direct price and details']);
    const submitted = await solar('invoice-test-definitive-reject','issue',revised.version);
    assert.equal(submitted.body.invoice.status,'ISSUED');
    assert.equal(submitted.body.invoice.total_cents,119900);
    const outcomes = await db.prepare(`SELECT outcome,proof FROM accounting_invoice_attempt_outcomes
      WHERE invoice_id=? ORDER BY claim_version`).bind(prior.id).all<{outcome:string; proof:string|null}>();
    assert.deepEqual(outcomes.results.map(row=>[row.outcome,row.proof]), [['REJECTED','MYOB_HTTP_400_REQUIRED'],['ISSUED',null]]);
    await assert.rejects(db.prepare("DELETE FROM accounting_invoice_attempt_outcomes WHERE invoice_id=?").bind(prior.id).run(), /INVOICE_HISTORY_IMMUTABLE/);
    await assert.rejects(db.prepare(`INSERT OR REPLACE INTO accounting_invoice_revisions
      SELECT * FROM accounting_invoice_revisions WHERE invoice_id=?`).bind(prior.id).run(), /INVOICE_HISTORY_IMMUTABLE/);
    assert.equal(await db.prepare("SELECT count(*) AS n FROM invoice_test_receipts").first('n'), 4);
    assert.equal((await db.prepare('PRAGMA foreign_key_check').all()).results.length, 0);

    await job('invoice-test-rejected-history-rebuild');
    await db.prepare("UPDATE accounting_direct_prices SET version=version+1,description='Fixture provider rejected' WHERE workspace_id='solarcell'").run();
    const rejectedHistoryDraft = (await solar('invoice-test-rejected-history-rebuild','draft')).body.invoice;
    const rejectedHistory = (await solar('invoice-test-rejected-history-rebuild','issue',rejectedHistoryDraft.version)).body.invoice;
    assert.equal(rejectedHistory.status, 'REJECTED');
    const rejectedHistoryRecovered = await solar('invoice-test-rejected-history-rebuild','recover',rejectedHistory.version,'{"reason":"Preserve existing rejected recovery"}');
    assert.equal(rejectedHistoryRecovered.status, 200);
    assert.equal(rejectedHistoryRecovered.body.invoice.status, 'DRAFT');
    await db.prepare("UPDATE accounting_direct_prices SET version=version+1,unit_cents=121000,description='Fixture price changed after recovery' WHERE workspace_id='solarcell'").run();
    const recoveredView = await solar('invoice-test-rejected-history-rebuild');
    assert.equal(recoveredView.body.invoice.can_rebuild, false);
    const rebuildRejectedHistory = await solar('invoice-test-rejected-history-rebuild','rebuild',recoveredView.body.invoice.version,'{"reason":"Must not rebuild rejected history"}');
    assert.equal(rebuildRejectedHistory.status, 409);
    assert.equal((await solar('invoice-test-rejected-history-rebuild')).body.invoice.financial_revision,
      rejectedHistoryRecovered.body.invoice.financial_revision);
  } finally {
    await harness.close();
    rmSync(dir, {recursive:true,force:true});
  }
});

test('failed payment lookup leaves the last confirmed invoice receipt unchanged', { timeout: 90_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cabms-payment-lookup-failure-'));
  const migrations = join(dir, 'migrations');
  mkdirSync(migrations);
  const invoiceMigrationName = '0029_persistent_invoice_workflow.sql';
  const verified = loadVerifiedMigrations();
  for (const migration of verified) if (migration.name !== invoiceMigrationName && migration.name !== '0032_accounting_invoice_draft_rebuild.sql')
    writeFileSync(join(migrations, migration.name), migration.bytes);

  const firebase = await createFirebaseFixture();
  const config = join(dir, 'wrangler.json');
  const name = 'cabms-payment-lookup-failure-fixture';
  writeFileSync(config, JSON.stringify({
    name, main: resolve('tests/support/accountingInvoiceWorker.ts'), compatibility_date: '2026-10-28',
    compatibility_flags: ['nodejs_compat'],
    d1_databases: [{ binding: 'DB', database_name: name, database_id: name, migrations_dir: migrations }],
    vars: { ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test', TEST_PUBLIC_JWKS: JSON.stringify(firebase.jwks()) },
  }));
  const harness = createTestHarness({ workers: [{ configPath: config }] });
  try {
    await harness.listen();
    const worker = harness.getWorker(name);
    await worker.applyD1Migrations('DB');
    let db: D1Database = (await worker.getEnv()).DB;
    await installG01TestAuthFixtures(db);
    const admin = await firebase.token(G01_TEST_AUTH.ownerAdmin.uid, G01_TEST_AUTH.ownerAdmin.email);
    const actor = G01_TEST_AUTH.ownerAdmin.userId;
    const now = '2026-12-02T01:00:00.000Z';
    await db.batch([
      db.prepare("INSERT INTO customers(id,workspace_id,myob_customer_id,name,contact_person,email,sync_status,created_at,updated_at) VALUES('invoice-test-customer','solarcell','fixture-card','Synthetic Payment Customer','Fixture','payment@example.invalid','SYNCED',?,?)").bind(now, now),
      db.prepare("INSERT INTO customer_brand_affiliations VALUES('invoice-test-customer','solarcell','solarcell',?)").bind(now),
      db.prepare("INSERT INTO compliance_operations VALUES('payment-fixture-create','solarcell',?,'CREATE','payment-fixture-job',0,?)").bind(actor, 'a'.repeat(64)),
      db.prepare("INSERT INTO compliance_jobs(id,workspace_id,job_type_id,policy_id,title,operation_id,customer_name,site_address) VALUES('payment-fixture-job','solarcell','jt-solar-service','pol-solar-service-v1','Fixture invoice','payment-fixture-create','Synthetic Payment Customer','Synthetic site')"),
      db.prepare("INSERT INTO compliance_operations VALUES('payment-fixture-complete','solarcell',?,'COMPLETE','payment-fixture-job',1,?)").bind(actor, 'b'.repeat(64)),
      db.prepare("UPDATE compliance_jobs SET status='COMPLETED',version=2,operation_id='payment-fixture-complete' WHERE id='payment-fixture-job'"),
    ]);

    const invoiceMigration = verified.find(migration => migration.name === invoiceMigrationName);
    if (!invoiceMigration) throw new Error('Verified 0029 migration is absent');
    writeFileSync(join(migrations, invoiceMigrationName), invoiceMigration.bytes);
    await worker.applyD1Migrations('DB');
    db = (await worker.getEnv()).DB;
    await db.prepare(`INSERT INTO accounting_job_billing_events
      (workspace_id,job_id,version,customer_id,actor_id,reason,occurred_at)
      VALUES('solarcell','payment-fixture-job',1,'invoice-test-customer',?,'Synthetic billing fixture',?)`).bind(actor, now).run();
    await db.prepare('CREATE TABLE invoice_test_receipts(uid TEXT PRIMARY KEY,reference TEXT UNIQUE,receipt_json TEXT)').run();
    await db.prepare("UPDATE legal_issuers SET legal_issuer_name='Synthetic Payment Issuer',abn='12 345 678 901' WHERE workspace_id='solarcell'").run();
    await db.prepare(`INSERT INTO accounting_invoice_policy
      VALUES('solarcell',?,'iss_solarcell',1,'12345678901','Australia/Brisbane',14,?,?,?,1,1,?,?)`)
      .bind(COMPANY_GUID, '8f752571-be3e-400a-8b9e-d41442bc0011', '8f752571-be3e-400a-8b9e-d41442bc0012',
        '8f752571-be3e-400a-8b9e-d41442bc0013', actor, now).run();
    await db.prepare(`INSERT INTO accounting_direct_prices
      VALUES('solarcell','pol-solar-service-v1','Synthetic service',36950,'GST_FREE',1,1,?,?)`).bind(actor, now).run();

    const call = async (action?: string, version?: number) => {
      const response = await worker.fetch('http://localhost/api/v1/workspaces/solarcell/compliance-jobs/payment-fixture-job/invoice' + (action ? '?action=' + action : ''), {
        method: action ? 'POST' : 'GET', headers: {
          Authorization: 'Bearer ' + admin,
          ...(version === undefined ? {} : { 'If-Match': '"' + version + '"' }),
        },
      });
      return { status: response.status, body: await response.json() as any };
    };

    const draft = await call('draft');
    assert.equal(draft.status, 200, JSON.stringify(draft.body));
    const issued = await call('issue', draft.body.invoice.version);
    assert.equal(issued.status, 200, JSON.stringify(issued.body));
    assert.equal(issued.body.invoice.status, 'ISSUED');
    assert.equal(issued.body.invoice.payment_state, 'unpaid');
    const uid = issued.body.invoice.id;

    await db.prepare(`UPDATE invoice_test_receipts
      SET receipt_json=json_set(receipt_json,'$.paymentState','paid','$.balanceDueMinor',0,'$.rowVersion','2')
      WHERE uid=?`).bind(uid).run();
    const paid = await call('refresh', issued.body.invoice.version);
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal(paid.body.invoice.payment_state, 'paid');
    assert.equal(paid.body.invoice.balance_due_cents, 0);

    const before = await db.prepare(`SELECT status,provider_receipt_json,version FROM accounting_invoices
      WHERE workspace_id='solarcell' AND job_id='payment-fixture-job'`).first<{status:string; provider_receipt_json:string; version:number}>();
    assert.ok(before);
    await db.prepare('DELETE FROM invoice_test_receipts WHERE uid=?').bind(uid).run();
    const failedLookup = await call('refresh', paid.body.invoice.version);
    assert.equal(failedLookup.status, 409, JSON.stringify(failedLookup.body));
    assert.equal(failedLookup.body.code, 'INVOICE_REFRESH_UNVERIFIED');

    const after = await db.prepare(`SELECT status,provider_receipt_json,version FROM accounting_invoices
      WHERE workspace_id='solarcell' AND job_id='payment-fixture-job'`).first<{status:string; provider_receipt_json:string; version:number}>();
    assert.deepEqual(after, before);
    const current = await call();
    assert.equal(current.body.invoice.status, 'ISSUED');
    assert.equal(current.body.invoice.payment_state, 'paid');
    assert.equal(current.body.invoice.balance_due_cents, 0);
  } finally {
    await harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
