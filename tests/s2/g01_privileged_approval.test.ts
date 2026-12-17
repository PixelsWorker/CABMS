import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLocalD1Database, LocalD1Database } from '../../backend/db/d1.ts';
import { runLocalMigrations } from '../../backend/db/migrate.ts';
import { createWorker } from '../../backend/index.ts';
import { createAuthenticationService } from '../../backend/workers/auth.ts';
import { createFirebaseFixture } from '../support/firebaseTokens.ts';
import { G01_TEST_AUTH, g01TestAuthStatementSpecs, installG01TestAuthFixtures } from '../support/g01SyntheticFixtures.ts';

test('super admin recovery authorizes only the effective approved UID', async () => {
  const db = createLocalD1Database() as LocalD1Database;
  try {
    await runLocalMigrations(db, { disposableTest: true });
    const actor = G01_TEST_AUTH.superAdmin;
    const replacement = 'test_recovered_super_admin_uid';
    const fixture = await createFirebaseFixture();
    const worker = createWorker(createAuthenticationService(fixture.transport));
    const env = { DB: db, ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test' };
    const call = async (uid: string, path: string) => worker.fetch(new Request(`http://localhost${path}`, { headers: { Authorization: `Bearer ${await fixture.token(uid, actor.email)}` } }), env);
    const memberships = async (uid: string) => ((await (await call(uid, '/api/v1/auth/me')).json() as { memberships?: Array<{workspace_id:string}> }).memberships ?? []);

    // Install identities, mappings, memberships, and approvals WITHOUT bootstrap completion
    const specs = g01TestAuthStatementSpecs();
    for (const spec of specs.slice(0, 5)) {
      await db.prepare(spec.sql).bind(...spec.params).run();
    }

    // Explicit negative check: BEFORE bootstrap completion, Super Admin authority is strictly denied
    assert.equal((await memberships(actor.uid)).length, 0, 'Super Admin must have 0 memberships before bootstrap completion');
    assert.equal((await call(actor.uid, '/api/v1/workspaces/solarcell/settings')).status, 401, 'uncompleted pair has no project-bound runtime identity');

    // Even approved ordinary memberships wait for the runtime project binding.
    const ownerActor = G01_TEST_AUTH.ownerAdmin;
    const ownerToken = await fixture.token(ownerActor.uid, ownerActor.email);
    const ownerRes = await worker.fetch(
      new Request('http://localhost/api/v1/workspaces/solarcell/settings', {
        headers: { Authorization: `Bearer ${ownerToken}` },
      }),
      env
    );
    assert.equal(ownerRes.status, 401, 'no identity may authenticate before the pair pins the Firebase project');

    // Complete bootstrap by inserting audit manifest and bootstrap completion
    for (const spec of specs.slice(5)) {
      await db.prepare(spec.sql).bind(...spec.params).run();
    }

    assert.ok((await memberships(actor.uid)).some(m => m.workspace_id === 'solarcell'), 'original UID works with bootstrap completion');
    assert.equal((await call(actor.uid, '/api/v1/workspaces/solarcell/settings')).status, 200, 'Super Admin protected route returns 200 after bootstrap completion');
    await assert.rejects(
      () => db.prepare("INSERT INTO g01_super_admin_recovery_events(seq,previous_seq,operation_id,request_id,prior_uid,replacement_uid,operator_identity,reason,occurred_at,bootstrap_operation_id,audit_reference) VALUES(1,0,'test_recovery','test_recovery_req',?,?,'test','synthetic recovery',datetime('now'),'op_test_g01_fixture','test_recovery_audit')").bind(actor.uid, replacement).run(),
      /bootstrap reference missing/
    );
    assert.equal((await memberships(actor.uid)).length, 3, 'retired singleton recovery cannot revoke pair authority');
    assert.equal((await memberships(replacement)).length, 0, 'replacement requires the dual-approved pair operation');
    assert.equal((await call(actor.uid, '/api/v1/workspaces/solarcell/settings')).status, 200);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM g01_super_admin_recovery_events').first<{n:number}>())?.n, 0);
  } finally { db.getSqliteHandle().close(); }
});

test('revoked owner UID approval removes listings, reads and writes without exposing versions', async () => {
  const db = createLocalD1Database() as LocalD1Database;
  try {
    await runLocalMigrations(db, { disposableTest: true });
    await installG01TestAuthFixtures(db);
    const actor = G01_TEST_AUTH.ownerAdmin;
    const fixture = await createFirebaseFixture();
    const token = await fixture.token(actor.uid, actor.email);
    const worker = createWorker(createAuthenticationService(fixture.transport));
    const env = { DB: db, ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test' };
    const call = (path: string, init: RequestInit = {}) => worker.fetch(new Request(`http://localhost${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers || {}) } }), env);
    assert.equal((await call('/api/v1/workspaces/solarcell/settings')).status, 200);
    await db.prepare("UPDATE privileged_identity_approvals SET revoked_at = datetime('now'), revoked_by = 'test-operator' WHERE user_id = ? AND workspace_id = 'solarcell' AND role = 'owner_admin' AND revoked_at IS NULL").bind(actor.userId).run();
    const me = await (await call('/api/v1/auth/me')).json() as {memberships: unknown[]};
    assert.equal(me.memberships.length, 0);
    assert.deepEqual(await (await call('/api/v1/workspaces')).json(), []);
    assert.equal((await call('/api/v1/workspaces/solarcell/settings')).status, 403);
    const mutation = await call('/api/v1/workspaces/solarcell/settings', { method: 'PATCH', headers: { 'Content-Type': 'application/json', 'If-Match': '"1"' }, body: JSON.stringify({ trading_name: 'Denied' }) });
    assert.equal(mutation.status, 403);
    assert.equal(mutation.headers.get('ETag'), null);
    assert.equal((await db.prepare("SELECT version FROM workspace_settings WHERE workspace_id = 'solarcell'").first<{version:number}>())?.version, 1);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM settings_audit_events').first<{n:number}>())?.n, 0);
    await db.prepare("INSERT INTO privileged_identity_approvals (id,user_id,provider_id,provider_subject_id,workspace_id,role,granted_at,granted_by) VALUES ('test_owner_regrant', ?, 'firebase', ?, 'solarcell', 'owner_admin', datetime('now'), 'test-operator')").bind(actor.userId, actor.uid).run();
    assert.equal((await call('/api/v1/workspaces/solarcell/settings')).status, 200);
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM privileged_identity_approvals WHERE user_id = ? AND workspace_id = 'solarcell'").bind(actor.userId).first<{n:number}>())?.n, 2);
    await assert.rejects(() => db.prepare("DELETE FROM privileged_identity_approvals WHERE id = 'test_owner_regrant'").run(), /approval history cannot be deleted/);
  } finally { db.getSqliteHandle().close(); }
});

test('ordinary membership role cannot be changed outside the audited membership flow', async () => {
  const db = createLocalD1Database() as LocalD1Database;
  try {
    await runLocalMigrations(db, { disposableTest: true });
    await installG01TestAuthFixtures(db);
    const actor = G01_TEST_AUTH.officeStaff;
    await assert.rejects(
      () => db.prepare("UPDATE workspace_memberships SET role = 'owner_admin' WHERE user_id = ? AND workspace_id = 'solarcell'").bind(actor.userId).run(),
      /WORKSPACE_MEMBERSHIP_CHANGE_REQUIRES_AUDIT_EVENT/
    );
    const fixture = await createFirebaseFixture();
    const token = await fixture.token(actor.uid, actor.email);
    const worker = createWorker(createAuthenticationService(fixture.transport));
    const env = { DB: db, ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test' };
    const headers = { Authorization: `Bearer ${token}` };
    const me = await (await worker.fetch(new Request('http://localhost/api/v1/auth/me', { headers }), env)).json() as {memberships: Array<{role:string}>};
    assert.deepEqual(me.memberships.map(m => m.role), ['office_staff']);
    assert.equal((await worker.fetch(new Request('http://localhost/api/v1/workspaces/solarcell/settings', { headers }), env)).status, 200);
  } finally { db.getSqliteHandle().close(); }
});

test('a second mapped UID does not inherit an existing owner approval', async () => {
  const db = createLocalD1Database() as LocalD1Database;
  try {
    await runLocalMigrations(db, { disposableTest: true });
    await installG01TestAuthFixtures(db);
    const actor = G01_TEST_AUTH.ownerAdmin;
    const otherUid = 'test_unapproved_owner_uid';
    await db.prepare("INSERT INTO user_identity_mappings (id,user_id,provider_id,provider_subject_id,created_at,firebase_project_id) VALUES ('test_second_owner_mapping', ?, 'firebase', ?, datetime('now'),'cabms-test')").bind(actor.userId, otherUid).run();
    const fixture = await createFirebaseFixture();
    const token = await fixture.token(otherUid, actor.email);
    const worker = createWorker(createAuthenticationService(fixture.transport));
    const env = { DB: db, ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test' };
    const headers = { Authorization: `Bearer ${token}` };
    const me = await (await worker.fetch(new Request('http://localhost/api/v1/auth/me', { headers }), env)).json() as {memberships: unknown[]};
    assert.equal(me.memberships.length, 0);
    assert.equal((await worker.fetch(new Request('http://localhost/api/v1/workspaces/solarcell/settings', { headers }), env)).status, 403);
  } finally { db.getSqliteHandle().close(); }
});

test('an authorized user receives 404 for a missing resource', async () => {
  const db = createLocalD1Database() as LocalD1Database;
  try {
    await runLocalMigrations(db, { disposableTest: true });
    await installG01TestAuthFixtures(db);
    await db.prepare("DELETE FROM workspace_settings WHERE workspace_id = 'solarcell'").run();
    const actor = G01_TEST_AUTH.ownerAdmin;
    const fixture = await createFirebaseFixture();
    const token = await fixture.token(actor.uid, actor.email);
    const worker = createWorker(createAuthenticationService(fixture.transport));
    const env = { DB: db, ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test' };
    const headers = { Authorization: `Bearer ${token}` };
    assert.equal((await worker.fetch(new Request('http://localhost/api/v1/workspaces/solarcell/settings', { headers }), env)).status, 404);
    const patch = new Request('http://localhost/api/v1/workspaces/solarcell/settings', { method: 'PATCH', headers: { ...headers, 'Content-Type': 'application/json', 'If-Match': '"1"' }, body: JSON.stringify({ trading_name: 'Missing' }) });
    assert.equal((await worker.fetch(patch, env)).status, 404);
  } finally { db.getSqliteHandle().close(); }
});
