import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import test from 'node:test';
import type { D1Database } from '../../backend/db/d1.ts';
import { loadVerifiedMigrations } from '../../backend/db/migrate.ts';
import { MyobTokenVault } from '../../backend/modules/accounting/myob/security.ts';
import { createFirebaseFixture } from '../support/firebaseTokens.ts';
import { G01_TEST_AUTH, installG01TestAuthFixtures } from '../support/g01SyntheticFixtures.ts';

const { createTestHarness } = createRequire(import.meta.url)('wrangler');
const companyGuid = 'ed1538a2-94c4-4188-81c6-c21ee5bff73c';
const rejectedGuid = '33333333-3333-4333-8333-333333333333';
const callbackUrl = 'https://cabms.test/oauth/myob';

test('changed approved sales scope exposes admin reconnect while rejecting old-scope tokens', { timeout: 45_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'cabms-myob-scope-reconnect-'));
  const migrations = join(directory, 'migrations');
  mkdirSync(migrations);
  for (const migration of loadVerifiedMigrations()) writeFileSync(join(migrations, migration.name), migration.bytes);

  const firebase = await createFirebaseFixture();
  const name = `cabms-myob-scope-reconnect-${randomUUID()}`;
  const fixtureSecret = randomUUID();
  const config = join(directory, 'wrangler.json');
  writeFileSync(config, JSON.stringify({
    name, main: resolve('tests/support/myobSandboxWorker.ts'), compatibility_date: '2026-10-28',
    compatibility_flags: ['nodejs_compat'],
    d1_databases: [{ binding: 'DB', database_name: name, database_id: randomUUID(), migrations_dir: migrations }],
    vars: {
      ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test', TEST_PUBLIC_JWKS: JSON.stringify(firebase.jwks()),
      TEST_SECRET: fixtureSecret, MYOB_ACCOUNTING_MODE: 'sandbox', MYOB_SANDBOX_WORKSPACE: 'solarcell', MYOB_SANDBOX_COMPANY_GUID: companyGuid,
      MYOB_FORBIDDEN_PRODUCTION_GUID: rejectedGuid, MYOB_CLIENT_ID: 'fixture-id', MYOB_CLIENT_SECRET: 'fixture-secret',
      MYOB_CALLBACK_URI: callbackUrl, MYOB_TOKEN_ENCRYPTION_KEY: 'ab'.repeat(32), MYOB_SANDBOX_APPROVED_SALES_SCOPE: 'true',
      MYOB_SANDBOX_APPROVED_WRITES: 'true', MYOB_SANDBOX_TEST_CUSTOMER_IDS: 'CUST-REAUTH',
    },
  }));

  const harness = createTestHarness({ workers: [{ configPath: config }] });
  try {
    await harness.listen();
    const worker = harness.getWorker(name);
    await worker.applyD1Migrations('DB');
    const db: D1Database = (await worker.getEnv()).DB;
    await installG01TestAuthFixtures(db);

    const now = Date.now();
    const vault = new MyobTokenVault('ab'.repeat(32));
    const staleEnvelope = await vault.seal('solarcell', companyGuid, {
      accessToken: 'old-scope-access-token', refreshToken: 'old-scope-refresh-token', expiresAt: now + 3_600_000,
    });
    await db.batch([
      db.prepare(`INSERT INTO myob_company_owners(company_guid,owner_workspace_id,assigned_by,assigned_at)
        VALUES(?,?,?,?)`).bind(companyGuid, 'solarcell', G01_TEST_AUTH.ownerAdmin.userId, now),
      db.prepare(`INSERT INTO myob_sandbox_connections
        (workspace_id,company_guid,token_ciphertext,expires_at,sales_scope,status,connected_at,revision)
        VALUES('solarcell',?,?,?,0,'CONNECTED',?,1)`)
        .bind(companyGuid, staleEnvelope, now + 3_600_000, now),
    ]);

    const adminAccount = G01_TEST_AUTH.ownerAdmin;
    const staffAccount = G01_TEST_AUTH.officeStaff;
    const adminToken = await firebase.token(adminAccount.uid, adminAccount.email);
    const staffToken = await firebase.token(staffAccount.uid, staffAccount.email);
    const call = (path: string, bearer: string, body?: object) => worker.fetch('http://localhost' + path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + bearer, 'X-Fixture-Secret': fixtureSecret,
        ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });

    const status = await call('/api/v1/workspaces/solarcell/myob/status', adminToken);
    assert.equal(status.status, 200);
    assert.deepEqual(await status.json(), { connection_status: 'REAUTH_REQUIRED', configured: true, writes_enabled: true });

    const customerStatus = await call('/api/v1/workspaces/solarcell/customers/CUST-REAUTH/myob/status', adminToken);
    assert.equal(customerStatus.status, 200);
    assert.deepEqual(await customerStatus.json(), { operation: null, enabled: false },
      'customer sync stays hidden until the approved scope is reauthorized');

    const denied = await call('/api/v1/workspaces/solarcell/myob/authorize', staffToken, {});
    assert.equal(denied.status, 403, 'office staff must not start a scope-changing reconnect');

    const testEnv = await worker.getEnv();
    const { createWorkspaceMyobConnection } = await import('../../backend/modules/accounting/myob/routes.ts');
    const connection = createWorkspaceMyobConnection(testEnv, 'solarcell');
    assert.ok(connection);
    await assert.rejects(connection.accessToken(), error =>
      error instanceof Error && error.message === 'AUTHORIZATION_REQUIRED',
      'tokens granted without the currently approved sales scope remain unusable');

    const started = await call('/api/v1/workspaces/solarcell/myob/authorize', adminToken, {});
    assert.equal(started.status, 200);
    const authorizationUrl = new URL((await started.json() as { authorization_url: string }).authorization_url);
    assert.deepEqual(authorizationUrl.searchParams.get('scope')?.split(' ').sort(),
      ['sme-company-file', 'sme-contacts-customer', 'sme-sales'].sort());
    assert.equal(authorizationUrl.searchParams.get('redirect_uri'), callbackUrl);
    assert.equal(authorizationUrl.searchParams.get('prompt'), 'consent');
  } finally {
    await harness.close();
    const resolved = resolve(directory);
    const relativeToTemp = relative(resolve(tmpdir()), resolved);
    if (!relativeToTemp || relativeToTemp.startsWith('..' + sep)) throw new Error('Refusing to clean a non-temporary test directory');
    rmSync(resolved, { recursive: true, force: true });
  }
});
