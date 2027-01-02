import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import type { D1Database } from '../../backend/db/d1.ts';
import { loadVerifiedMigrations } from '../../backend/db/migrate.ts';
import { handleIntegrations, type OAuthAdapter } from '../../backend/workers/routes/integrations.ts';
import { G01_TEST_AUTH, installG01TestAuthFixtures } from '../support/g01SyntheticFixtures.ts';

const { createTestHarness } = createRequire(import.meta.url)('wrangler');

test('G6 recovery claims and late provider result stay fenced on disposable Workerd/D1', { timeout: 90_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cabms-g6-recovery-d1-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const migrationsDir = join(dir, 'migrations'); mkdirSync(migrationsDir);
  for (const migration of loadVerifiedMigrations()) writeFileSync(join(migrationsDir, migration.name), migration.bytes);
  const fixture = await import('../support/firebaseTokens.ts').then(m => m.createFirebaseFixture());
  const name = `g6-recovery-${randomUUID()}`;
  const secret = randomUUID();
  const config = join(dir, 'wrangler.json');
  writeFileSync(config, JSON.stringify({
    name, main: resolve('tests/support/worker.ts'), compatibility_date: '2026-10-28',
    compatibility_flags: ['nodejs_compat'],
    d1_databases: [{ binding: 'DB', database_name: 'g6-recovery-disposable', database_id: randomUUID(), migrations_dir: migrationsDir }],
    vars: { ENVIRONMENT: 'test', TEST_PUBLIC_JWKS: JSON.stringify(fixture.jwks()), TEST_RUN_ID: randomUUID(), TEST_SETUP_SECRET: secret },
  }));
  const harness = createTestHarness({ workers: [{ configPath: config }] });
  try {
    await harness.listen();
    const worker = harness.getWorker(name); await worker.applyD1Migrations('DB');
    const db: D1Database = (await worker.getEnv()).DB;
    await installG01TestAuthFixtures(db);
    for (const table of ['cross_company_commands', 'cross_company_record_responsibilities', 'integration_provider_operation_claims']) {
      assert.ok(await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").bind(table).first(), `${table} exists after 0051–0053 chain`);
    }
    const admin = G01_TEST_AUTH.superAdmin;
    const subject = admin.uid;
    const auth = { authenticateRequest: async () => ({ userId: admin.userId, providerSubjectId: subject }) } as any;
    const env = { DB: db, ENVIRONMENT: 'test' } as any;
    const postRecovery = (operationId: string, claimedAtMs: number) => handleIntegrations(
      new Request('https://local.invalid/recover', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider_may_still_be_processing: true, operation_id: operationId, claimed_at_ms: claimedAtMs }) }),
      env, 'solarcell', ['connections', 'g6-mail', 'recover'], 'req-g6-recovery', auth, {});

    await db.prepare(`INSERT INTO integration_connections(connection_id,provider,state,revision,created_at_ms,updated_at_ms,authorized_workspace_id,authorized_by_user_id,updated_by_user_id)
      VALUES('g6-mail','gmail','ACTIVE',1,1,1,'solarcell',? ,?)`).bind(admin.userId, admin.userId).run();
    await db.prepare(`INSERT INTO integration_provider_operation_claims(connection_id,operation_id,operation_type,workspace_id,actor_user_id,actor_subject_id,connection_revision,claimed_at_ms)
      VALUES('g6-mail','claim-A','OAUTH_EXCHANGE','solarcell',?,?,1,111)`).bind(admin.userId, subject).run();

    // Current workspace membership is required; an authenticated non-admin is denied.
    const ownerAuth = { authenticateRequest: async () => ({ userId: G01_TEST_AUTH.ownerAdmin.userId, providerSubjectId: G01_TEST_AUTH.ownerAdmin.uid }) } as any;
    const denied = await handleIntegrations(new Request('https://local.invalid/recover', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider_may_still_be_processing: true, operation_id: 'claim-A', claimed_at_ms: 111 }) }), env,
    'solarcell', ['connections', 'g6-mail', 'recover'], 'req-g6-denied', ownerAuth, {});
    assert.equal(denied.status, 403);

    // A durable audit-trigger failure rolls back its event and the trigger's lease retirement/state change.
    await db.prepare(`CREATE TRIGGER g6_test_recovery_audit_abort BEFORE INSERT ON integration_provider_operation_events
      WHEN NEW.event_type='RECOVERY_ACKNOWLEDGED' BEGIN SELECT RAISE(ABORT,'g6_test_audit_abort'); END`).run();
    const abortedRecovery = await postRecovery('claim-A', 111);
    assert.equal(abortedRecovery.status, 503, 'handler reports unknown durable outcome instead of leaking the D1 trigger error');
    assert.equal((await abortedRecovery.json() as { code: string }).code, 'OAUTH_RECOVERY_OUTCOME_UNKNOWN');
    assert.equal((await db.prepare("SELECT state FROM integration_connections WHERE connection_id='g6-mail'").first<{state:string}>())?.state, 'ACTIVE');
    assert.equal((await db.prepare("SELECT operation_id FROM integration_provider_operation_claims WHERE connection_id='g6-mail'").first<{operation_id:string}>())?.operation_id, 'claim-A');
    await db.prepare('DROP TRIGGER g6_test_recovery_audit_abort').run();

    const recovered = await postRecovery('claim-A', 111);
    const recoveredStatus = recovered.status;
    assert.equal((await db.prepare("SELECT state FROM integration_connections WHERE connection_id='g6-mail'").first<{state:string}>())?.state, 'REAUTH_REQUIRED');
    assert.equal((await db.prepare("SELECT count(*) AS n FROM integration_provider_operation_events WHERE operation_id='claim-A' AND event_type='RECOVERY_ACKNOWLEDGED'").first<{n:number}>())?.n, 1);
    await db.prepare(`INSERT INTO integration_provider_operation_claims(connection_id,operation_id,operation_type,workspace_id,actor_user_id,actor_subject_id,connection_revision,claimed_at_ms)
      VALUES('g6-mail','claim-B','OAUTH_EXCHANGE','solarcell',?,?,2,222)`).bind(admin.userId, subject).run();
    assert.equal((await postRecovery('claim-A', 111)).status, 409, 'stale exact claim identity cannot retire B');
    assert.equal((await db.prepare("SELECT operation_id,claimed_at_ms FROM integration_provider_operation_claims WHERE connection_id='g6-mail'").first<{operation_id:string;claimed_at_ms:number}>())?.operation_id, 'claim-B');

    // Use only a synthetic adapter: recovery retires a refresh lease while exchange is pending;
    // the late response cannot commit credentials or delete the next claim.
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const { encryptCredential } = await import('../../backend/modules/integrations/credentialVault.ts');
    const envelope = await encryptCredential(JSON.stringify({ refresh_token: 'synthetic-refresh', access_token: 'synthetic-access', scopes: ['scope-one'], provider_account_id: 'synthetic-account' }), key, 'test-key',
      { environment: 'test', provider: 'gmail', connectionId: 'g6-late', purpose: 'oauth-token', version: 1 });
    await db.prepare(`INSERT INTO integration_connections(connection_id,provider,provider_account_id,state,revision,created_at_ms,updated_at_ms,authorized_workspace_id,authorized_by_user_id,updated_by_user_id)
      VALUES('g6-late','gmail','synthetic-account','ACTIVE',1,1,1,'solarcell',?,?)`).bind(admin.userId, admin.userId).run();
    await db.prepare(`INSERT INTO integration_credentials(connection_id,purpose,revision,key_id,envelope,request_id,created_at_ms,updated_at_ms,updated_by_user_id)
      VALUES('g6-late','oauth-token',1,'test-key',?,'seed',1,1,?)`).bind(envelope, admin.userId).run();
    let entered!: () => void; const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void; const releasePromise = new Promise<void>(resolve => { release = resolve; });
    let providerCalls = 0;
    const adapter: OAuthAdapter = { provider: 'gmail', redirectUri: 'https://local.invalid/callback', requiredScopes: ['scope-one'], configDigest: 'synthetic', simulated: false,
      authorizationUrl: async () => { throw new Error('unused'); }, exchange: async () => { throw new Error('unused'); },
      refresh: async () => { providerCalls++; entered(); await releasePromise; return { accessToken: 'synthetic-late-access', refreshToken: 'synthetic-late-refresh', scopes: ['scope-one'], providerAccountId: 'synthetic-account' }; } };
    const runtime = { activeKeyId: 'test-key', resolveKey: async () => key, oauthAdapters: { gmail: adapter } };
    const refresh = handleIntegrations(new Request('https://local.invalid/refresh', { method: 'POST' }), env, 'solarcell', ['connections', 'g6-late', 'refresh'], 'req-g6-late', auth, runtime);
    await enteredPromise;
    assert.equal(providerCalls, 1, 'provider is an injected in-process stub, never a live provider');
    const claim = await db.prepare("SELECT operation_id,claimed_at_ms FROM integration_provider_operation_claims WHERE connection_id='g6-late'").first<{operation_id:string;claimed_at_ms:number}>();
    assert.ok(claim);
    const ack = await handleIntegrations(new Request('https://local.invalid/recover', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider_may_still_be_processing: true, operation_id: claim!.operation_id, claimed_at_ms: claim!.claimed_at_ms }) }), env,
    'solarcell', ['connections', 'g6-late', 'recover'], 'req-g6-late-recovery', auth, {});
    const lateRecoveryStatus = ack.status;
    assert.equal((await db.prepare("SELECT state FROM integration_connections WHERE connection_id='g6-late'").first<{state:string}>())?.state, 'REAUTH_REQUIRED');
    await db.prepare(`INSERT INTO integration_provider_operation_claims(connection_id,operation_id,operation_type,workspace_id,actor_user_id,actor_subject_id,connection_revision,claimed_at_ms)
      VALUES('g6-late','late-next-claim','OAUTH_EXCHANGE','solarcell',?,?,3,333)`).bind(admin.userId, subject).run();
    release();
    assert.equal((await refresh).status, 409);
    assert.equal((await db.prepare("SELECT revision,request_id FROM integration_credentials WHERE connection_id='g6-late' AND purpose='oauth-token'").first<{revision:number;request_id:string}>())?.revision, 1);
    assert.equal((await db.prepare("SELECT operation_id FROM integration_provider_operation_claims WHERE connection_id='g6-late'").first<{operation_id:string}>())?.operation_id, 'late-next-claim');
    assert.deepEqual([recoveredStatus, lateRecoveryStatus], [200, 200],
      'Workerd/D1 must report successful recovery when the audit trigger retired the exact claim; both operations committed but currently may report a conflict');
  } finally { await harness.close(); }
});
