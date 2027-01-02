import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import type { D1Database } from '../../backend/db/d1.ts';
import { loadVerifiedMigrations } from '../../backend/db/migrate.ts';
import { handleIntegrations } from '../../backend/workers/routes/integrations.ts';
import { G01_TEST_AUTH, installG01TestAuthFixtures } from '../support/g01SyntheticFixtures.ts';

const { createTestHarness } = createRequire(import.meta.url)('wrangler');

test('G6 recovery response remains historical when connection changes before receipt read', { timeout: 90_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cabms-g6-recovery-receipt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const migrationsDir = join(dir, 'migrations'); mkdirSync(migrationsDir);
  for (const migration of loadVerifiedMigrations()) writeFileSync(join(migrationsDir, migration.name), migration.bytes);
  const name = `g6-recovery-receipt-${randomUUID()}`;
  const config = join(dir, 'wrangler.json');
  writeFileSync(config, JSON.stringify({
    name, main: resolve('tests/support/worker.ts'), compatibility_date: '2026-10-28', compatibility_flags: ['nodejs_compat'],
    d1_databases: [{ binding: 'DB', database_name: 'g6-recovery-receipt-disposable', database_id: randomUUID(), migrations_dir: migrationsDir }],
    vars: { ENVIRONMENT: 'test', TEST_RUN_ID: randomUUID(), TEST_SETUP_SECRET: randomUUID() },
  }));
  const harness = createTestHarness({ workers: [{ configPath: config }] });
  try {
    await harness.listen();
    const worker = harness.getWorker(name); await worker.applyD1Migrations('DB');
    const db: D1Database = (await worker.getEnv()).DB;
    await installG01TestAuthFixtures(db);
    const admin = G01_TEST_AUTH.superAdmin;
    await db.prepare(`INSERT INTO integration_connections(connection_id,provider,state,revision,created_at_ms,updated_at_ms,authorized_workspace_id,authorized_by_user_id,updated_by_user_id)
      VALUES('g6-receipt-mail','gmail','ACTIVE',1,1,1,'solarcell',?,?)`).bind(admin.userId, admin.userId).run();
    await db.prepare(`INSERT INTO integration_provider_operation_claims(connection_id,operation_id,operation_type,workspace_id,actor_user_id,actor_subject_id,connection_revision,claimed_at_ms)
      VALUES('g6-receipt-mail','observed-claim','OAUTH_EXCHANGE','solarcell',?,?,1,123)`).bind(admin.userId, admin.uid).run();

    // Model a separate committed transition after the recovery trigger but
    // before the route's post-write receipt read. The acknowledgement remains
    // true historically; it must not claim what the current row now says.
    let didInterleave = false;
    const interleavedDb = new Proxy(db as any, { get(target, property) {
      if (property === 'prepare') return (sql: string) => {
        const wrapsReceipt = sql.includes("event_type='RECOVERY_ACKNOWLEDGED'");
        const wrapStatement = (inner: any): any => new Proxy(inner, { get(statement, method) {
          if (method === 'bind') return (...values: unknown[]) => wrapStatement(statement.bind(...values));
          if (wrapsReceipt && method === 'first') return async (...args: unknown[]) => {
            didInterleave = true;
            await target.prepare("UPDATE integration_connections SET state='DISCONNECTED' WHERE connection_id='g6-receipt-mail'").run();
            return statement.first(...args);
          };
          const value = Reflect.get(statement, method, statement);
          return typeof value === 'function' ? value.bind(statement) : value;
        } });
        return wrapStatement(target.prepare(sql));
      };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    const auth = { authenticateRequest: async () => ({ userId: admin.userId, providerSubjectId: admin.uid }) } as any;
    const env = { DB: interleavedDb, ENVIRONMENT: 'test' } as any;
    const response = await handleIntegrations(new Request('https://local.invalid/recover', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider_may_still_be_processing: true, operation_id: 'observed-claim', claimed_at_ms: 123 }) }),
    env, 'solarcell', ['connections', 'g6-receipt-mail', 'recover'], 'req-g6-receipt', auth, {});
    assert.equal(response.status, 200);
    const body = await response.json() as Record<string, any>;
    assert.equal(didInterleave, true, 'state transition ran between durable insert and receipt lookup');
    assert.equal(body.connection_id, 'g6-receipt-mail');
    assert.equal(body.recovery_acknowledgement.operation_id, 'observed-claim');
    assert.equal(body.recovery_acknowledgement.claimed_at_ms, 123);
    assert.equal(body.recovery_acknowledgement.outcome, 'ACKNOWLEDGED');
    assert.equal(body.provider_may_still_be_processing, true);
    assert.equal('state' in body, false);
    assert.equal('provider_operation_status' in body, false);
    assert.equal((await db.prepare("SELECT state FROM integration_connections WHERE connection_id='g6-receipt-mail'").first<{state:string}>())?.state, 'DISCONNECTED');

    await db.prepare(`INSERT INTO integration_connections(connection_id,provider,state,revision,created_at_ms,updated_at_ms,authorized_workspace_id,authorized_by_user_id,updated_by_user_id)
      VALUES('g6-receipt-unknown','gmail','ACTIVE',1,1,1,'solarcell',?,?)`).bind(admin.userId, admin.userId).run();
    await db.prepare(`INSERT INTO integration_provider_operation_claims(connection_id,operation_id,operation_type,workspace_id,actor_user_id,actor_subject_id,connection_revision,claimed_at_ms)
      VALUES('g6-receipt-unknown','unknown-claim','OAUTH_EXCHANGE','solarcell',?,?,1,456)`).bind(admin.userId, admin.uid).run();
    const unreadableDb = new Proxy(db as any, { get(target, property) {
      if (property === 'prepare') return (sql: string) => {
        const statement = target.prepare(sql);
        if (!sql.includes("event_type='RECOVERY_ACKNOWLEDGED'")) return statement;
        return new Proxy(statement, { get(inner, method) {
          if (method === 'bind') return (...values: unknown[]) => new Proxy(inner.bind(...values), { get(bound, operation) {
            if (operation === 'first') return async () => { throw new Error('synthetic receipt read unavailable'); };
            const value = Reflect.get(bound, operation, bound);
            return typeof value === 'function' ? value.bind(bound) : value;
          } });
          const value = Reflect.get(inner, method, inner);
          return typeof value === 'function' ? value.bind(inner) : value;
        } });
      };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    const unknownResponse = await handleIntegrations(new Request('https://local.invalid/recover', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider_may_still_be_processing: true, operation_id: 'unknown-claim', claimed_at_ms: 456 }) }),
    { DB: unreadableDb, ENVIRONMENT: 'test' } as any, 'solarcell', ['connections', 'g6-receipt-unknown', 'recover'], 'req-g6-receipt-unknown', auth, {});
    assert.equal(unknownResponse.status, 503);
    assert.deepEqual(await unknownResponse.json(), { code: 'OAUTH_RECOVERY_OUTCOME_UNKNOWN', request_id: 'req-g6-receipt-unknown' });
    assert.equal((await db.prepare("SELECT state FROM integration_connections WHERE connection_id='g6-receipt-unknown'").first<{state:string}>())?.state, 'REAUTH_REQUIRED');
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM integration_provider_operation_claims WHERE connection_id='g6-receipt-unknown'").first<{n:number}>())?.n, 0);

    await db.prepare(`INSERT INTO integration_connections(connection_id,provider,state,revision,created_at_ms,updated_at_ms,authorized_workspace_id,authorized_by_user_id,updated_by_user_id)
      VALUES('g6-write-unknown','gmail','ACTIVE',1,1,1,'solarcell',?,?)`).bind(admin.userId, admin.userId).run();
    await db.prepare(`INSERT INTO integration_provider_operation_claims(connection_id,operation_id,operation_type,workspace_id,actor_user_id,actor_subject_id,connection_revision,claimed_at_ms)
      VALUES('g6-write-unknown','write-unknown-claim','OAUTH_EXCHANGE','solarcell',?,?,1,789)`).bind(admin.userId, admin.uid).run();
    const rejectedWriteDb = new Proxy(db as any, { get(target, property) {
      if (property === 'prepare') return (sql: string) => {
        const statement = target.prepare(sql);
        if (!sql.includes('INSERT INTO integration_provider_operation_events')) return statement;
        return new Proxy(statement, { get(inner, method) {
          if (method === 'bind') return (...values: unknown[]) => new Proxy(inner.bind(...values), { get(bound, operation) {
            if (operation === 'run') return async () => { throw new Error('synthetic D1 write response lost'); };
            const value = Reflect.get(bound, operation, bound);
            return typeof value === 'function' ? value.bind(bound) : value;
          } });
          const value = Reflect.get(inner, method, inner);
          return typeof value === 'function' ? value.bind(inner) : value;
        } });
      };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    const rejectedWriteResponse = await handleIntegrations(new Request('https://local.invalid/recover', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider_may_still_be_processing: true, operation_id: 'write-unknown-claim', claimed_at_ms: 789 }) }),
    { DB: rejectedWriteDb, ENVIRONMENT: 'test' } as any, 'solarcell', ['connections', 'g6-write-unknown', 'recover'], 'req-g6-write-unknown', auth, {});
    assert.equal(rejectedWriteResponse.status, 503);
    assert.deepEqual(await rejectedWriteResponse.json(), { code: 'OAUTH_RECOVERY_OUTCOME_UNKNOWN', request_id: 'req-g6-write-unknown' });
    assert.equal((await db.prepare("SELECT state FROM integration_connections WHERE connection_id='g6-write-unknown'").first<{state:string}>())?.state, 'ACTIVE');
    assert.equal((await db.prepare("SELECT operation_id FROM integration_provider_operation_claims WHERE connection_id='g6-write-unknown'").first<{operation_id:string}>())?.operation_id, 'write-unknown-claim');
  } finally { await harness.close(); }
});
