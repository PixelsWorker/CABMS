import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import type { D1Database } from '../../backend/db/d1.ts';
import { loadVerifiedMigrations } from '../../backend/db/migrate.ts';
import { createFirebaseFixture } from '../support/firebaseTokens.ts';
import { G01_TEST_AUTH, installG01TestAuthFixtures } from '../support/g01SyntheticFixtures.ts';

const { createTestHarness } = createRequire(import.meta.url)('wrangler');
const companyGuid = '11111111-2222-3333-4444-555555555555';
const wrongGuid = '33333333-3333-4333-8333-333333333333';
const callbackUrl = 'https://cabms.example.com/oauth/myob';

test('Workerd/D1 production MYOB: 0001-0032 + read-only schema proposal, fake upstream, OAuth security, refresh races, and failed reconnect preservation',
  { timeout: 90_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cabms-myob-prod-'));
    const migrants = join(dir, 'migrations');
    mkdirSync(migrants);
    for (const m of loadVerifiedMigrations()) {
      writeFileSync(join(migrants, m.name), m.bytes);
    }
    writeFileSync(
      join(migrants, '0036_production_accounting_isolated.sql'),
      readFileSync(resolve(process.cwd(), 'proposals/myob_production_readonly_connection.review.forward.sql')),
    );

    const fixture = await createFirebaseFixture();
    const config = join(dir, 'wrangler.json');
    const name = `myob-prod-test-${randomUUID()}`;
    const secret = randomUUID();
    writeFileSync(config, JSON.stringify({
      name,
      main: resolve('tests/support/myobProductionWorker.ts'),
      compatibility_date: '2026-10-28',
      compatibility_flags: ['nodejs_compat'],
      d1_databases: [{ binding: 'DB', database_name: 'myob-prod-disposable', database_id: randomUUID(), migrations_dir: migrants }],
      vars: {
        ENVIRONMENT: 'test',
        FIREBASE_PROJECT_ID: 'cabms-test',
        TEST_PUBLIC_JWKS: JSON.stringify(fixture.jwks()),
        TEST_SECRET: secret,
        MYOB_ACCOUNTING_MODE: 'production',
        MYOB_PRODUCTION_WORKSPACES: 'solarcell,smart_home,cctv',
        MYOB_PRODUCTION_COMPANY_GUID: '',
        MYOB_PRODUCTION_COMPANY_NAME: '',
        MYOB_CLIENT_ID: 'prod-client-id',
        MYOB_CLIENT_SECRET: 'prod-client-secret',
        MYOB_CALLBACK_URI: callbackUrl,
        MYOB_TOKEN_ENCRYPTION_KEY: 'cd'.repeat(32),
      },
    }));

    const harness = createTestHarness({ workers: [{ configPath: config }] });
    try {
      await harness.listen();
      const worker = harness.getWorker(name);
      await worker.applyD1Migrations('DB');
      const db: D1Database = (await worker.getEnv()).DB;
      await installG01TestAuthFixtures(db);

      // Seed second super_admin for actor mismatch test
      await db.prepare(
        `INSERT INTO users (id, email, display_name, disabled, created_at, updated_at) VALUES ('usr_super_2', 'super2@example.test', 'Super Two', 0, '2026-12-15T00:00:00.000Z', '2026-12-15T00:00:00.000Z')`,
      ).run();
      await db.prepare(
        `INSERT INTO user_identity_mappings (id, user_id, provider_id, provider_subject_id, created_at)
         VALUES ('map_super_2', 'usr_super_2', 'firebase', 'uid-super-2', '2026-12-15T00:00:00.000Z')`,
      ).run();
      await db.prepare(
        `INSERT INTO workspace_memberships (id, workspace_id, user_id, role, created_at, updated_at)
         VALUES ('mem_super_2', 'solarcell', 'usr_super_2', 'super_admin', '2026-12-15T00:00:00.000Z', '2026-12-15T00:00:00.000Z')`,
      ).run();

      await db.prepare(
        `INSERT INTO accounting_production_company (singleton_id, company_guid, expected_company_name, identity_verified_by, identity_verified_in_workspace, identity_verified_at)
         VALUES (1, ?, 'Verified Client Pty Ltd', ?, 'solarcell', '2026-12-15T00:00:00.000Z')`,
      ).bind(companyGuid, G01_TEST_AUTH.superAdmin.userId).run();
      for (const ws of ['solarcell', 'smart_home', 'cctv']) {
        await db.prepare(
          `INSERT INTO accounting_production_workspaces (workspace_id, company_singleton_id, enabled, authorized_by, authorized_at)
           VALUES (?, 1, 1, ?, '2026-12-15T00:00:00.000Z')`,
        ).bind(ws, G01_TEST_AUTH.superAdmin.userId).run();
      }

      const super1 = await fixture.token(G01_TEST_AUTH.superAdmin.uid, G01_TEST_AUTH.superAdmin.email);
      const super2 = await fixture.token('uid-super-2', 'super2@example.test');
      const owner = await fixture.token(G01_TEST_AUTH.ownerAdmin.uid, G01_TEST_AUTH.ownerAdmin.email);
      const staff = await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);

      const call = (path: string, bearer: string, method = 'GET', data?: object) =>
        worker.fetch('http://localhost' + path, {
          method,
          headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json', 'X-Fixture-Secret': secret },
          ...(data ? { body: JSON.stringify(data) } : {}),
        });
      const setScenario = (s: string) => call('/test/scenario', super1, 'POST', { scenario: s });
      const stats = async () => (await call('/test/stats', super1)).json() as Promise<{ exchanges: number; refreshes: number; probes: number; missingApiKeys: number }>;
      const makeCb = (state: string, id = companyGuid, nameArg = 'Verified Client Pty Ltd') => ({
        callback_url: `${callbackUrl}?${new URLSearchParams({ businessId: id, businessName: nameArg, code: 'auth-code-1', state })}`,
      });

      // 1. RBAC: owner_admin & office_staff cannot authorize; customer writes 403 WRITE_DISABLED
      assert.equal((await call('/api/v1/workspaces/solarcell/myob/authorize', owner, 'POST', {})).status, 403);
      assert.equal((await call('/api/v1/workspaces/solarcell/myob/authorize', staff, 'POST', {})).status, 403);
      assert.equal((await call('/api/v1/workspaces/solarcell/customers/c1/myob/sync', staff, 'POST', {})).status, 403);

      // 2. Wrong company GUID rejected before token exchange
      const s1 = await (await call('/api/v1/workspaces/solarcell/myob/authorize', super1, 'POST', {})).json() as { state: string };
      assert.equal((await call('/api/v1/workspaces/solarcell/myob/callback', super1, 'POST', makeCb(s1.state, wrongGuid))).status, 403);
      assert.equal((await stats()).exchanges, 0);

      // 3. Actor mismatch rejected before claim
      assert.equal((await call('/api/v1/workspaces/solarcell/myob/callback', super2, 'POST', makeCb(s1.state))).status, 403);
      assert.equal((await stats()).exchanges, 0);

      // 4. Redirect response on token exchange fails closed
      await setScenario('token_redirect');
      assert.equal((await call('/api/v1/workspaces/solarcell/myob/callback', super1, 'POST', makeCb(s1.state))).status, 502);

      // 5. Absent scopes & invalid tokens rejected
      const s2 = await (await call('/api/v1/workspaces/solarcell/myob/authorize', super1, 'POST', {})).json() as { state: string };
      await setScenario('absent_scopes');
      assert.equal((await call('/api/v1/workspaces/solarcell/myob/callback', super1, 'POST', makeCb(s2.state))).status, 502);

      const s3 = await (await call('/api/v1/workspaces/solarcell/myob/authorize', super1, 'POST', {})).json() as { state: string };
      await setScenario('invalid_tokens');
      assert.equal((await call('/api/v1/workspaces/solarcell/myob/callback', super1, 'POST', makeCb(s3.state))).status, 502);

      // 6. Concurrent callbacks: 1 succeeds, 1 fails, only 1 exchange for that session
      const s4 = await (await call('/api/v1/workspaces/solarcell/myob/authorize', super1, 'POST', {})).json() as { state: string };
      await setScenario('ok');
      const beforeExchanges = (await stats()).exchanges;
      const [c1, c2] = await Promise.all([
        call('/api/v1/workspaces/solarcell/myob/callback', super1, 'POST', makeCb(s4.state)),
        call('/api/v1/workspaces/solarcell/myob/callback', super1, 'POST', makeCb(s4.state)),
      ]);
      const rejectedStatus = [c1.status, c2.status].find(status => status !== 200);
      assert.ok(rejectedStatus === 400 || rejectedStatus === 409);
      const rejectedCallback = c1.status === 200 ? c2 : c1;
      const rejectedBody = await rejectedCallback.json() as { code: string };
      assert.equal(rejectedCallback.status, rejectedStatus);
      assert.equal(rejectedBody.code, rejectedStatus === 409 ? 'OAUTH_SESSION_ALREADY_CLAIMED' : 'INVALID_OAUTH_STATE');
      assert.equal((await stats()).exchanges, beforeExchanges + 1);

      // 7. Failed reconnect preserves existing CONNECTED_PRODUCTION connection
      const s5 = await (await call('/api/v1/workspaces/solarcell/myob/authorize', super1, 'POST', {})).json() as { state: string };
      await setScenario('wrong_probe_company');
      assert.equal((await call('/api/v1/workspaces/solarcell/myob/callback', super1, 'POST', makeCb(s5.state))).status, 403);
      await setScenario('ok');
      const stAfterFail = await (await call('/api/v1/workspaces/solarcell/myob/status', super1)).json() as { connection_status: string };
      assert.equal(stAfterFail.connection_status, 'CONNECTED_PRODUCTION');
      const probesBeforeStatus = (await stats()).probes;
      const verifiedStatusResponse = await call('/api/v1/workspaces/solarcell/myob/status', super1);
      assert.equal(verifiedStatusResponse.status, 200);
      const verifiedStatusText = await verifiedStatusResponse.text();
      const verifiedStatus = JSON.parse(verifiedStatusText) as { read_access_verified: boolean };
      assert.equal(verifiedStatus.read_access_verified, true);
      assert.equal((await stats()).probes, probesBeforeStatus + 2);
      assert.equal(verifiedStatusText.includes('Test Customer'), false);
      assert.equal(verifiedStatusText.includes('cust-1'), false);
      const accountOptionsResponse = await call('/api/v1/workspaces/solarcell/myob/catalog/accounts', super1);
      assert.equal(accountOptionsResponse.status, 200);
      assert.deepEqual(await accountOptionsResponse.json(), { items: [{
        uid: 'aaaaaaaa-1111-4111-8111-111111111111', name: 'Sales', display_id: '4-1000', classification: 'Income',
      }] });
      const taxOptionsResponse = await call('/api/v1/workspaces/solarcell/myob/catalog/tax-codes', super1);
      assert.equal(taxOptionsResponse.status, 200);
      const taxOptionsText = await taxOptionsResponse.text();
      assert.deepEqual(JSON.parse(taxOptionsText), { items: [{
        uid: 'dddddddd-4444-4444-8444-444444444444', code: 'GST', description: 'Goods and Services Tax', type: 'GST_VAT', rate: 10,
      }] });
      assert.equal(taxOptionsText.includes('Private ledger details'), false);
      assert.equal((await call('/api/v1/workspaces/solarcell/myob/catalog/accounts', super1, 'POST', {})).status, 403);

      await db.prepare("UPDATE legal_issuers SET abn='12 345 678 901', version=version+1 WHERE workspace_id='solarcell'").run();
      const policyUrl = '/api/v1/workspaces/solarcell/myob/accounting-policy';
      const policyBefore = await (await call(policyUrl, super1)).json() as {policy: unknown; legal_issuers: Array<{id: string}>; company_guid: string};
      assert.equal(policyBefore.policy, null);
      assert.equal(policyBefore.company_guid, companyGuid);
      assert.ok(policyBefore.legal_issuers.some(issuer => issuer.id === 'iss_solarcell'));
      const policySavedResponse = await call(policyUrl, super1, 'PUT', {
        expected_version: null, legal_issuer_id: 'iss_solarcell', sales_account_uid: 'aaaaaaaa-1111-4111-8111-111111111111',
        gst_tax_code_uid: 'dddddddd-4444-4444-8444-444444444444', gst_free_tax_code_uid: null,
        timezone: 'Australia/Brisbane', due_days: 14, enabled: true,
      });
      assert.equal(policySavedResponse.status, 200);
      const savedPolicy = await policySavedResponse.json() as {policy: {version: number; company_guid: string; issuer_abn: string; enabled: number}};
      assert.equal(savedPolicy.policy.version, 1);
      assert.equal(savedPolicy.policy.company_guid, companyGuid);
      assert.equal(savedPolicy.policy.issuer_abn, '12345678901');
      assert.equal(savedPolicy.policy.enabled, 1);
      const invalidPolicyResponse = await call(policyUrl, super1, 'PUT', {
        expected_version: 1, legal_issuer_id: 'iss_solarcell', sales_account_uid: 'ffffffff-1111-4111-8111-111111111111',
        gst_tax_code_uid: 'dddddddd-4444-4444-8444-444444444444', gst_free_tax_code_uid: null,
        timezone: 'Australia/Brisbane', due_days: 14, enabled: true,
      });
      assert.equal(invalidPolicyResponse.status, 400);
      assert.equal(await db.prepare("SELECT version FROM accounting_invoice_policy WHERE workspace_id='solarcell'").first<number>('version'), 1);

      // Seed a workspace customer link in this disposable D1 only.
      const mappedUid = '44444444-5555-4666-8777-888888888888';
      await db.prepare(`INSERT INTO myob_company_owners(company_guid,owner_workspace_id,assigned_by,assigned_at)
        VALUES(?,?,?,?)`).bind(companyGuid, 'solarcell', G01_TEST_AUTH.superAdmin.userId, Date.now()).run();
      await db.prepare(`INSERT INTO myob_sandbox_connections
        (workspace_id,company_guid,token_ciphertext,expires_at,sales_scope,status,connected_at)
        VALUES(?,?,? ,?,1,'CONNECTED',?)`).bind('solarcell', companyGuid, 'isolated-link-fixture', Date.now() + 3600000, Date.now()).run();
      await db.prepare(`INSERT INTO customers(id,workspace_id,myob_customer_id,name,contact_person,email,sync_status,created_at,updated_at)
        VALUES('CUST-MAPPED','solarcell',?,'Fixture Customer','Fixture Customer','fixture@example.test','SYNCED','fixture','fixture')`).bind(mappedUid).run();
      await db.prepare(`INSERT INTO myob_customer_links
        (workspace_id,customer_id,company_guid,provider_uid,provider_version,provider_reference,customer_version,synced_at)
        VALUES('solarcell','CUST-MAPPED',?,?,'1','CABMS-FIXTURE-1',1,?)`).bind(companyGuid, mappedUid, Date.now()).run();

      // 8. Refresh race: expire token, run 2 concurrent read calls -> only 1 refresh
      await setScenario('ok');
      await db.prepare(`UPDATE myob_production_connection SET token_expires_at = '2020-01-01T00:00:00.000Z' WHERE singleton_id = 1`).run();
      const raceRes = await call('/test/read-race', super1, 'POST', {});
      assert.equal(raceRes.status, 200);
      const raceBody = await raceRes.json() as { s1: number; s2: number; refreshes: number };
      assert.equal(raceBody.s1, 200);
      assert.equal(raceBody.s2, 200);
      assert.equal(raceBody.refreshes, 1);

      await db.prepare(`UPDATE myob_production_connection SET token_expires_at = '2020-01-01T00:00:00.000Z' WHERE singleton_id = 1`).run();
      const refreshesBeforeCustomerRead = (await stats()).refreshes;
      const customerRead = await call('/api/v1/workspaces/solarcell/customers/CUST-MAPPED/myob/status', staff);
      assert.equal(customerRead.status, 200);
      const customerReadText = await customerRead.text();
      const customerReadBody = JSON.parse(customerReadText) as { customer_linked: boolean; read_access_verified: boolean; writes_enabled: boolean };
      assert.equal(customerReadBody.customer_linked, true);
      assert.equal(customerReadBody.read_access_verified, true);
      assert.equal(customerReadBody.writes_enabled, false);
      assert.equal(customerReadText.includes('Private Customer Name'), false);
      assert.equal(customerReadText.includes('private@example.test'), false);
      assert.equal((await stats()).refreshes, refreshesBeforeCustomerRead + 1);
      assert.equal((await stats()).missingApiKeys, 0);

      // 9. Revoked workspace grant blocks status/reads on that workspace
      await db.prepare(`UPDATE accounting_production_workspaces SET enabled = 0 WHERE workspace_id = 'cctv'`).run();
      const cctvSt = await (await call('/api/v1/workspaces/cctv/myob/status', super1)).json() as { workspace_granted: boolean };
      assert.equal(cctvSt.workspace_granted, false);
    } catch (err) {
      console.error('TEST_ERR:', err);
      throw err;
    } finally {
      await harness.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

test('Workerd/D1 production MYOB company discovery verifies callback identity without grants or token persistence',
  { timeout: 90_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cabms-myob-discovery-'));
    const migrants = join(dir, 'migrations');
    mkdirSync(migrants);
    for (const m of loadVerifiedMigrations()) writeFileSync(join(migrants, m.name), m.bytes);
    writeFileSync(join(migrants, '0036_production_accounting_isolated.sql'),
      readFileSync(resolve(process.cwd(), 'proposals/myob_production_readonly_connection.review.forward.sql')));
    const fixture = await createFirebaseFixture();
    const config = join(dir, 'wrangler.json');
    const name = `myob-discovery-test-${randomUUID()}`;
    const secret = randomUUID();
    writeFileSync(config, JSON.stringify({
      name,
      main: resolve('tests/support/myobProductionWorker.ts'),
      compatibility_date: '2026-10-28',
      compatibility_flags: ['nodejs_compat'],
      d1_databases: [{ binding: 'DB', database_name: 'myob-discovery-disposable', database_id: randomUUID(), migrations_dir: migrants }],
      vars: {
        ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test', TEST_PUBLIC_JWKS: JSON.stringify(fixture.jwks()), TEST_SECRET: secret,
        MYOB_ACCOUNTING_MODE: 'production', MYOB_PRODUCTION_WORKSPACES: 'solarcell,smart_home,cctv',
        MYOB_PRODUCTION_COMPANY_GUID: '', MYOB_PRODUCTION_COMPANY_NAME: '',
        MYOB_CLIENT_ID: 'prod-client-id', MYOB_CLIENT_SECRET: 'prod-client-secret',
        MYOB_CALLBACK_URI: callbackUrl,
      },
    }));
    const harness = createTestHarness({ workers: [{ configPath: config }] });
    try {
      await harness.listen();
      const worker = harness.getWorker(name);
      await worker.applyD1Migrations('DB');
      const db: D1Database = (await worker.getEnv()).DB;
      await installG01TestAuthFixtures(db);
      const companyColumns = await db.prepare('PRAGMA table_info(accounting_production_company)').all<{ name: string }>();
      assert.equal(companyColumns.results.some(column => column.name === 'legal_issuer_name' || column.name === 'issuer_abn'), false);
      const superAdmin = await fixture.token(G01_TEST_AUTH.superAdmin.uid, G01_TEST_AUTH.superAdmin.email);
      const call = (path: string, method = 'GET', data?: object) => worker.fetch('http://localhost' + path, {
        method,
        headers: { Authorization: 'Bearer ' + superAdmin, 'Content-Type': 'application/json', 'X-Fixture-Secret': secret },
        ...(data ? { body: JSON.stringify(data) } : {}),
      });
      const before = await (await call('/api/v1/workspaces/solarcell/myob/status')).json() as { company_discovery_available?: boolean; configured: boolean };
      assert.equal(before.configured, false);
      assert.equal(before.company_discovery_available, true);
      const started = await (await call('/api/v1/workspaces/solarcell/myob/authorize', 'POST', {})).json() as { authorization_url: string };
      const authorization = new URL(started.authorization_url);
      assert.equal(authorization.searchParams.get('scope'), 'sme-company-file');
      assert.equal(authorization.searchParams.get('prompt'), 'consent');
      await call('/test/scenario', 'POST', { scenario: 'company_discovery' });
      const callback = new URL(callbackUrl);
      callback.search = new URLSearchParams({
        code: 'identity-only-code', state: authorization.searchParams.get('state')!,
        businessId: companyGuid, businessName: 'Verified Client Pty Ltd',
      }).toString();
      const tamperedCallback = new URL(callback);
      const originalState = tamperedCallback.searchParams.get('state')!;
      tamperedCallback.searchParams.set('state', (originalState.startsWith('A') ? 'B' : 'A') + originalState.slice(1));
      assert.equal((await call('/api/v1/workspaces/solarcell/myob/callback', 'POST', { callback_url: tamperedCallback.toString() })).status, 400);
      const response = await call('/api/v1/workspaces/solarcell/myob/callback', 'POST', { callback_url: callback.toString() });
      assert.equal(response.status, 200);
      const discovery = await response.json() as { discovery_status: string; company_guid: string; company_name: string; tokens_persisted: boolean; confirmation_receipt: string };
      assert.equal(discovery.discovery_status, 'VERIFIED');
      assert.equal(discovery.company_guid, companyGuid);
      assert.equal(discovery.company_name, 'Verified Client Pty Ltd');
      assert.equal(discovery.tokens_persisted, false);
      assert.ok(discovery.confirmation_receipt);
      assert.equal(await db.prepare('SELECT count(*) AS n FROM accounting_production_company').first<number>('n'), 0,
        'discovery alone does not persist company identity');
      assert.equal(await db.prepare('SELECT count(*) AS n FROM accounting_production_workspaces').first<number>('n'), 0);
      assert.equal(await db.prepare('SELECT count(*) AS n FROM myob_production_connection').first<number>('n'), 0);
      assert.equal(await db.prepare('SELECT count(*) AS n FROM myob_production_oauth_sessions').first<number>('n'), 0);
      const confirmation = await call('/api/v1/workspaces/solarcell/myob/authorize', 'POST', {
        company_confirmation_receipt: discovery.confirmation_receipt,
      });
      assert.equal(confirmation.status, 200);
      assert.deepEqual(await confirmation.json(), {
        identity_status: 'CONFIRMED', company_guid: companyGuid, company_name: 'Verified Client Pty Ltd',
      });
      assert.equal(await db.prepare('SELECT count(*) AS n FROM accounting_production_company').first<number>('n'), 1,
        'explicit protected confirmation persists only immutable identity metadata');
      assert.equal(await db.prepare('SELECT count(*) AS n FROM myob_production_connection').first<number>('n'), 0,
        'confirmation does not persist OAuth tokens');
      const confirmedStatus = await (await call('/api/v1/workspaces/solarcell/myob/status')).json() as {
        configured: boolean; company_guid: string; company_name: string; workspace_granted: boolean;
      };
      assert.equal(confirmedStatus.configured, true);
      assert.equal(confirmedStatus.company_guid, companyGuid);
      assert.equal(confirmedStatus.company_name, 'Verified Client Pty Ltd');
      assert.equal(confirmedStatus.workspace_granted, false);
      const stats = await (await call('/test/stats')).json() as { exchanges: number; probes: number; missingApiKeys: number };
      assert.deepEqual(stats, { exchanges: 1, refreshes: 0, probes: 1, missingApiKeys: 0, scenario: 'company_discovery' });
    } finally {
      await harness.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
