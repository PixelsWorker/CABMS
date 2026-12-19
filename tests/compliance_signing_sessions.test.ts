import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLocalD1Database, type LocalD1Database } from '../backend/db/d1.ts';
import { runLocalMigrations } from '../backend/db/migrate.ts';
import { createAuthenticationService } from '../backend/workers/auth.ts';
import { handleComplianceSigningSessions } from '../backend/workers/routes/complianceSigningSessions.ts';
import { createFirebaseFixture } from './support/firebaseTokens.ts';
import { G01_TEST_AUTH, installG01TestAuthFixtures } from './support/g01SyntheticFixtures.ts';

test('signing-session endpoints fail closed before migration 0040 and do not break the existing runtime', async t => {
  const db = createLocalD1Database() as LocalD1Database;
  t.after(() => db.getSqliteHandle().close());
  await runLocalMigrations(db, { disposableTest: true });
  await installG01TestAuthFixtures(db);
  await db.exec('DROP TABLE compliance_signing_session_uses; DROP TABLE compliance_signing_session_events; DROP TABLE compliance_signing_sessions;');
  const fixture = await createFirebaseFixture();
  const auth = createAuthenticationService(fixture.transport);
  const token = await fixture.token(G01_TEST_AUTH.superAdmin.uid, G01_TEST_AUTH.superAdmin.email);
  const request = (method: string, body?: unknown) => new Request('https://cabms.test/api/v1/workspaces/solarcell/compliance-jobs/synthetic-job/signing-sessions', {
    method, headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const env = { DB: db, ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test' };
  const status = await handleComplianceSigningSessions(request('GET'), env, 'solarcell', 'synthetic-job', 'req_test', auth);
  assert.equal(status.status, 200);
  assert.deepEqual(await status.json(), { enabled: false });
  const issue = await handleComplianceSigningSessions(request('POST', { session_secret: 'a'.repeat(64), occurrence_key: 'synthetic-form' }),
    env, 'solarcell', 'synthetic-job', 'req_test_issue', auth);
  assert.equal(issue.status, 503);
  assert.equal((await issue.json() as { code: string }).code, 'SIGNING_SESSION_SCHEMA_UNAVAILABLE');
  assert.equal(await db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'compliance_signing_session_%'").first('n'), 0);
});
