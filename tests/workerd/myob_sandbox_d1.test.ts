import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import type { D1Database } from '../../backend/db/d1.ts';
import { loadVerifiedMigrations } from '../../backend/db/migrate.ts';
import { createFirebaseFixture } from '../support/firebaseTokens.ts';
import { G01_TEST_AUTH, installG01TestAuthFixtures } from '../support/g01SyntheticFixtures.ts';

const { createTestHarness } = createRequire(import.meta.url)('wrangler');
const migration = process.env.CABMS_MYOB_PROPOSED_MIGRATION;
const companyGuid = 'ed1538a2-94c4-4188-81c6-c21ee5bff73c';
const rejectedGuid = '33333333-3333-4333-8333-333333333333';
const callbackUrl = 'https://cabms.test/oauth/myob';

test('disposable Workerd/Sandbox fixture exercises authentication, token rotation, ambiguous create and versioned update',
  { timeout: 45_000, skip: !migration && 'Set CABMS_MYOB_PROPOSED_MIGRATION for exact disposable SQL preview' }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cabms-myob-disposable-'));
    const migrants = join(dir, 'migrations');
    mkdirSync(migrants);
    const fresh = process.env.CABMS_MYOB_FRESH_TEST === '1';
    const baseMigrations = loadVerifiedMigrations().filter(m => fresh || m.name !== '0028_myob_sandbox_accounting.sql');
    for (const m of baseMigrations) writeFileSync(join(migrants, m.name), m.bytes);
    const installProposal = () => writeFileSync(join(migrants, '0028_myob_sandbox_accounting.sql'), readFileSync(migration!));
    if (fresh) installProposal();
    const fixture = await createFirebaseFixture();
    const config = join(dir, 'wrangler.json');
    const name = `myob-test-${randomUUID()}`;
    const secret = randomUUID();
    writeFileSync(config, JSON.stringify({
      name, main: resolve('tests/support/myobSandboxWorker.ts'), compatibility_date: '2026-10-28',
      compatibility_flags: ['nodejs_compat'],
      d1_databases: [{ binding: 'DB', database_name: 'myob-disposable', database_id: randomUUID(), migrations_dir: migrants }],
      vars: {
        ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test', TEST_PUBLIC_JWKS: JSON.stringify(fixture.jwks()), TEST_SECRET: secret,
        MYOB_ACCOUNTING_MODE: 'sandbox',
        MYOB_SANDBOX_WORKSPACE: 'solarcell', MYOB_SANDBOX_COMPANY_GUID: companyGuid,
        MYOB_CLIENT_ID: 'fixture-id', MYOB_CLIENT_SECRET: 'fixture-secret',
        MYOB_CALLBACK_URI: callbackUrl, MYOB_TOKEN_ENCRYPTION_KEY: 'ab'.repeat(32),
        MYOB_SANDBOX_APPROVED_WRITES: 'true',
        MYOB_SANDBOX_TEST_CUSTOMER_IDS: 'CUST-ALLOWED,CUST-FOREIGN,CUST-COLLISION,CUST-CONFLICT-OWNER',
      },
    }));
    const harness = createTestHarness({ workers: [{ configPath: config }] });
    try {
      await harness.listen();
      const worker = harness.getWorker(name);
      await worker.applyD1Migrations('DB');
      if (!fresh) {
        installProposal();
        await worker.applyD1Migrations('DB');
      }
      const db: D1Database = (await worker.getEnv()).DB;
      await installG01TestAuthFixtures(db);
      const account = G01_TEST_AUTH.ownerAdmin;
      const admin = await fixture.token(account.uid, account.email);
      const staff = await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);
      const superAdmin = await fixture.token(G01_TEST_AUTH.superAdmin.uid, G01_TEST_AUTH.superAdmin.email);
      const call = (path: string, bearer: string, data?: object) => worker.fetch('http://localhost' + path, {
        method: data ? 'POST' : 'GET',
        headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json', 'X-Fixture-Secret': secret },
        ...(data ? { body: JSON.stringify(data) } : {}),
      });
      const stat = async () => (await call('/test/stats', staff)).json() as Promise<{ writes: number; exchanges: number; refreshes: number }>;
      assert.equal((await call('/api/v1/workspaces/solarcell/myob/authorize', staff, {})).status, 403);
      const start = await call('/api/v1/workspaces/solarcell/myob/authorize', admin, {});
      assert.equal(start.status, 200);
      const { authorization_url } = await start.json() as { authorization_url: string };
      const state = new URL(authorization_url).searchParams.get('state')!;
      function callback(id: string, callbackState = state) {
        return { callback_url: callbackUrl + '?' + new URLSearchParams({ businessId: id, businessName: 'MYOB Shared Sandbox 04', code: 'fixture-code', state: callbackState }) };
      }
      const wrongCompany = await call('/api/v1/workspaces/solarcell/myob/callback', admin, callback(rejectedGuid));
      assert.equal(wrongCompany.status, 403);
      assert.equal((await wrongCompany.json() as { code: string }).code, 'COMPANY_NOT_AUTHORIZED');
      assert.equal((await stat()).exchanges, 0);
      assert.equal((await call('/api/v1/workspaces/solarcell/myob/callback', admin, callback(companyGuid))).status, 200);
      assert.equal((await call('/api/v1/workspaces/solarcell/myob/callback', admin, callback(companyGuid))).status, 403);
      assert.equal((await stat()).exchanges, 1);
      const reconnect = await call('/api/v1/workspaces/solarcell/myob/authorize', admin, {});
      const reconnectState = new URL((await reconnect.json() as { authorization_url: string }).authorization_url).searchParams.get('state')!;
      const failedChange = await call('/api/v1/workspaces/solarcell/myob/callback', admin, callback(rejectedGuid, reconnectState));
      assert.equal(failedChange.status, 403);
      assert.equal((await failedChange.json() as { code: string }).code, 'COMPANY_NOT_AUTHORIZED');
      assert.equal((await stat()).exchanges, 1);
      const preserved = await (await call('/api/v1/workspaces/solarcell/myob/status', admin)).json() as { mode: string; connection_status: string; company_name: string | null };
      assert.equal(preserved.mode, 'sandbox');
      assert.equal(preserved.connection_status, 'CONNECTED_SANDBOX');
      assert.equal(preserved.company_name, 'MYOB Shared Sandbox 04');
      assert.equal((await call('/api/v1/workspaces/smart_home/myob/authorize', superAdmin, {})).status, 409);
      assert.equal((await stat()).exchanges, 1);
      const envelope = await db.prepare("SELECT token_ciphertext FROM myob_sandbox_connections WHERE workspace_id='solarcell'").first<string>('token_ciphertext');
      assert.ok(envelope && !envelope.includes('access-fixture') && !envelope.includes('refresh-fixture'));

      for (const id of ['CUST-ALLOWED', 'CUST-NOT-ALLOWED']) {
        await db.prepare(`INSERT INTO customers
          (id,workspace_id,myob_customer_id,name,contact_person,email,billing_address,sync_status,created_at,updated_at)
          VALUES(?,'solarcell','SYNTHETIC','CABMS QA Example','CABMS QA Example',?,'','SYNCED','fixture','fixture')`)
          .bind(id, id.toLowerCase() + '@example.test').run();
      }
      const create = { expected_version: 1, identity: { kind: 'company', name: 'CABMS QA Example' } };
      await db.prepare(`INSERT INTO customers
        (id,workspace_id,myob_customer_id,name,contact_person,email,billing_address,sync_status,created_at,updated_at)
        VALUES('CUST-FOREIGN','smart_home','SYNTHETIC','CABMS QA Foreign','CABMS QA Foreign','foreign@example.test','','SYNCED','fixture','fixture')`).run();
      const grant = '/api/v1/workspaces/solarcell/customers/CUST-ALLOWED/myob/reference-grant';
      const reference = '/api/v1/workspaces/smart_home/customers/CUST-FOREIGN/myob/reference';
      const target = { target_workspace_id: 'smart_home', target_customer_id: 'CUST-FOREIGN', target_customer_version: 1 };
      assert.equal((await call('/api/v1/workspaces/solarcell/customers/CUST-NOT-ALLOWED/myob/sync', staff, create)).status, 403);
      assert.equal((await stat()).writes, 0);
      const responses = await Promise.all([
        call('/api/v1/workspaces/solarcell/customers/CUST-ALLOWED/myob/sync', staff, create), call('/api/v1/workspaces/solarcell/customers/CUST-ALLOWED/myob/sync', staff, create),
        call('/api/v1/workspaces/smart_home/customers/CUST-FOREIGN/myob/sync', superAdmin,
          { ...create, identity: { kind: 'company', name: 'CABMS QA Foreign' } }),
      ]);
      assert.ok(responses.slice(0, 2).some((response: Response) => response.status === 200));
      assert.equal(responses[2].status, 409);
      const statsAfterCreate = await stat();
      assert.equal(statsAfterCreate.writes, 1);
      assert.equal(statsAfterCreate.refreshes, 1);
      const after = await (await call('/api/v1/workspaces/solarcell/customers/CUST-ALLOWED/myob/status', staff)).json() as { operation: { status: string } };
      assert.equal(after.operation.status, 'UNCERTAIN');
      assert.equal((await call(grant, superAdmin, target)).status, 409);
      assert.deepEqual(await (await call(reference, superAdmin)).json().then((x: any) => x.reference), null);
      assert.equal((await call('/api/v1/workspaces/solarcell/customers/CUST-ALLOWED/myob/sync', staff, create)).status, 200);
      assert.equal((await stat()).writes, 1);
      const reconciled = await (await call('/api/v1/workspaces/solarcell/customers/CUST-ALLOWED/myob/reconcile', staff, {})).json() as { operation: { status: string } };
      assert.equal(reconciled.operation.status, 'CONFIRMED');
      assert.equal((await stat()).writes, 1);
      assert.equal((await call(grant, admin, target)).status, 403);
      assert.equal((await call(reference, staff)).status, 403);
      assert.deepEqual((await Promise.all([call(grant, superAdmin, target), call(grant, superAdmin, target)])).map(r => r.status), [200, 200]);
      assert.deepEqual(await (await call(reference, superAdmin)).json().then((x: any) => x.reference), { status: 'LINKED' });
      await assert.rejects(db.prepare(`INSERT INTO myob_customer_operations
        (id,workspace_id,customer_id,company_guid,customer_version,config_digest,input_digest,input_snapshot,
         operation,status,provider_reference,created_at,actor_user_id)
        VALUES('foreign-operation','smart_home','CUST-FOREIGN',?,1,'fixture','fixture','{}','CREATE','CLAIMED','CBB000000000000',1,?)`)
        .bind(companyGuid, G01_TEST_AUTH.superAdmin.userId).run(), /MYOB_CUSTOMER_REFERENCE_READ_ONLY/);
      assert.equal((await call('/api/v1/workspaces/smart_home/customers/CUST-FOREIGN/myob/sync', superAdmin,
        { ...create, identity: { kind: 'company', name: 'CABMS QA Foreign' } })).status, 409);
      assert.equal((await stat()).writes, 1);
      await db.batch([
        db.prepare("INSERT INTO users(id,email,display_name,created_at,updated_at) VALUES('target-office','target-office@example.invalid','Target-only staff',datetime('now'),datetime('now'))"),
        db.prepare("INSERT INTO user_identity_mappings(id,user_id,provider_id,provider_subject_id,created_at) VALUES('target-map','target-office','firebase','target-office',datetime('now'))"),
        db.prepare("INSERT INTO workspace_memberships(id,workspace_id,user_id,role,created_at,updated_at) VALUES('target-membership','smart_home','target-office','office_staff',datetime('now'),datetime('now'))"),
      ]);
      const targetStaff = await fixture.token('target-office', 'target-office@example.invalid');
      assert.deepEqual(await (await call(reference, targetStaff)).json().then((x: any) => x.reference), { status: 'LINKED' });
      assert.equal((await call('/api/v1/workspaces/solarcell/customers/CUST-ALLOWED/myob/status', targetStaff)).status, 403);
      await db.prepare("UPDATE customers SET version=2 WHERE id='CUST-FOREIGN'").run();
      assert.deepEqual(await (await call(reference, superAdmin)).json().then((x: any) => x.reference), { status: 'STALE' });
      assert.equal((await call(grant, superAdmin, target)).status, 409);
      assert.equal((await call(grant, superAdmin, { ...target, target_customer_version: 2 })).status, 200);
      await db.prepare("UPDATE customers SET billing_address='Fixture update',version=2 WHERE id='CUST-ALLOWED'").run();
      const updated = await (await call('/api/v1/workspaces/solarcell/customers/CUST-ALLOWED/myob/sync', staff, { ...create, expected_version: 2 })).json() as { operation: { status: string } };
      assert.equal(updated.operation.status, 'CONFIRMED');
      assert.equal((await stat()).writes, 2);
      const link = await db.prepare("SELECT provider_version,customer_version FROM myob_customer_links WHERE customer_id='CUST-ALLOWED'").first();
      assert.deepEqual(link, { provider_version: 'v2', customer_version: 2 });
      await db.batch([
        db.prepare(`INSERT INTO customers (id,workspace_id,myob_customer_id,name,contact_person,email,billing_address,
          sync_status,created_at,updated_at,myob_provider_kind) VALUES
          ('CUST-COLLISION','solarcell','SYNTHETIC','CABMS QA Collision','QA Contact','collision@example.test','','SYNCED','fixture','fixture','SYNTHETIC'),
          ('CUST-CONFLICT-OWNER','solarcell','44444444-4444-4444-8444-444444444444','CABMS QA Conflict','QA Contact',
            'conflict@example.test','','SYNCED','fixture','fixture','SANDBOX')`),
        db.prepare(`INSERT INTO myob_customer_links VALUES ('solarcell','CUST-CONFLICT-OWNER',?,
          '44444444-4444-4444-8444-444444444444','v1','CBAAAAAAAAAAAAA',1,1)`).bind(companyGuid),
      ]);
      assert.equal((await call('/api/v1/workspaces/solarcell/customers/CUST-CONFLICT-OWNER/myob/reference-grant',
        superAdmin, { ...target, target_customer_version: 2 })).status, 409);
      const collision = await (await call('/api/v1/workspaces/solarcell/customers/CUST-COLLISION/myob/sync', staff,
        { ...create, identity: { kind: 'company', name: 'CABMS QA Collision' } })).json() as { operation: { status: string; error_code: string } };
      assert.equal(collision.operation.status, 'UNCERTAIN');
      assert.equal(collision.operation.error_code, 'CONFLICT');
      assert.equal(await db.prepare("SELECT count(*) AS n FROM myob_customer_links WHERE company_guid=? AND provider_uid=?")
        .bind(companyGuid, '22222222-2222-4222-8222-222222222222').first('n'), 1);
      await call('/api/v1/workspaces/solarcell/customers/CUST-COLLISION/myob/reconcile', staff, {});
      assert.equal((await stat()).writes, 3);
      await assert.rejects(db.prepare("UPDATE myob_customer_operations SET customer_version=99 WHERE customer_id='CUST-ALLOWED'").run());
      assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, []);
    } finally {
      await harness.close();
    }
  });
